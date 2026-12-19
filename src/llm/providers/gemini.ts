import type { ChatBackend, ChatRequest } from '../types.js';
import { postJson } from './http.js';

interface GeminiResponse {
  candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
}

/** Google Gemini via the Generative Language REST API. Supports PDFs natively. */
export class GeminiBackend implements ChatBackend {
  readonly name = 'gemini';
  readonly supportsPdf = true;

  constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string,
  ) {}

  async complete(req: ChatRequest): Promise<string> {
    const parts: unknown[] = req.pdfs.map((p) => ({
      inline_data: { mime_type: 'application/pdf', data: p.content.toString('base64') },
    }));
    parts.push({ text: req.user });
    const url = `${this.baseUrl}/models/${encodeURIComponent(req.model)}:generateContent`;
    const res = (await postJson(
      url,
      { 'x-goog-api-key': this.apiKey },
      {
        systemInstruction: { parts: [{ text: req.system }] },
        contents: [{ role: 'user', parts }],
        generationConfig: { responseMimeType: 'application/json', maxOutputTokens: req.maxTokens, temperature: 0 },
      },
    )) as GeminiResponse;
    if (res.promptFeedback?.blockReason) throw new Error(`Gemini blocked the prompt: ${res.promptFeedback.blockReason}`);
    const text = res.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
    if (!text) throw new Error(`Gemini returned no text (finishReason=${res.candidates?.[0]?.finishReason ?? 'n/a'})`);
    return text;
  }
}
