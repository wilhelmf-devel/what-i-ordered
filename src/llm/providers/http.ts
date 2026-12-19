import { HttpError } from '../types.js';

const TIMEOUT_MS = 120_000;

export async function postJson(url: string, headers: Record<string, string>, body: unknown): Promise<unknown> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) throw new HttpError(res.status, `HTTP ${res.status} from ${new URL(url).host}: ${text.slice(0, 500)}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(502, `non-JSON response from ${new URL(url).host}`);
  }
}
