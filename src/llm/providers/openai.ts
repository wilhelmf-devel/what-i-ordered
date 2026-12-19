import type { ChatBackend, ChatRequest } from '../types.js';
import { postJson } from './http.js';

interface ChatCompletionResponse {
  choices?: { message?: { content?: string | null; refusal?: string | null }; finish_reason?: string }[];
}

/**
 * OpenAI Chat Completions. Also used for `ollama`, i.e. any OpenAI-compatible endpoint
 * (Ollama, LM Studio, vLLM, LocalAI ...). Only the real OpenAI API gets PDFs natively.
 */
export class OpenAiCompatibleBackend implements ChatBackend {
  readonly supportsPdf: boolean;

  constructor(
    readonly name: 'openai' | 'ollama',
    private readonly apiKey: string | null,
    private readonly baseUrl: string,
  ) {
    this.supportsPdf = name === 'openai';
  }

  async complete(req: ChatRequest): Promise<string> {
    const userContent =
      req.pdfs.length > 0
        ? [
            ...req.pdfs.map((p) => ({
              type: 'file',
              file: { filename: p.filename, file_data: `data:application/pdf;base64,${p.content.toString('base64')}` },
            })),
            { type: 'text', text: req.user },
          ]
        : req.user;
    const body: Record<string, unknown> = {
      model: req.model,
      messages: [
        { role: 'system', content: req.system },
        { role: 'user', content: userContent },
      ],
      response_format: { type: 'json_object' },
    };
    // Reasoning models on the OpenAI API reject max_tokens; local servers mostly ignore max_completion_tokens.
    if (this.name === 'openai') body.max_completion_tokens = req.maxTokens * 4;
    else body.max_tokens = req.maxTokens;

    const headers: Record<string, string> = {};
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    const res = (await postJson(`${this.baseUrl}/chat/completions`, headers, body)) as ChatCompletionResponse;
    const msg = res.choices?.[0]?.message;
    if (msg?.refusal) throw new Error(`model refused: ${msg.refusal}`);
    const text = msg?.content ?? '';
    if (!text) throw new Error(`empty answer (finish_reason=${res.choices?.[0]?.finish_reason ?? 'n/a'})`);
    return text;
  }
}
