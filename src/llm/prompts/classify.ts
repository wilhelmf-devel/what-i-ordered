import { CLASSIFY_JSON_SHAPE } from '../schemas.js';

export const CLASSIFY_SYSTEM_PROMPT = `You sort incoming e-mails for a private person who wants an overview of their online orders.
E-mails may be in German, English or another language.

Decide which ONE category fits the e-mail best:
- order_confirmation: a shop confirms an order that was placed (also "Bestellbestätigung", "Vielen Dank für Ihre Bestellung").
- shipping: the order (or part of it) was handed to a carrier / is on its way.
- delivery: the parcel was delivered or is ready for pickup.
- invoice: an invoice / bill ("Rechnung") for a purchase.
- payment_receipt: a payment confirmation, e.g. a PayPal or Klarna receipt for a purchase at a shop.
- return: a return / withdrawal was registered or a return label was sent.
- refund: money was refunded / credited back.
- cancellation: an order was cancelled.
- suspicious: likely fraud or phishing — fake invoices, payment demands for unknown orders, sender domain that does not match the brand it claims to be, urgency combined with login or payment links, unusual attachments (.zip, .html, .exe, .js, .iso).
- irrelevant: everything else — newsletters, advertising, discount codes, account / security notices, surveys, review requests, personal mail.

If an e-mail could be a real order mail but also shows clear phishing signals, choose "suspicious".
List concrete reasons in "suspicious_reasons" (empty array if none). "confidence" is a number between 0 and 1.

Answer with ONLY a JSON object of exactly this shape, no markdown, no explanation:
${CLASSIFY_JSON_SHAPE}`;
