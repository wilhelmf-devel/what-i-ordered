import { HttpError } from './types.js';

export type Sleep = (ms: number) => Promise<void>;
export const realSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** True for HTTP 429 (too many requests / quota exhausted), from any provider SDK. */
export function isRateLimit(err: unknown): boolean {
  if (err instanceof HttpError) return err.status === 429;
  return (err as { status?: unknown })?.status === 429;
}

export function isTransient(err: unknown): boolean {
  if (err instanceof HttpError) return err.status === 429 || err.status === 408 || err.status >= 500;
  const status = (err as { status?: unknown })?.status;
  if (typeof status === 'number') return status === 429 || status === 408 || status >= 500;
  // Network-level failures (fetch TypeError, ECONNRESET, timeouts)
  const name = (err as Error)?.name;
  return name === 'TypeError' || name === 'AbortError' || name === 'TimeoutError' || name === 'APIConnectionError';
}

/** True when the provider rejects every request: bad API key, no credit, unknown model. */
export function isProviderSetupError(err: unknown): boolean {
  const status = (err as { status?: unknown })?.status;
  if (status === 401 || status === 402 || status === 403 || status === 404) return true;
  // Gemini answers 400 for an invalid key, Anthropic 400 for an exhausted credit balance.
  return status === 400 && /api[ _-]?key|credit balance|billing/i.test((err as Error).message ?? '');
}

/** Retries transient errors with exponential backoff (1s, 2s, 4s by default). */
export async function withBackoff<T>(
  fn: () => Promise<T>,
  opts: { retries?: number; baseMs?: number; sleep?: Sleep } = {},
): Promise<T> {
  const { retries = 3, baseMs = 1000, sleep = realSleep } = opts;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= retries || !isTransient(err)) throw err;
      await sleep(baseMs * 2 ** attempt);
    }
  }
}

/**
 * Spaces calls evenly so that at most `requestsPerMinute` start per minute.
 * 0 (or less) disables pacing. Callers are sequential, so no queueing is needed.
 */
export class RequestPacer {
  private readonly intervalMs: number;
  private lastStart: number | null = null;

  constructor(
    requestsPerMinute: number,
    private readonly sleep: Sleep = realSleep,
    private readonly now: () => number = Date.now,
  ) {
    this.intervalMs = requestsPerMinute > 0 ? Math.ceil(60_000 / requestsPerMinute) : 0;
  }

  async wait(): Promise<void> {
    if (this.intervalMs > 0 && this.lastStart !== null) {
      const due = this.lastStart + this.intervalMs - this.now();
      if (due > 0) await this.sleep(due);
    }
    this.lastStart = this.now();
  }
}
