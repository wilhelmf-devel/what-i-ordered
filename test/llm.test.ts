import { describe, expect, it, vi } from 'vitest';
import { CallBudget, LlmClient, parseJsonLoose } from '../src/llm/client.js';
import { RequestPacer } from '../src/llm/retry.js';
import { ExtractResultSchema } from '../src/llm/schemas.js';
import { HttpError, LlmBudgetExceeded, LlmRateLimited, LlmUnavailable, LlmValidationError, type ChatBackend, type ChatRequest } from '../src/llm/types.js';

function backend(answers: (string | Error)[], supportsPdf = true) {
  const calls: ChatRequest[] = [];
  const b: ChatBackend = {
    name: 'mock',
    supportsPdf,
    complete: vi.fn(async (req: ChatRequest) => {
      calls.push(req);
      const a = answers.shift();
      if (a === undefined) throw new Error('no more answers');
      if (a instanceof Error) throw a;
      return a;
    }),
  };
  return { b, calls };
}

const client = (b: ChatBackend) =>
  new LlmClient({ backend: b, modelClassify: 'small', modelExtract: 'big', language: 'de', sleep: async () => {}, backoffBaseMs: 1 });

const classifyInput = {
  fromName: 'Shop',
  fromAddress: 'shop@example.com',
  replyTo: null,
  subject: 'Bestellung',
  date: '2026-12-01T10:00:00Z',
  attachmentNames: [],
  bodyStart: 'x'.repeat(2000),
};
const validExtract = JSON.stringify({
  category: 'order_confirmation',
  merchant_name: 'Shop',
  merchant_domain: null,
  order_number: '1',
  order_date: '2026-12-01',
  items: [{ name: 'A', quantity: 1, price_cents: 100 }],
  total_cents: 100,
  currency: 'eur',
  payment_method: null,
  expected_delivery_date: null,
  tracking_number: null,
  carrier: null,
  is_suspicious: false,
  suspicious_reasons: [],
  summary: 'ok',
});

describe('LLM client', () => {
  it('classifies with the small model and truncates the body', async () => {
    const { b, calls } = backend(['{"category":"shipping","confidence":0.9,"suspicious_reasons":[]}']);
    const r = await client(b).classify(classifyInput);
    expect(r.category).toBe('shipping');
    expect(calls[0]!.model).toBe('small');
    expect(calls[0]!.user).not.toContain('x'.repeat(801));
  });

  it('accepts JSON wrapped in markdown fences', async () => {
    expect(parseJsonLoose('Here:\n```json\n{"a":1}\n```')).toEqual({ a: 1 });
  });

  it('accepts an answer wrapped in a list without a retry', async () => {
    const verdict = (category: string) => `{"category":"${category}","confidence":0.9,"suspicious_reasons":[]}`;
    const extractInput = { ...classifyInput, body: 'x', pdfs: [] };
    const one = backend([`[${verdict('shipping')}]`, `[${validExtract}]`]);
    expect((await client(one.b).classify(classifyInput)).category).toBe('shipping');
    expect((await client(one.b).extract(extractInput)).merchant_name).toBe('Shop');
    // Stage 1: any verdict that is not "irrelevant" sends the mail to stage 2.
    const many = backend([`[${verdict('irrelevant')},${verdict('invoice')}]`, `[${verdict('irrelevant')},${verdict('irrelevant')}]`]);
    expect((await client(many.b).classify(classifyInput)).category).toBe('invoice');
    expect((await client(many.b).classify(classifyInput)).category).toBe('irrelevant');
    // Stage 2: never silently drop one of several orders; empty lists are invalid, too.
    const bad = backend([`[${validExtract},${validExtract}]`, '[]']);
    await expect(client(bad.b).extract(extractInput)).rejects.toBeInstanceOf(LlmValidationError);
    expect(bad.calls[1]!.user).toContain('not a list');
  });

  it('retries once with the validation error appended, then succeeds', async () => {
    const { b, calls } = backend(['{"category":"banana"}', '{"category":"irrelevant","confidence":1,"suspicious_reasons":[]}']);
    const r = await client(b).classify(classifyInput);
    expect(r.category).toBe('irrelevant');
    expect(calls).toHaveLength(2);
    expect(calls[1]!.user).toContain('previous answer was not valid');
    expect(calls[1]!.user).toContain('category');
  });

  it('fails after the second invalid answer', async () => {
    const { b } = backend(['not json', '{"also": "wrong"}']);
    await expect(client(b).classify(classifyInput)).rejects.toBeInstanceOf(LlmValidationError);
  });

  it('retries transient errors (429/5xx) with backoff, not permanent ones', async () => {
    const t = backend([new HttpError(429, 'slow down'), new HttpError(503, 'busy'), validExtract]);
    const r = await client(t.b).extract({ ...classifyInput, body: 'b', pdfs: [] });
    expect(r.currency).toBe('EUR');
    expect(t.calls).toHaveLength(3);

    const p = backend([new HttpError(401, 'bad key'), validExtract]);
    await expect(client(p.b).extract({ ...classifyInput, body: 'b', pdfs: [] })).rejects.toThrow('bad key');
  });

  it('sends PDFs natively when supported', async () => {
    const { b, calls } = backend([validExtract], true);
    await client(b).extract({ ...classifyInput, body: 'b', pdfs: [{ filename: 'r.pdf', content: Buffer.from('%PDF') }] });
    expect(calls[0]!.pdfs).toHaveLength(1);
    expect(calls[0]!.model).toBe('big');
  });

  it('caps the extraction text', async () => {
    const { b, calls } = backend([validExtract], false);
    await client(b).extract({ ...classifyInput, body: 'y'.repeat(50_000), pdfs: [] });
    expect(calls[0]!.user.length).toBeLessThan(31_000);
  });

  it('respects the call budget', async () => {
    const { b } = backend([validExtract, validExtract]);
    const c = client(b);
    c.budget = new CallBudget(1);
    await c.extract({ ...classifyInput, body: 'b', pdfs: [] });
    await expect(c.extract({ ...classifyInput, body: 'b', pdfs: [] })).rejects.toBeInstanceOf(LlmBudgetExceeded);
  });

  it('normalizes sloppy extraction values', () => {
    const r = ExtractResultSchema.parse({
      category: 'invoice',
      merchant_name: '  Shop ',
      order_date: '2026-02-30',
      expected_delivery_date: '2026-12-24T00:00:00Z',
      total_cents: '4999',
      items: null,
      is_suspicious: 'false',
    });
    expect(r.merchant_name).toBe('Shop');
    expect(r.order_date).toBeNull();
    expect(r.expected_delivery_date).toBe('2026-12-24');
    expect(r.total_cents).toBe(4999);
    expect(r.items).toEqual([]);
    expect(r.is_suspicious).toBe(false);
  });
});

