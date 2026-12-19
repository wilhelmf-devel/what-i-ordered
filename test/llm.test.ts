import { describe, expect, it, vi } from 'vitest';
import { CallBudget, LlmClient, parseJsonLoose } from '../src/llm/client.js';
import { ExtractResultSchema } from '../src/llm/schemas.js';
import { HttpError, LlmBudgetExceeded, LlmValidationError, type ChatBackend, type ChatRequest } from '../src/llm/types.js';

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
