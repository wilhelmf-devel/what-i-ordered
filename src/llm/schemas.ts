import { z } from 'zod';

export const CATEGORIES = [
  'order_confirmation',
  'shipping',
  'delivery',
  'invoice',
  'payment_receipt',
  'return',
  'refund',
  'cancellation',
  'suspicious',
  'irrelevant',
] as const;
export type Category = (typeof CATEGORIES)[number];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** A YYYY-MM-DD date; anything unparseable becomes null rather than failing the whole extraction. */
const isoDate = z
  .union([z.string(), z.null()]).optional()
  .transform((v) => {
    if (!v) return null;
    const s = v.trim().slice(0, 10);
    if (!DATE_RE.test(s)) return null;
    const d = new Date(`${s}T00:00:00Z`);
    return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s ? null : s;
  });

const nullableString = z
  .union([z.string(), z.null()]).optional()
  .transform((v) => (v && v.trim() !== '' ? v.trim() : null));

/** Integer cents. Accepts numeric strings; rounds stray fractions. */
const cents = z
  .union([z.number(), z.string(), z.null()]).optional()
  .transform((v, ctx) => {
    if (v === null || v === undefined || v === '') return null;
    const n = typeof v === 'number' ? v : Number(v);
    if (!Number.isFinite(n)) {
      ctx.addIssue({ code: 'custom', message: 'must be an integer amount in cents' });
      return z.NEVER;
    }
    return Math.round(n);
  });

const reasons = z
  .union([z.array(z.string()), z.null()]).optional()
  .transform((v) => (v ?? []).map((s) => s.trim()).filter(Boolean));

export const ClassifyResultSchema = z.object({
  category: z.enum(CATEGORIES),
  confidence: z.coerce.number().min(0).max(1).catch(0.5),
  suspicious_reasons: reasons,
});
export type ClassifyResult = z.infer<typeof ClassifyResultSchema>;

export const ExtractItemSchema = z.object({
  name: z.string().trim().min(1),
  quantity: z.coerce.number().int().min(1).catch(1),
  price_cents: cents,
});

export const ExtractResultSchema = z.object({
  category: z.enum(CATEGORIES),
  merchant_name: nullableString,
  merchant_domain: nullableString,
  order_number: nullableString,
  order_date: isoDate,
  items: z
    .union([z.array(ExtractItemSchema), z.null()])
    .optional()
    .transform((v) => v ?? []),
  total_cents: cents,
  currency: nullableString.transform((v) => (v ? v.toUpperCase().slice(0, 3) : null)),
  payment_method: nullableString,
  expected_delivery_date: isoDate,
  tracking_number: nullableString,
  carrier: nullableString,
  is_suspicious: z
    .union([z.boolean(), z.string(), z.null()])
    .optional()
    .transform((v) => v === true || (typeof v === 'string' && v.trim().toLowerCase() === 'true')),
  suspicious_reasons: reasons,
  summary: nullableString,
});
export type ExtractResult = z.infer<typeof ExtractResultSchema>;

/** Human-readable JSON shape descriptions embedded into the prompts. */
export const CLASSIFY_JSON_SHAPE = `{
  "category": "${CATEGORIES.join(' | ')}",
  "confidence": 0.0,
  "suspicious_reasons": ["string"]
}`;

export const EXTRACT_JSON_SHAPE = `{
  "category": "${CATEGORIES.join(' | ')}",
  "merchant_name": "string",
  "merchant_domain": "string | null",
  "order_number": "string | null",
  "order_date": "YYYY-MM-DD | null",
  "items": [{ "name": "string", "quantity": 1, "price_cents": 1999 }],
  "total_cents": 4999,
  "currency": "EUR",
  "payment_method": "string | null",
  "expected_delivery_date": "YYYY-MM-DD | null",
  "tracking_number": "string | null",
  "carrier": "string | null",
  "is_suspicious": false,
  "suspicious_reasons": ["string"],
  "summary": "string"
}`;
