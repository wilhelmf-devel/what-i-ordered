import type { PdfAttachment } from '../mail/parse.js';
import type { ClassifyResult, ExtractResult } from './schemas.js';

export interface ClassifyInput {
  fromName: string | null;
  fromAddress: string | null;
  replyTo: string | null;
  subject: string;
  date: string;
  attachmentNames: string[];
  /** First ~800 characters of the plain-text body. */
  bodyStart: string;
}

export interface ExtractInput {
  fromName: string | null;
  fromAddress: string | null;
  replyTo: string | null;
  subject: string;
  date: string;
  attachmentNames: string[];
  body: string;
  pdfs: PdfAttachment[];
}

export interface LlmProvider {
  classify(input: ClassifyInput): Promise<ClassifyResult>;
  extract(input: ExtractInput): Promise<ExtractResult>; // input may include PDF attachments
}

/** One raw request to a model: system prompt + user text (+ PDFs if the backend supports them). */
export interface ChatRequest {
  model: string;
  system: string;
  user: string;
  pdfs: PdfAttachment[];
  maxTokens: number;
}

/** Thin, provider-specific transport. Returns the raw text answer (expected to be JSON). */
export interface ChatBackend {
  readonly name: string;
  readonly supportsPdf: boolean;
  complete(req: ChatRequest): Promise<string>;
}

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export class LlmValidationError extends Error {}

export class LlmBudgetExceeded extends Error {
  constructor() {
    super('LLM call budget for this run is exhausted');
  }
}

/** The provider still answered 429 after all retries: stop the run, keep the mail pending. */
export class LlmRateLimited extends Error {
  constructor(message: string) {
    super(`LLM provider rate limit reached: ${message}`);
  }
}

/**
 * The provider cannot be used right now (outage, network, bad API key, unknown model). Usually not the
 * mail's fault. `fatal`: no other mail will get through either, e.g. because the API key is rejected.
 */
export class LlmUnavailable extends Error {
  constructor(
    message: string,
    public readonly fatal: boolean,
  ) {
    super(`LLM provider not available: ${message}`);
  }
}
