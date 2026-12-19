import Anthropic from '@anthropic-ai/sdk';
import type { ChatBackend, ChatRequest } from '../types.js';

/** Models that support the server-side refusal fallback (`fallbacks: "default"`). */
const FALLBACK_MODELS = /^claude-(opus-5|sonnet-5-5|fable-5)/;

/** Anthropic Claude via the official SDK. Supports PDFs natively as document blocks. */
export class AnthropicBackend implements ChatBackend {
  readonly name = 'anthropic';
  readonly supportsPdf = true;
  private readonly client: Anthropic;

  constructor(apiKey: string, baseUrl: string) {
    // The SDK retries transient errors itself; our own backoff wraps it, so keep SDK retries low.
    this.client = new Anthropic({ apiKey, baseURL: baseUrl, maxRetries: 1, timeout: 120_000 });
  }

  async complete(req: ChatRequest): Promise<string> {
    const content: Anthropic.Beta.BetaContentBlockParam[] = [
      ...req.pdfs.map(
        (p): Anthropic.Beta.BetaContentBlockParam => ({
          type: 'document',
          source: { type: 'base64', media_type: 'application/pdf', data: p.content.toString('base64') },
        }),
      ),
      { type: 'text', text: req.user },
    ];
    const useFallback = FALLBACK_MODELS.test(req.model);
    const res = await this.client.beta.messages.create({
      model: req.model,
      // Thinking may be on by default on current models; leave room for it.
      max_tokens: req.maxTokens * 4,
      system: req.system,
      messages: [{ role: 'user', content }],
      output_config: { effort: 'low' },
      ...(useFallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
    });
    if (res.stop_reason === 'refusal') throw new Error('Claude declined the request (refusal)');
    const text = res.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('');
    if (!text) throw new Error(`empty answer (stop_reason=${res.stop_reason})`);
    return text;
  }
}
