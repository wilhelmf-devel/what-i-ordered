import type { Db } from '../db/index.js';
import { dateInTz } from '../util/dates.js';
import type { OrderRow } from './merge.js';
import { refreshStatus } from './merge.js';
import { arrivalGate, computeWarnings, type ArrivalGate, type Warning } from './status.js';

export interface OrderItem {
  name: string;
  quantity: number;
  price_cents: number | null;
}

export interface OrderView extends OrderRow {
  items: OrderItem[];
  warnings: Warning[];
  gate: ArrivalGate;
  /** Date of the earliest mail of this order (not when the app processed it, which may be a backfill). */
  created_date: string;
  return_started_date: string | null;
  has_shipping_event: number;
  suspicious_cleared: number;
  resolved: number;
  /** order_date, or the date the order was first seen. */
  sort_date: string;
}

export interface ViewSettings {
  now: Date;
  timeZone: string;
  deliveryOverdueDays: number;
  returnRefundWarnDays: number;
  arrivalCheckGating: boolean;
}

const BASE_QUERY = `
  SELECT o.*,
    (SELECT MAX(occurred_at) FROM order_events e WHERE e.order_id = o.id AND e.category = 'return') AS return_started_at,
    EXISTS (SELECT 1 FROM order_events e WHERE e.order_id = o.id AND e.category IN ('shipping', 'delivery')) AS has_shipping_event,
    (o.user_confirmed IS 'ok' AND o.cleared_event_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM order_events e WHERE e.order_id = o.id AND e.suspicious = 1 AND e.id > o.cleared_event_id
    )) AS suspicious_cleared,
    -- Good news (refund, cancellation) does not open a settled order again, any other new mail does.
    (o.user_confirmed IS 'disputed' AND o.resolved_event_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM order_events e WHERE e.order_id = o.id AND e.id > o.resolved_event_id
         AND (e.suspicious = 1 OR e.category NOT IN ('refund', 'cancellation'))
    )) AS resolved,
    COALESCE((SELECT MIN(occurred_at) FROM order_events e WHERE e.order_id = o.id), o.created_at) AS first_seen_at
  FROM orders o`;

type RawRow = OrderRow & { return_started_at: string | null; has_shipping_event: number; suspicious_cleared: number; resolved: number; first_seen_at: string };

function toView(db: Db, rows: RawRow[], s: ViewSettings): OrderView[] {
  if (rows.length === 0) return [];
  const today = dateInTz(s.now, s.timeZone);
  const ids = rows.map((r) => r.id);
  const items = db
    .prepare(
      `SELECT order_id, name, quantity, price_cents FROM order_items WHERE order_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`,
    )
    .all(...ids) as (OrderItem & { order_id: number })[];
  const byOrder = new Map<number, OrderItem[]>();
  for (const it of items) {
    const list = byOrder.get(it.order_id) ?? [];
    list.push({ name: it.name, quantity: it.quantity, price_cents: it.price_cents });
    byOrder.set(it.order_id, list);
  }
  return rows.map((r) => {
    const created_date = dateInTz(r.first_seen_at, s.timeZone);
    const return_started_date = r.return_started_at ? dateInTz(r.return_started_at, s.timeZone) : null;
    const base = { ...r, created_date, return_started_date };
    return {
      ...base,
      items: byOrder.get(r.id) ?? [],
      warnings: computeWarnings(base, {
        today,
        deliveryOverdueDays: s.deliveryOverdueDays,
        returnRefundWarnDays: s.returnRefundWarnDays,
      }),
      gate: arrivalGate(base, today, s.arrivalCheckGating),
      sort_date: r.order_date ?? created_date,
    };
  });
}

export function listOrders(db: Db, s: ViewSettings): OrderView[] {
  const rows = db.prepare(`${BASE_QUERY} ORDER BY COALESCE(o.order_date, substr(first_seen_at, 1, 10)) DESC, o.id DESC`).all() as RawRow[];
  return toView(db, rows, s);
}

export function getOrder(db: Db, id: number, s: ViewSettings): OrderView | null {
  const rows = db.prepare(`${BASE_QUERY} WHERE o.id = ?`).all(id) as RawRow[];
  return toView(db, rows, s)[0] ?? null;
}

