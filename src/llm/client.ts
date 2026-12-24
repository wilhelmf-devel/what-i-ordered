import type { z } from 'zod';
import type { Logger } from '../logger.js';
import { CLASSIFY_SYSTEM_PROMPT } from './prompts/classify.js';
import { extractSystemPrompt } from './prompts/extract.js';
import { pdfToText } from './pdf.js';
import { isProviderSetupError, isRateLimit, isTransient, RequestPacer, withBackoff, type Sleep } from './retry.js';
import { ClassifyResultSchema, ExtractResultSchema, type ClassifyResult, type ExtractResult } from './schemas.js';
import {
  LlmBudgetExceeded,
  LlmRateLimited,
  LlmUnavailable,
  LlmValidationError,
  type ChatBackend,
  type ClassifyInput,
  type ExtractInput,
  type LlmProvider,
} from './types.js';

/** Total characters of text (body + PDF text) sent to stage 2. */
export const MAX_EXTRACT_TEXT_CHARS = 30_000;
export const CLASSIFY_BODY_CHARS = 800;

/** Counts LLM calls within one pipeline run. */
export class CallBudget {
  used = 0;
  constructor(public readonly max: number) {}
  get remaining(): number {
    return Math.max(0, this.max - this.used);
  }
  take(): void {
    if (this.used >= this.max) throw new LlmBudgetExceeded();
    this.used++;
  }
}

export interface LlmClientOptions {
  backend: ChatBackend;
  modelClassify: string;
  modelExtract: string;
  language: 'de' | 'en';
  logger?: Logger;
  sleep?: Sleep;
  /** Retry delay base for transient errors (ms). */
  backoffBaseMs?: number;
  /** Max. requests started per minute, retries included; 0 = no pacing. */
  requestsPerMinute?: number;
  /** Clock for pacing (tests). */
  now?: () => number;
}

/** Strips markdown fences / surrounding prose and parses the first JSON object. */
export function parseJsonLoose(text: string): unknown {
  const t = text.trim();
  try {
    return JSON.parse(t);
  } catch {
    const fenced = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenced?.[1] ?? t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1);
    return JSON.parse(candidate);
  }
}

/** Small local models like to wrap the object in a list: a list with one entry stands for that entry. */
function unwrapSingle(json: unknown): unknown {
  return Array.isArray(json) && json.length === 1 ? json[0] : json;
}

/**
 * Stage 1 only routes, so for a list with several verdicts one that is not "irrelevant" is enough:
 * stage 2 then reads the whole mail and decides.
 */
function pickVerdict(json: unknown): unknown {
  if (!Array.isArray(json) || json.length === 0) return json;
  const valid = json.map((v) => ClassifyResultSchema.safeParse(v)).flatMap((r) => (r.success ? [r.data] : []));
  if (valid.length !== json.length) return json;
  return valid.find((v) => v.category !== 'irrelevant') ?? valid[0];
}

function headerBlock(i: {
  fromName: string | null;
  fromAddress: string | null;
  replyTo: string | null;
  subject: string;
  date: string;
  attachmentNames: string[];
}): string {
  return [
    `From: ${i.fromName ? `${i.fromName} ` : ''}<${i.fromAddress ?? 'unknown'}>`,
    `Reply-To: ${i.replyTo ?? '(none)'}`,
    `Date: ${i.date}`,
    `Subject: ${i.subject}`,
    `Attachments: ${i.attachmentNames.length ? i.attachmentNames.join(', ') : '(none)'}`,
  ].join('\n');
}

export class LlmClient implements LlmProvider {
  budget: CallBudget = new CallBudget(Number.MAX_SAFE_INTEGER);
  private readonly pacer: RequestPacer;

  constructor(private readonly opts: LlmClientOptions) {
    this.pacer = new RequestPacer(opts.requestsPerMinute ?? 0, opts.sleep, opts.now);
  }

  get backendName(): string {
    return this.opts.backend.name;
  }

