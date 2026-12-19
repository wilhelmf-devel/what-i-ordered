import { openDb, type Db } from '../src/db/index.js';
import type { ExtractResult } from '../src/llm/schemas.js';
import { createLogger } from '../src/logger.js';

export const silentLogger = createLogger('silent');

export function memDb(): Db {
  return openDb(':memory:').db;
}

let seq = 0;
export function insertEmail(db: Db, over: Partial<{ message_id: string; folder: string; received_at: string; subject: string }> = {}): number {
  seq++;
  const info = db
    .prepare(
      `INSERT INTO emails (message_id, folder, uid, from_name, from_address, subject, received_at, status)
       VALUES (?, ?, ?, 'Shop', 'shop@example.com', ?, ?, 'pending')`,
    )
    .run(
      over.message_id ?? `<m${seq}-${Math.random()}@test>`,
      over.folder ?? 'INBOX',
      seq,
      over.subject ?? `Mail ${seq}`,
      over.received_at ?? '2026-12-01T10:00:00.000Z',
    );
  return Number(info.lastInsertRowid);
}

export function extraction(over: Partial<ExtractResult> = {}): ExtractResult {
  return {
    category: 'order_confirmation',
    merchant_name: 'Beispiel Shop',
    merchant_domain: 'beispiel-shop.example',
    order_number: '100-4711',
    order_date: '2026-12-01',
    items: [],
    total_cents: 4899,
    currency: 'EUR',
    payment_method: null,
    expected_delivery_date: null,
    tracking_number: null,
    carrier: null,
    is_suspicious: false,
    suspicious_reasons: [],
    summary: 'Bestellung eingegangen.',
    ...over,
  };
}
