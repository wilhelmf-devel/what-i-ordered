import type { ClassifyInput, ExtractInput, LlmProvider } from '../src/llm/types.js';
import type { ClassifyResult, ExtractResult } from '../src/llm/schemas.js';
import { extraction } from './helpers.js';

/** Deterministic stand-in for an LLM, keyed on the fixture subjects. */
export function fakeExtraction(subject: string): ExtractResult {
  if (/Bestellung Nr\. 100-4711/.test(subject))
    return extraction({
      order_date: '2026-12-14',
      expected_delivery_date: '2026-12-18',
      items: [
        { name: 'Wasserkocher Edelstahl 1,7 l', quantity: 1, price_cents: 2999 },
        { name: 'Teetassen Porzellan', quantity: 2, price_cents: 950 },
      ],
      payment_method: 'PayPal',
    });
  if (/wurde versandt/.test(subject))
    return extraction({ category: 'shipping', order_date: null, total_cents: null, tracking_number: '00340434161234567890', carrier: 'DHL', expected_delivery_date: '2026-12-17' });
  if (/Zugestellt/.test(subject)) return extraction({ category: 'delivery', order_date: null, total_cents: null });
  if (/Mahnung/.test(subject))
    return extraction({
      category: 'suspicious',
      merchant_name: 'Amaz0n Rechnungsservice',
      merchant_domain: 'amaz0n-rechnung.example',
      order_number: null,
      order_date: null,
      total_cents: 38900,
      is_suspicious: true,
      suspicious_reasons: ['Absender-Domain passt nicht zur Marke', 'ZIP-Anhang', 'Druck mit Kontosperrung'],
      summary: 'Angebliche Mahnung über 389 €, vermutlich Betrug.',
    });
  if (/Zahlung an Strickwaren/.test(subject))
    return extraction({ category: 'payment_receipt', merchant_name: 'Strickwaren Kleinmann', merchant_domain: 'strickwaren-kleinmann.example', order_number: null, order_date: '2026-12-12', total_cents: 6400 });
  if (/Retoure/.test(subject))
    return extraction({ category: 'return', merchant_name: 'Schuh Express', merchant_domain: 'schuh-express.example', order_number: 'SE-55120', order_date: null, total_cents: 8995 });
  return extraction({ category: 'irrelevant' });
}

export class FakeLlm implements LlmProvider {
  classifyCalls = 0;
  extractCalls = 0;
  /** If set, returned for every mail instead of the subject-based fake. */
  override: ExtractResult | null = null;
  /** If set, stage 1 returns this instead. */
  classifyOverride: ClassifyResult | null = null;
  async classify(i: ClassifyInput): Promise<ClassifyResult> {
    this.classifyCalls++;
    if (this.classifyOverride) return this.classifyOverride;
    const x = this.override ?? fakeExtraction(i.subject);
    return { category: x.category, confidence: 0.9, suspicious_reasons: x.suspicious_reasons };
  }
  async extract(i: ExtractInput): Promise<ExtractResult> {
    this.extractCalls++;
    return this.override ?? fakeExtraction(i.subject);
  }
}