  async classify(input: ClassifyInput): Promise<ClassifyResult> {
    const user = `${headerBlock(input)}\n\n--- Body (start) ---\n${input.bodyStart.slice(0, CLASSIFY_BODY_CHARS)}`;
    return this.callJson(ClassifyResultSchema, {
      model: this.opts.modelClassify,
      system: CLASSIFY_SYSTEM_PROMPT,
      user,
      pdfs: [],
      maxTokens: 1024,
    }, pickVerdict);
  }

  async extract(input: ExtractInput): Promise<ExtractResult> {
    const backend = this.opts.backend;
    let text = input.body;
    let pdfs = input.pdfs;
    if (pdfs.length > 0 && !backend.supportsPdf) {
      // Provider cannot read PDFs natively: append extracted text instead.
      for (const pdf of pdfs) {
        try {
          const t = await pdfToText(pdf.content);
          if (t) text += `\n\n--- PDF attachment: ${pdf.filename} ---\n${t}`;
        } catch (err) {
          this.opts.logger?.warn({ err, file: pdf.filename }, 'could not extract PDF text');
        }
      }
      pdfs = [];
    }
    if (text.length > MAX_EXTRACT_TEXT_CHARS) text = `${text.slice(0, MAX_EXTRACT_TEXT_CHARS)}\n[...truncated]`;
    const user = `${headerBlock(input)}\n\n--- Body ---\n${text}${
      pdfs.length ? `\n\n(${pdfs.length} PDF attachment(s) are included as documents.)` : ''
    }`;
    return this.callJson(ExtractResultSchema, {
      model: this.opts.modelExtract,
      system: extractSystemPrompt(this.opts.language),
      user,
      pdfs,
      maxTokens: 4096,
    });
  }

  /**
   * Calls the backend, validates the JSON answer and retries once with the validation
   * error appended if the answer is invalid.
   */
  private async callJson<S extends z.ZodType>(
    schema: S,
    req: Parameters<ChatBackend['complete']>[0],
    normalize: (json: unknown) => unknown = unwrapSingle,
  ): Promise<z.infer<S>> {
    const first = await this.complete(req);
    const r1 = this.validate(schema, first, normalize);
    if (r1.ok) return r1.value;

    this.opts.logger?.debug({ error: r1.error }, 'invalid LLM JSON, retrying once');
    const retryReq = {
      ...req,
      user: `${req.user}\n\n--- IMPORTANT ---\nYour previous answer was not valid:\n${r1.error}\nPrevious answer:\n${first.slice(0, 4000)}\n\nAnswer again with ONLY one valid JSON object of the required shape, not a list.`,
    };
    const second = await this.complete(retryReq);
    const r2 = this.validate(schema, second, normalize);
    if (r2.ok) return r2.value;
    throw new LlmValidationError(`LLM returned invalid JSON twice: ${r2.error}`);
  }

  private async complete(req: Parameters<ChatBackend['complete']>[0]): Promise<string> {
    this.budget.take();
    try {
      return await withBackoff(
        async () => {
          await this.pacer.wait();
          return this.opts.backend.complete(req);
        },
        { sleep: this.opts.sleep, baseMs: this.opts.backoffBaseMs },
      );
    } catch (err) {
      if (isRateLimit(err)) throw new LlmRateLimited((err as Error).message ?? String(err));
      const fatal = isProviderSetupError(err);
      if (fatal || isTransient(err)) throw new LlmUnavailable((err as Error).message ?? String(err), fatal);
      throw err;
    }
  }

  private validate<S extends z.ZodType>(
    schema: S,
    text: string,
    normalize: (json: unknown) => unknown,
  ): { ok: true; value: z.infer<S> } | { ok: false; error: string } {
    let json: unknown;
    try {
      json = normalize(parseJsonLoose(text));
    } catch (err) {
      return { ok: false, error: `not parseable as JSON (${(err as Error).message})` };
    }
    const res = schema.safeParse(json);
    if (res.success) return { ok: true, value: res.data };
    return {
      ok: false,
      error: res.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; '),
    };
  }
}
