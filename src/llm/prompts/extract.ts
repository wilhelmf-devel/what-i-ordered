import { EXTRACT_JSON_SHAPE } from '../schemas.js';

const LANGUAGE_NAMES = { de: 'German', en: 'English' } as const;

export function extractSystemPrompt(language: 'de' | 'en'): string {
  return `You extract structured order information from e-mails (and attached PDFs) of online shops, payment providers and carriers.
The e-mail may be in German, English or another language.

Rules:
- "category": one of the listed values; same meaning as: order_confirmation, shipping, delivery, invoice, payment_receipt, return, refund, cancellation, suspicious (fraud / phishing / fake invoice), irrelevant.
- "merchant_name": the SHOP where the goods were bought, not the payment provider or carrier. For a PayPal/Klarna receipt use the shop that was paid. For a DHL/DPD/Hermes/UPS notice use the shop that sent the parcel if it is mentioned; otherwise the carrier name.
- "merchant_domain": the shop's web domain (e.g. "example.com") if visible, without "www.", otherwise null.
- "order_number": the shop's order number exactly as written (not invoice number, not tracking number). null if not present.
- "order_date": the date the order was placed (YYYY-MM-DD). null if unknown.
- "items": ordered articles with quantity and unit price in integer cents. Empty array if not listed.
- "total_cents": total amount in INTEGER CENTS (49,99 € -> 4999). For refunds: the refunded amount. null if unknown.
- "currency": ISO 4217 code, e.g. "EUR".
- "expected_delivery_date": the expected delivery date (YYYY-MM-DD; for a range use the last day). null if unknown.
- "tracking_number" / "carrier": if present.
- "is_suspicious": true ONLY if THIS e-mail itself shows concrete signs of fraud or phishing: a fake invoice or payment demand / debit notice for something the recipient evidently did not order, a sender domain that clearly impersonates another brand (e.g. "amaz0n-rechnung.example"), urgency combined with links to log in or to enter payment or bank data, threats (account lock, collection, legal steps), or dangerous attachments (.zip, .html, .exe, .js, .iso). Give concrete "suspicious_reasons" in ${LANGUAGE_NAMES[language]}, each pointing to something visible in the e-mail.
  These are NOT reasons, neither alone nor combined:
  - dubious, overpriced or health / diet products, pushy marketing, upsell offers, poor grammar or odd formatting;
  - spam tags added by a mail server (e.g. "***SPAM***");
  - a payment that is still pending, purchase on invoice ("Kauf auf Rechnung"), payment via Klarna / PayPal / a factoring or payment service, or bank details of a payment service that differ from the shop's name;
  - reseller / payment platforms (e.g. Digistore24, PayPal, Klarna, Stripe, Shopify) sending mails for a shop with another name, using their own checkout, support or country domains (e.g. .com / .ie / checkout-*.com);
  - a Reply-To or support address at the same organisation as the sender;
  - garbled carrier names, or advice to type a tracking number into the carrier's website by hand;
  - that you cannot see the original order: you only see this one e-mail, never conclude anything from mails that are not shown to you.
  A mail that addresses the recipient by name and lists a concrete order (items, prices, order number) is usually genuine, even if the shop is dubious.
- Advertising or newsletters without a concrete order of the recipient: category "irrelevant".
- "summary": ONE short, plain sentence in ${LANGUAGE_NAMES[language]} describing what this e-mail means for the recipient. Do not include any URLs or links.
- Never invent data. Use null when a value is not in the e-mail.

Answer with ONLY a JSON object of exactly this shape, no markdown, no explanation:
${EXTRACT_JSON_SHAPE}`;
}
