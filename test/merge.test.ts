import { beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/index.js';
import { mergeExtraction, type OrderRow } from '../src/pipeline/merge.js';
import { setArrived, setConfirmed } from '../src/pipeline/orders.js';
import { extraction, insertEmail, memDb } from './helpers.js';

const now = new Date('2026-12-19T10:00:00Z');
let db: Db;

function merge(x: Parameters<typeof extraction>[0], receivedAt = '2026-12-01T10:00:00.000Z') {
  const emailId = insertEmail(db, { received_at: receivedAt });
  return mergeExtraction(db, {
    emailId,
    occurredAt: receivedAt,
    extraction: extraction(x),
    fallbackMerchantName: 'Fallback',
    fallbackMerchantDomain: null,
    now,
  });
}
const order = (id: number) => db.prepare('SELECT * FROM orders WHERE id = ?').get(id) as OrderRow;
const orderCount = () => (db.prepare('SELECT COUNT(*) AS n FROM orders').get() as { n: number }).n;

beforeEach(() => {
  db = memDb();
});

describe('merge', () => {
  it('primary match: merchant + normalized order number', () => {
    const a = merge({ order_number: '#100-4711' });
    const b = merge(
      { category: 'shipping', order_number: ' 100 - 4711 ', total_cents: null, order_date: null, merchant_domain: 'versand.beispiel-shop.example', tracking_number: '0034', carrier: 'DHL' },
      '2026-12-02T10:00:00.000Z',
    );
    const c = merge({ category: 'delivery', order_number: '100-4711', merchant_domain: null, total_cents: null }, '2026-12-03T10:00:00.000Z');
    expect(a.created).toBe(true);
    expect(b.orderId).toBe(a.orderId);
    expect(c.orderId).toBe(a.orderId);
    expect(orderCount()).toBe(1);
    const o = order(a.orderId);
    expect(o.status).toBe('delivered');
    expect(o.tracking_number).toBe('0034');
    expect(o.orphan).toBe(0);
  });

  it('does not match the same order number of a different merchant', () => {
    merge({});
    merge({ merchant_name: 'Anderer Laden', merchant_domain: 'anderer-laden.example' });
    expect(orderCount()).toBe(2);
  });

  it('reseller platform: same distinctive order number and total merge across merchant names', () => {
    const shop = merge({ category: 'payment_receipt', merchant_name: 'Kleiner Shop', merchant_domain: 'kleiner-shop.example', order_number: 'ABC4XYZ9', total_cents: 29400 });
    const platform = merge(
      { category: 'shipping', merchant_name: 'Reseller GmbH', merchant_domain: 'reseller.example', order_number: 'abc4xyz9', total_cents: null, tracking_number: 'T1' },
      '2026-12-02T10:00:00.000Z',
    );
    expect(platform.orderId).toBe(shop.orderId);
    expect(orderCount()).toBe(1);
    expect(order(shop.orderId).tracking_number).toBe('T1');
  });

  it('reseller match needs a distinctive number and a compatible total', () => {
    merge({ order_number: '3318', merchant_domain: 'a.example', merchant_name: 'A' });
    merge({ order_number: '3318', merchant_domain: 'b.example', merchant_name: 'B' });
    expect(orderCount()).toBe(2);
    merge({ order_number: 'ZX81AB', merchant_domain: 'c.example', merchant_name: 'C', total_cents: 1000 });
    merge({ order_number: 'ZX81AB', merchant_domain: 'd.example', merchant_name: 'D', total_cents: 2000 });
    expect(orderCount()).toBe(4);
  });

  it('merges two number-less mails of one merchant that arrive within 60 minutes', () => {
    const none = { order_number: null, total_cents: null, order_date: null, tracking_number: null };
    const a = merge(none, '2026-12-01T10:00:00.000Z');
    const b = merge(none, '2026-12-01T10:05:00.000Z');
    expect(b.orderId).toBe(a.orderId);
    const later = merge(none, '2026-12-01T12:00:00.000Z');
    expect(later.orderId).not.toBe(a.orderId);
    const other = merge({ ...none, merchant_name: 'Anderer Laden', merchant_domain: 'anderer-laden.example' }, '2026-12-01T10:06:00.000Z');
    expect(other.orderId).not.toBe(a.orderId);
  });

  it('fallback match without order number: same merchant, ±3 days, same total', () => {
    const a = merge({ order_number: null, order_date: '2026-12-01' });
    const b = merge({ category: 'payment_receipt', order_number: null, order_date: '2026-12-03', merchant_domain: null });
    expect(b.orderId).toBe(a.orderId);
    const far = merge({ category: 'invoice', order_number: null, order_date: '2026-12-08' });
    expect(far.orderId).not.toBe(a.orderId);
  });

  it('fallback only matches an unambiguous candidate', () => {
    merge({ order_number: 'A1', order_date: '2026-12-01' });
    merge({ order_number: 'A2', order_date: '2026-12-02' });
    const r = merge({ category: 'invoice', order_number: null, order_date: '2026-12-01' });
    expect(r.created).toBe(true);
    expect(orderCount()).toBe(3);
  });

  it('creates an orphan for an invoice/shipping/refund without order', () => {
    const r = merge({ category: 'invoice', order_number: 'R-1', merchant_name: 'Fremd GmbH', merchant_domain: null });
    expect(r.created).toBe(true);
    expect(order(r.orderId).orphan).toBe(1);
    // A later order confirmation clears the orphan flag
    merge({ category: 'order_confirmation', order_number: 'R-1', merchant_name: 'Fremd', merchant_domain: null });
    expect(order(r.orderId).orphan).toBe(0);
  });

  it('flags suspicious events on the order', () => {
    const r = merge({ category: 'suspicious', is_suspicious: true, suspicious_reasons: ['Domain passt nicht'] });
    expect(order(r.orderId).suspicious).toBe(1);
    expect(order(r.orderId).orphan).toBe(1);
    expect(r.suspicious).toBe(true);
  });

  it('fills empty fields, never overwrites filled ones or user fields', () => {
    const a = merge({ payment_method: null, total_cents: 4899 });
    setConfirmed(db, a.orderId, 'ok', now);
    setArrived(db, a.orderId, true, now);
    merge({ category: 'invoice', payment_method: 'PayPal', total_cents: 9999, merchant_name: 'Anders' });
    const o = order(a.orderId);
    expect(o.payment_method).toBe('PayPal');
    expect(o.total_cents).toBe(4899);
    expect(o.merchant_name).toBe('Beispiel Shop');
    expect(o.user_confirmed).toBe('ok');
    expect(o.user_arrived).toBe(1);
  });

  it('keeps items from the most complete event', () => {
    const a = merge({ items: [{ name: 'Kocher', quantity: 1, price_cents: null }] });
    merge({ category: 'invoice', items: [{ name: 'Kocher', quantity: 1, price_cents: 2999 }, { name: 'Tasse', quantity: 2, price_cents: 950 }] });
    merge({ category: 'shipping', items: [{ name: 'Kocher', quantity: 1, price_cents: null }] });
    const items = db.prepare('SELECT name FROM order_items WHERE order_id = ? ORDER BY id').all(a.orderId);
    expect(items).toEqual([{ name: 'Kocher' }, { name: 'Tasse' }]);
  });

  it('status follows the latest relevant event and the arrived tick', () => {
    const a = merge({});
    expect(order(a.orderId).status).toBe('ordered');
    setArrived(db, a.orderId, true, now);
    expect(order(a.orderId).status).toBe('delivered');
    setArrived(db, a.orderId, false, now);
    expect(order(a.orderId).status).toBe('ordered');
    merge({ category: 'return' }, '2026-12-05T10:00:00.000Z');
    expect(order(a.orderId).status).toBe('return_started');
    merge({ category: 'refund', total_cents: 4899 }, '2026-12-10T10:00:00.000Z');
    expect(order(a.orderId).status).toBe('refunded');
  });

  it('shipping and delivery notices after a return are about the return parcel', () => {
    const { orderId } = merge({});
    merge({ category: 'return' }, '2026-12-05T10:00:00.000Z');
    merge({ category: 'shipping' }, '2026-12-06T10:00:00.000Z');
    merge({ category: 'delivery' }, '2026-12-08T10:00:00.000Z');
    expect(order(orderId).status).toBe('return_started');
    // Late processing of a mail from before the return changes nothing either.
    merge({ category: 'delivery' }, '2026-12-03T10:00:00.000Z');
    expect(order(orderId).status).toBe('return_started');
    merge({ category: 'refund' }, '2026-12-10T10:00:00.000Z');
    merge({ category: 'delivery' }, '2026-12-11T10:00:00.000Z');
    expect(order(orderId).status).toBe('refunded');
  });

  it('suspicious mails move the status only once the user vouches for the order, refunds never do', () => {
    const { orderId } = merge({});
    merge({ category: 'return' }, '2026-12-05T10:00:00.000Z');
    merge({ category: 'refund', is_suspicious: true }, '2026-12-10T10:00:00.000Z');
    expect(order(orderId).status).toBe('return_started');
    setConfirmed(db, orderId, 'ok', now);
    expect(order(orderId).status).toBe('return_started');

    const b = merge({ order_number: 'B-2', category: 'shipping', is_suspicious: true }).orderId;
    expect(order(b).status).toBe('ordered');
    setConfirmed(db, b, 'ok', now);
    expect(order(b).status).toBe('shipped');
    setConfirmed(db, b, null, now);
    expect(order(b).status).toBe('ordered');
  });
});
