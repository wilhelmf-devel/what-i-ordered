import type { Db } from '../db/index.js';
import type { Category, ExtractResult } from '../llm/schemas.js';
import { addDays } from '../util/dates.js';
import { merchantKeys, orderNumberKey } from './normalize.js';
import { deriveStatus, type StatusEvent } from './status.js';

/** Categories that prove an order was actually placed (an order without one is an "orphan"). */
const ORDER_PROOF: ReadonlySet<Category> = new Set(['order_confirmation', 'payment_receipt']);
/** Categories whose amount is the order total (refund/return amounts may be partial). */
/** Mails of one order without any number that arrive this close together are merged. */
const SAME_BURST_MS = 60 * 60 * 1000;
const TOTAL_SOURCES: ReadonlySet<Category> = new Set(['order_confirmation', 'invoice', 'payment_receipt']);

export interface OrderRow {
  id: number;
  merchant_name: string;
  merchant_key: string;
  merchant_name_key: string;
  order_number: string | null;
  order_number_key: string | null;
  order_date: string | null;
  total_cents: number | null;
  currency: string | null;
  payment_method: string | null;
  expected_delivery_date: string | null;
  tracking_number: string | null;
  carrier: string | null;
  status: string;
  orphan: number;
  suspicious: number;
  user_confirmed: string | null;
  user_confirmed_at: string | null;
  /** Latest event when the user said "ok"; suspicious events up to it are settled. */
  cleared_event_id: number | null;
  /** Latest event when the user said "the money is back"; a later return waits for its money again. */
  refunded_event_id: number | null;
  user_refunded_at: string | null;
  /** Latest event when the user settled a disputed order. */
  resolved_event_id: number | null;
  user_resolved_at: string | null;
  user_arrived: number;
  user_arrived_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface MergeInput {
  emailId: number;
  /** ISO timestamp of the source mail. */
  occurredAt: string;
  extraction: ExtractResult;
  /** Used when the LLM could not name the merchant. */
  fallbackMerchantName: string;
  fallbackMerchantDomain: string | null;
  now: Date;
}

export interface MergeResult {
  orderId: number;
  created: boolean;
  eventId: number;
  suspicious: boolean;
}

function itemsScore(items: { price_cents: number | null }[]): number {
  return items.length * 2 + items.filter((i) => i.price_cents !== null).length;
}

/** Order number as shown to the user: trimmed, without a leading "#". */
function displayOrderNumber(nr: string | null): string | null {
  return nr ? nr.trim().replace(/^#+\s*/, '') : null;
}

/**
 * True for order numbers that are unlikely to collide between shops: at least 6 characters and
 * containing both letters and digits (e.g. "ABC4XYZ9", "DE-2026N0000001"), or at least 10 digits.
 * Short numeric ones like "3318" are common to many small shops and need the merchant to match.
 */
export function isDistinctiveOrderNumber(key: string): boolean {
  const alnum = key.replace(/[^A-Z0-9]/g, '');
  if (/^\d+$/.test(alnum)) return alnum.length >= 10;
  return alnum.length >= 6 && /[A-Z]/.test(alnum) && /\d/.test(alnum);
}

function findOrder(
  db: Db,
  x: ExtractResult,
  keys: { merchantKey: string; nameKey: string },
  occurredAt: string,
): OrderRow | undefined {
  const merchantClause = '(merchant_key = @mk OR merchant_name_key = @nk)';
  const params = { mk: keys.merchantKey, nk: keys.nameKey };

  // 1. Primary: merchant + order number
  const nrKey = orderNumberKey(x.order_number);
  if (nrKey) {
    const hit = db
      .prepare(`SELECT * FROM orders WHERE order_number_key = @nr AND ${merchantClause} ORDER BY id LIMIT 1`)
      .get({ ...params, nr: nrKey }) as OrderRow | undefined;
    if (hit) return hit;
  }

  // 1b. Same distinctive order number at a different merchant name, e.g. a reseller platform (Digistore24)
  //     and the shop it sells for. Only an unambiguous hit with a compatible total counts.
  if (nrKey && isDistinctiveOrderNumber(nrKey)) {
    const hits = db
      .prepare(
        `SELECT * FROM orders WHERE order_number_key = @nr
           AND (total_cents IS NULL OR @total IS NULL OR total_cents = @total)`,
      )
      .all({ nr: nrKey, total: x.total_cents }) as OrderRow[];
    if (hits.length === 1) return hits[0];
  }

  // 2. Same merchant + same tracking number (shipping notices often lack order number and total)
  if (x.tracking_number) {
    const hits = db
      .prepare(`SELECT * FROM orders WHERE tracking_number = @tn AND ${merchantClause}`)
      .all({ ...params, tn: x.tracking_number }) as OrderRow[];
    if (hits.length === 1) return hits[0];
  }

  // 3. Fallback: same merchant, order date within ±3 days, same total. Only an unambiguous match counts.
  if (x.order_date && x.total_cents !== null) {
    const hits = db
      .prepare(
        `SELECT * FROM orders WHERE ${merchantClause} AND total_cents = @total
           AND order_date BETWEEN @from AND @to
           ${nrKey ? 'AND order_number_key IS NULL' : ''}`,
      )
      .all({ ...params, total: x.total_cents, from: addDays(x.order_date, -3), to: addDays(x.order_date, 3) }) as OrderRow[];
    if (hits.length === 1) return hits[0];
  }

  // 4. Some shops send two mails within minutes for one order (e.g. a plain and a styled confirmation),
  //    neither with an order number. Same merchant, no order or tracking number on either side,
  //    a mail of that order within 60 minutes and no contradicting total or order date.
  if (!nrKey && !x.tracking_number) {
    const t = new Date(occurredAt).getTime();
    const hits = db
      .prepare(
        `SELECT DISTINCT o.* FROM orders o JOIN order_events ev ON ev.order_id = o.id
          WHERE (o.merchant_key = @mk OR o.merchant_name_key = @nk)
            AND o.order_number_key IS NULL AND o.tracking_number IS NULL
            AND (o.total_cents IS NULL OR @total IS NULL OR o.total_cents = @total)
            AND (o.order_date IS NULL OR @od IS NULL OR o.order_date = @od)
            AND ev.occurred_at BETWEEN @from AND @to`,
      )
      .all({
        ...params,
        total: x.total_cents,
        od: x.order_date,
        from: new Date(t - SAME_BURST_MS).toISOString(),
        to: new Date(t + SAME_BURST_MS).toISOString(),
      }) as OrderRow[];
    if (hits.length === 1) return hits[0];
  }
  return undefined;
}

/**
 * Attaches one extraction result as an event to exactly one order (existing or new).
 * Runs in a transaction. Never touches user-set fields.
 */
export function mergeExtraction(db: Db, input: MergeInput): MergeResult {
  return db.transaction((): MergeResult => {
    const x = input.extraction;
    const nowIso = input.now.toISOString();
    const merchantName = x.merchant_name ?? input.fallbackMerchantName;
    const keys = merchantKeys(merchantName, x.merchant_domain ?? input.fallbackMerchantDomain);
    const category: Category = x.category;
    // Only stage 2 decides: it sees the whole mail; stage 1 only routes suspicious mails to it.
    const suspicious = x.is_suspicious || x.category === 'suspicious';
    const reasons = suspicious ? [...new Set(x.suspicious_reasons)] : [];
    const nrKey = orderNumberKey(x.order_number);

    let order = findOrder(db, x, keys, input.occurredAt);
    let created = false;

    if (!order) {
      const info = db
        .prepare(
          `INSERT INTO orders (merchant_name, merchant_key, merchant_name_key, order_number, order_number_key,
             order_date, total_cents, currency, payment_method, expected_delivery_date, tracking_number, carrier,
             status, orphan, suspicious, created_at, updated_at)
           VALUES (@merchant_name, @merchant_key, @merchant_name_key, @order_number, @order_number_key,
             @order_date, @total_cents, @currency, @payment_method, @expected_delivery_date, @tracking_number, @carrier,
             'ordered', @orphan, @suspicious, @now, @now)`,
        )
        .run({
          merchant_name: merchantName,
          merchant_key: keys.merchantKey,
          merchant_name_key: keys.nameKey,
          order_number: nrKey ? displayOrderNumber(x.order_number) : null,
          order_number_key: nrKey,
          order_date: x.order_date,
          total_cents: x.total_cents,
          currency: x.currency,
          payment_method: x.payment_method,
          expected_delivery_date: x.expected_delivery_date,
          tracking_number: x.tracking_number,
          carrier: x.carrier,
          orphan: ORDER_PROOF.has(category) ? 0 : 1,
          suspicious: suspicious ? 1 : 0,
          now: nowIso,
        });
      order = db.prepare('SELECT * FROM orders WHERE id = ?').get(info.lastInsertRowid) as OrderRow;
      created = true;
    } else {
      // Fill empty fields only; expected delivery date: newest information wins.
      const upd: Partial<OrderRow> = {};
      if (!order.order_number && nrKey) {
        const clash = db
          .prepare('SELECT 1 FROM orders WHERE merchant_key = ? AND order_number_key = ? AND id != ?')
          .get(order.merchant_key, nrKey, order.id);
        if (!clash) {
          upd.order_number = displayOrderNumber(x.order_number);
          upd.order_number_key = nrKey;
        }
      }
      if (!order.order_date && x.order_date) upd.order_date = x.order_date;
      if (order.total_cents === null && x.total_cents !== null && (TOTAL_SOURCES.has(category) || order.orphan)) {
        upd.total_cents = x.total_cents;
      }
      if (!order.currency && x.currency) upd.currency = x.currency;
      if (!order.payment_method && x.payment_method) upd.payment_method = x.payment_method;
      if (x.expected_delivery_date && x.expected_delivery_date !== order.expected_delivery_date) {
        upd.expected_delivery_date = x.expected_delivery_date;
      }
      if (!order.tracking_number && x.tracking_number) upd.tracking_number = x.tracking_number;
      if (!order.carrier && x.carrier) upd.carrier = x.carrier;
      if (order.orphan && ORDER_PROOF.has(category)) {
        upd.orphan = 0;
        // A real confirmation names the shop best.
        if (x.merchant_name) upd.merchant_name = x.merchant_name;
      }
      if (suspicious && !order.suspicious) upd.suspicious = 1;

      const cols = Object.keys(upd);
      if (cols.length) {
        db.prepare(`UPDATE orders SET ${cols.map((c) => `${c} = @${c}`).join(', ')}, updated_at = @now WHERE id = @id`).run({
          ...upd,
          now: nowIso,
          id: order.id,
        });
      }
    }

    const ev = db
      .prepare(
        `INSERT INTO order_events (order_id, email_id, category, occurred_at, summary, suspicious, suspicious_reasons, raw_extraction)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        order.id,
        input.emailId,
        category,
        input.occurredAt,
        x.summary,
        suspicious ? 1 : 0,
        JSON.stringify(reasons),
        JSON.stringify(x),
      );

    // Items: keep those of the most complete event.
    if (x.items.length) {
      const current = db.prepare('SELECT price_cents FROM order_items WHERE order_id = ?').all(order.id) as {
        price_cents: number | null;
      }[];
      if (itemsScore(x.items) > itemsScore(current)) {
        db.prepare('DELETE FROM order_items WHERE order_id = ?').run(order.id);
        const ins = db.prepare('INSERT INTO order_items (order_id, name, quantity, price_cents) VALUES (?, ?, ?, ?)');
        for (const it of x.items) ins.run(order.id, it.name, it.quantity, it.price_cents);
      }
    }

    refreshStatus(db, order.id, nowIso);
    return { orderId: order.id, created, eventId: Number(ev.lastInsertRowid), suspicious };
  })();
}

/** Brings all stored statuses up to date, e.g. after an update changed the rules. */
export function refreshAllStatuses(db: Db, now: Date): void {
  db.transaction(() => {
    for (const { id } of db.prepare('SELECT id FROM orders').all() as { id: number }[]) refreshStatus(db, id, now.toISOString());
  })();
}

/** Recomputes the derived order status from its events and the user's "arrived" tick. */
export function refreshStatus(db: Db, orderId: number, nowIso: string): string {
  const events = db
    .prepare(
      // Suspicious mails do not count (a fake refund must not end the wait for the real one),
      // unless the user has vouched for the order since. Even then a refund does not: "yes, I ordered
      // this" says nothing about the money, the user confirms that separately.
      `SELECT e.category, e.occurred_at FROM order_events e JOIN orders o ON o.id = e.order_id
        WHERE e.order_id = ? AND (e.suspicious = 0 OR (o.user_confirmed = 'ok' AND e.id <= o.cleared_event_id AND e.category != 'refund'))
        ORDER BY e.id`,
    )
    .all(orderId) as StatusEvent[];
  const o = db
    .prepare(
      `SELECT status, user_arrived,
              (refunded_event_id IS NOT NULL AND NOT EXISTS (
                SELECT 1 FROM order_events e WHERE e.order_id = o.id AND e.category = 'return' AND e.suspicious = 0 AND e.id > o.refunded_event_id
              )) AS money_back
         FROM orders o WHERE id = ?`,
    )
    .get(orderId) as { status: string; user_arrived: number; money_back: number };
  const status = deriveStatus(events, !!o.user_arrived, !!o.money_back);
  if (status !== o.status) {
    db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?').run(status, nowIso, orderId);
  }
  return status;
}
