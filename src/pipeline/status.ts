import type { Category } from '../llm/schemas.js';
import { addDays } from '../util/dates.js';

export const ORDER_STATUSES = ['ordered', 'shipped', 'delivered', 'cancelled', 'return_started', 'refunded'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

const STATUS_BY_CATEGORY: Partial<Record<Category, OrderStatus>> = {
  order_confirmation: 'ordered',
  shipping: 'shipped',
  delivery: 'delivered',
  cancellation: 'cancelled',
  return: 'return_started',
  refund: 'refunded',
};

export interface StatusEvent {
  category: string;
  occurred_at: string;
}

/**
 * Status = the status of the latest status-relevant event (invoices and receipts do not move the
 * status; the caller leaves out suspicious mails). Once a return has started, shipping and delivery
 * notices are about the returned parcel, so only a refund or cancellation moves the status on.
 * A user "arrived" tick counts as delivered, "the money is back" ends a return like a refund mail.
 */
export function deriveStatus(events: StatusEvent[], userArrived: boolean, moneyBack = false): OrderStatus {
  let status: OrderStatus = 'ordered';
  let returned = false;
  for (const e of [...events].sort((a, b) => (a.occurred_at < b.occurred_at ? -1 : a.occurred_at > b.occurred_at ? 1 : 0))) {
    const s = STATUS_BY_CATEGORY[e.category as Category];
    if (!s || (returned && (s === 'ordered' || s === 'shipped' || s === 'delivered'))) continue;
    status = s;
    if (s === 'return_started') returned = true;
  }
  if (userArrived && (status === 'ordered' || status === 'shipped')) return 'delivered';
  if (moneyBack && status === 'return_started') return 'refunded';
  return status;
}

export const WARNINGS = ['suspicious', 'disputed', 'orphan', 'overdue', 'refund_missing'] as const;
export type Warning = (typeof WARNINGS)[number];

/** Warnings that need action and stand out in red; the others ask for a look (amber). */
export const DANGER_WARNINGS: ReadonlySet<Warning> = new Set(['suspicious', 'disputed', 'refund_missing']);
export type Severity = 'danger' | 'attention' | null;

export function severity(warnings: readonly Warning[]): Severity {
  if (warnings.some((w) => DANGER_WARNINGS.has(w))) return 'danger';
  return warnings.length > 0 ? 'attention' : null;
}

export interface WarningInput {
  status: string;
  suspicious: number | boolean;
  /** The user vouched for the order and no suspicious mail has come in since. */
  suspicious_cleared: number | boolean;
  /** The user settled a disputed order ("Nein") and nothing new has come in since. */
  resolved: number | boolean;
  orphan: number | boolean;
  user_confirmed: string | null;
  user_arrived: number | boolean;
  order_date: string | null;
  expected_delivery_date: string | null;
  /** Date (YYYY-MM-DD) the order was first seen; used when order_date is unknown. */
  created_date: string;
  /** Date (YYYY-MM-DD) of the latest return event, if any. */
  return_started_date: string | null;
}

export interface WarningSettings {
  today: string;
  deliveryOverdueDays: number;
  returnRefundWarnDays: number;
}

export function computeWarnings(o: WarningInput, s: WarningSettings): Warning[] {
  const w: Warning[] = [];
  const suspicious = o.suspicious && !o.suspicious_cleared && !o.resolved;
  if (suspicious) w.push('suspicious');
  if (o.user_confirmed === 'disputed' && !o.resolved) w.push('disputed');
  // The user vouching for the order ("yes, I ordered this") settles the missing confirmation.
  if (o.orphan && o.user_confirmed !== 'ok' && !o.resolved) w.push('orphan');

  const notDelivered = (o.status === 'ordered' || o.status === 'shipped') && !o.user_arrived;
  if (notDelivered && !suspicious && o.user_confirmed !== 'disputed') {
    const due = o.expected_delivery_date
      ? addDays(o.expected_delivery_date, 3)
      : addDays(o.order_date ?? o.created_date, s.deliveryOverdueDays);
    if (s.today > due) w.push('overdue');
  }

  if (o.status === 'return_started') {
    const since = o.return_started_date ?? o.created_date;
    if (s.today > addDays(since, s.returnRefundWarnDays)) w.push('refund_missing');
  }
  return w;
}

export interface ArrivalGate {
  enabled: boolean;
  /** Date from which the control becomes enabled (YYYY-MM-DD), when gated. */
  from: string | null;
}

/**
 * The "arrived" control is enabled once a shipping/delivery event exists, or the expected
 * delivery date (or order date + 2 days) is reached. Always enabled when already ticked.
 */
export function arrivalGate(
  o: {
    user_arrived: number | boolean;
    expected_delivery_date: string | null;
    order_date: string | null;
    created_date: string;
    has_shipping_event: number | boolean;
  },
  today: string,
  gatingEnabled: boolean,
): ArrivalGate {
  if (!gatingEnabled || o.user_arrived || o.has_shipping_event) return { enabled: true, from: null };
  const from = o.expected_delivery_date ?? addDays(o.order_date ?? o.created_date, 2);
  return today >= from ? { enabled: true, from: null } : { enabled: false, from };
}
