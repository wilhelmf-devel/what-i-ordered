import { describe, expect, it } from 'vitest';
import { arrivalGate, computeWarnings, deriveStatus, severity, type WarningInput } from '../src/pipeline/status.js';

const s = { today: '2026-12-19', deliveryOverdueDays: 14, returnRefundWarnDays: 21 };
const base: WarningInput = {
  status: 'ordered',
  suspicious: 0,
  suspicious_cleared: 0,
  resolved: 0,
  orphan: 0,
  user_confirmed: null,
  user_arrived: 0,
  order_date: '2026-12-10',
  expected_delivery_date: null,
  created_date: '2026-12-10',
  return_started_date: null,
};

describe('warnings', () => {
  it('overdue: expected date + 3 days', () => {
    expect(computeWarnings({ ...base, expected_delivery_date: '2026-12-16' }, s)).toEqual([]);
    expect(computeWarnings({ ...base, expected_delivery_date: '2026-12-15' }, s)).toEqual(['overdue']);
  });

  it('overdue: order date + DELIVERY_OVERDUE_DAYS without expected date', () => {
    expect(computeWarnings({ ...base, order_date: '2026-12-05' }, s)).toEqual([]);
    expect(computeWarnings({ ...base, order_date: '2026-12-04' }, s)).toEqual(['overdue']);
  });

  it('no overdue once delivered or ticked as arrived', () => {
    expect(computeWarnings({ ...base, order_date: '2026-11-01', status: 'delivered' }, s)).toEqual([]);
    expect(computeWarnings({ ...base, order_date: '2026-11-01', user_arrived: 1 }, s)).toEqual([]);
  });

  it('refund_missing after RETURN_REFUND_WARN_DAYS', () => {
    const r = { ...base, status: 'return_started' };
    expect(computeWarnings({ ...r, return_started_date: '2026-11-28' }, s)).toEqual([]);
    expect(computeWarnings({ ...r, return_started_date: '2026-11-27' }, s)).toEqual(['refund_missing']);
    expect(computeWarnings({ ...r, status: 'refunded', return_started_date: '2026-10-01' }, s)).toEqual([]);
  });

  it('suspicious, disputed and orphan', () => {
    expect(computeWarnings({ ...base, suspicious: 1, orphan: 1 }, s)).toEqual(['suspicious', 'orphan']);
    expect(computeWarnings({ ...base, user_confirmed: 'disputed' }, s)).toEqual(['disputed']);
  });

  it('the user saying "yes, I ordered this" settles a missing order confirmation', () => {
    expect(computeWarnings({ ...base, orphan: 1 }, s)).toEqual(['orphan']);
    expect(computeWarnings({ ...base, orphan: 1, user_confirmed: 'ok' }, s)).toEqual([]);
    expect(computeWarnings({ ...base, orphan: 1, suspicious: 1, user_confirmed: 'ok' }, s)).toEqual(['suspicious']);
    expect(computeWarnings({ ...base, orphan: 1, suspicious: 1, suspicious_cleared: 1, user_confirmed: 'ok' }, s)).toEqual([]);
  });

  it('severity: red for what needs action, amber for a look', () => {
    expect(severity([])).toBeNull();
    expect(severity(['orphan', 'overdue'])).toBe('attention');
    expect(severity(['overdue', 'refund_missing'])).toBe('danger');
    expect(severity(['disputed'])).toBe('danger');
    expect(severity(['suspicious', 'orphan'])).toBe('danger');
  });

  it('arrival gating', () => {
    const o = { user_arrived: 0, expected_delivery_date: null, order_date: '2026-12-18', created_date: '2026-12-18', has_shipping_event: 0 };
    expect(arrivalGate(o, '2026-12-19', true)).toEqual({ enabled: false, from: '2026-12-20' });
    expect(arrivalGate(o, '2026-12-20', true).enabled).toBe(true);
    expect(arrivalGate({ ...o, has_shipping_event: 1 }, '2026-12-19', true).enabled).toBe(true);
    expect(arrivalGate({ ...o, expected_delivery_date: '2026-12-23' }, '2026-12-19', true)).toEqual({ enabled: false, from: '2026-12-23' });
    expect(arrivalGate(o, '2026-12-19', false).enabled).toBe(true);
  });

  it('derives status from the latest relevant event', () => {
    expect(deriveStatus([], false)).toBe('ordered');
    expect(
      deriveStatus(
        [
          { category: 'order_confirmation', occurred_at: '2026-12-01T00:00:00Z' },
          { category: 'shipping', occurred_at: '2026-12-02T00:00:00Z' },
          { category: 'invoice', occurred_at: '2026-12-03T00:00:00Z' },
        ],
        false,
      ),
    ).toBe('shipped');
    expect(deriveStatus([{ category: 'cancellation', occurred_at: '2026-12-02T00:00:00Z' }], true)).toBe('cancelled');
  });
});