/** Fake clock whose sleep advances time, so pacing is observable without real waiting. */
function fakeClock() {
  let t = 1_000_000;
  const sleeps: number[] = [];
  return {
    now: () => t,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    },
    advance: (ms: number) => {
      t += ms;
    },
    sleeps,
  };
}

const okClassify = '{"category":"shipping","confidence":0.9,"suspicious_reasons":[]}';

describe('request pacing and rate limits', () => {
  it('RequestPacer spaces calls by 60s / rpm and does not wait when enough time passed', async () => {
    const c = fakeClock();
    const p = new RequestPacer(60, c.sleep, c.now);
    await p.wait();
    await p.wait();
    c.advance(1500);
    await p.wait();
    c.advance(400);
    await p.wait();
    expect(c.sleeps).toEqual([1000, 600]);
  });

  it('RequestPacer with 0 never waits', async () => {
    const c = fakeClock();
    const p = new RequestPacer(0, c.sleep, c.now);
    await p.wait();
    await p.wait();
    expect(c.sleeps).toEqual([]);
  });

  it('paces consecutive LLM calls when LLM_REQUESTS_PER_MINUTE is set', async () => {
    const c = fakeClock();
    const { b } = backend([okClassify, okClassify, okClassify]);
    const llm = new LlmClient({
      backend: b, modelClassify: 's', modelExtract: 'b', language: 'de',
      sleep: c.sleep, now: c.now, requestsPerMinute: 10,
    });
    await llm.classify(classifyInput);
    await llm.classify(classifyInput);
    await llm.classify(classifyInput);
    expect(c.sleeps).toEqual([6000, 6000]);
  });

  it('paces retries too, so a 429 retry does not burst', async () => {
    const c = fakeClock();
    const { b } = backend([new HttpError(429, 'slow down'), okClassify]);
    const llm = new LlmClient({
      backend: b, modelClassify: 's', modelExtract: 'b', language: 'de',
      sleep: c.sleep, now: c.now, requestsPerMinute: 10, backoffBaseMs: 1000,
    });
    await expect(llm.classify(classifyInput)).resolves.toMatchObject({ category: 'shipping' });
    // backoff 1000 ms, then the pacer tops it up to the 6000 ms interval
    expect(c.sleeps).toEqual([1000, 5000]);
  });

  it('turns a 429 that survives all retries into LlmRateLimited', async () => {
    const { b } = backend([1, 2, 3, 4].map(() => new HttpError(429, 'quota exceeded')));
    await expect(client(b).classify(classifyInput)).rejects.toBeInstanceOf(LlmRateLimited);
    expect(b.complete).toHaveBeenCalledTimes(4);
  });

  it('recognises 429 from SDK errors that only carry a status field', async () => {
    const sdkErr = Object.assign(new Error('rate_limit_error'), { status: 429 });
    const { b } = backend([sdkErr, sdkErr, sdkErr, sdkErr]);
    await expect(client(b).classify(classifyInput)).rejects.toBeInstanceOf(LlmRateLimited);
  });

  it('turns outages and rejected keys into LlmUnavailable; only the latter is fatal for all mails', async () => {
    const outage = backend([1, 2, 3, 4].map(() => new HttpError(503, 'overloaded')));
    await expect(client(outage.b).classify(classifyInput)).rejects.toMatchObject({ constructor: LlmUnavailable, fatal: false });
    for (const e of [new HttpError(401, 'nope'), new HttpError(404, 'no such model'), new HttpError(400, 'API key not valid')]) {
      const { b } = backend([e]);
      await expect(client(b).classify(classifyInput)).rejects.toMatchObject({ constructor: LlmUnavailable, fatal: true });
      expect(b.complete).toHaveBeenCalledTimes(1);
    }
  });

  it('other errors stay as they are', async () => {
    const { b } = backend([new HttpError(400, 'bad request')]);
    const err = await client(b).classify(classifyInput).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err).not.toBeInstanceOf(LlmRateLimited);
  });
});
