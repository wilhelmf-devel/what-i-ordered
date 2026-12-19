import { HttpError } from './types.js';

export type Sleep = (ms: number) => Promise<void>;
export const realSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function isTransient(err: unknown): boolean {
  if (err instanceof HttpError) return err.status === 429 || err.status === 408 || err.status >= 500;
  const status = (err as { status?: unknown })?.status;
  if (typeof status === 'number') return status === 429 || status === 408 || status >= 500;
  // Network-level failures (fetch TypeError, ECONNRESET, timeouts)
  const name = (err as Error)?.name;
  return name === 'TypeError' || name === 'AbortError' || name === 'TimeoutError' || name === 'APIConnectionError';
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