export interface OrderEventView {
  id: number;
  category: string;
  occurred_at: string;
  summary: string | null;
  suspicious: number;
  suspicious_reasons: string[];
  email: {
    message_id: string;
    folder: string;
    from_name: string | null;
    from_address: string | null;
    subject: string | null;
    received_at: string;
  };
}

export function getOrderEvents(db: Db, orderId: number): OrderEventView[] {
  const rows = db
    .prepare(
      `SELECT e.id, e.category, e.occurred_at, e.summary, e.suspicious, e.suspicious_reasons,
              m.message_id, m.folder, m.from_name, m.from_address, m.subject, m.received_at
         FROM order_events e JOIN emails m ON m.id = e.email_id
        WHERE e.order_id = ? ORDER BY e.occurred_at, e.id`,
    )
    .all(orderId) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: r.id as number,
    category: r.category as string,
    occurred_at: r.occurred_at as string,
    summary: r.summary as string | null,
    suspicious: r.suspicious as number,
    suspicious_reasons: JSON.parse((r.suspicious_reasons as string | null) ?? '[]') as string[],
    email: {
      message_id: r.message_id as string,
      folder: r.folder as string,
      from_name: r.from_name as string | null,
      from_address: r.from_address as string | null,
      subject: r.subject as string | null,
      received_at: r.received_at as string,
    },
  }));
}

/**
 * User check 1: null | ok | disputed. "ok" also settles the suspicious mails received so far,
 * which then count for the status, too (except refunds).
 * The timestamp records the last change (also an undo). Returns false if the order does not exist.
 */
export function setConfirmed(db: Db, id: number, value: 'ok' | 'disputed' | null, now: Date): boolean {
  return db.transaction(() => {
    const res = db
      .prepare(
        `UPDATE orders SET user_confirmed = @value, user_confirmed_at = @now, updated_at = @now,
           cleared_event_id = CASE WHEN @value = 'ok' THEN (SELECT MAX(id) FROM order_events WHERE order_id = @id) END,
           resolved_event_id = NULL, user_resolved_at = NULL
         WHERE id = @id`,
      )
      .run({ value, now: now.toISOString(), id });
    if (res.changes === 0) return false;
    refreshStatus(db, id, now.toISOString());
    return true;
  })();
}

/** User check 2: arrived yes/no. Re-derives the status. */
export function setArrived(db: Db, id: number, value: boolean, now: Date): boolean {
  return db.transaction(() => {
    const res = db
      .prepare('UPDATE orders SET user_arrived = ?, user_arrived_at = ?, updated_at = ? WHERE id = ?')
      .run(value ? 1 : 0, now.toISOString(), now.toISOString(), id);
    if (res.changes === 0) return false;
    refreshStatus(db, id, now.toISOString());
    return true;
  })();
}

/** "The money is back", for refunds that no mail announced. Re-derives the status. */
export function setRefunded(db: Db, id: number, value: boolean, now: Date): boolean {
  return db.transaction(() => {
    const res = db
      .prepare(
        `UPDATE orders SET user_refunded_at = @now, updated_at = @now,
           refunded_event_id = CASE WHEN @value = 1 THEN (SELECT MAX(id) FROM order_events WHERE order_id = @id) END
         WHERE id = @id`,
      )
      .run({ value: value ? 1 : 0, now: now.toISOString(), id });
    if (res.changes === 0) return false;
    refreshStatus(db, id, now.toISOString());
    return true;
  })();
}

/** Settles a disputed order, so that it no longer warns. Changing the answer to check 1 opens it again. */
export function setResolved(db: Db, id: number, value: boolean, now: Date): boolean {
  const res = db
    .prepare(
      `UPDATE orders SET user_resolved_at = @now, updated_at = @now,
         resolved_event_id = CASE WHEN @value = 1 THEN (SELECT MAX(id) FROM order_events WHERE order_id = @id) END
       WHERE id = @id`,
    )
    .run({ value: value ? 1 : 0, now: now.toISOString(), id });
  return res.changes > 0;
}
