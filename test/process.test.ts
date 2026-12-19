import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseEmail } from '../src/mail/parse.js';
import { getOrderEvents, listOrders } from '../src/pipeline/orders.js';
import { markAttemptFailed, processEmail, type EmailRow } from '../src/pipeline/process.js';
import { FakeLlm } from './fake-llm.js';
import { extraction, memDb } from './helpers.js';

const FIX = join(import.meta.dirname, 'fixtures');
const now = new Date('2026-12-19T10:00:00Z');
const view = { now, timeZone: 'Europe/Berlin', deliveryOverdueDays: 14, returnRefundWarnDays: 21, arrivalCheckGating: true };

async function ingest(db: ReturnType<typeof memDb>, llm: FakeLlm, file: string, folder = 'INBOX') {
  const mail = await parseEmail(readFileSync(join(FIX, file)));
  const info = db
    .prepare(`INSERT INTO emails (message_id, folder, uid, from_name, from_address, subject, received_at, status) VALUES (?, ?, 1, ?, ?, ?, ?, 'pending')`)
    .run(mail.messageId, folder, mail.fromName, mail.fromAddress, mail.subject, mail.date.toISOString());
  const row: EmailRow = { id: Number(info.lastInsertRowid), message_id: mail.messageId, folder, uid: 1, received_at: mail.date.toISOString(), attempts: 0 };
  return processEmail(db, llm, row, mail, { skipClassify: folder === 'Rechnungen', now });
}

describe('mail parsing', () => {
  it('parses all fixtures and never keeps link targets in the text', async () => {
    for (const f of readdirSync(FIX).filter((x) => x.endsWith('.eml'))) {
      const m = await parseEmail(readFileSync(join(FIX, f)));
      expect(m.messageId).toMatch(/^<.+>$/);
      expect(m.subject).not.toBe('');
    }
    const html = await parseEmail(readFileSync(join(FIX, '01-order-confirmation.eml')));
    expect(html.text).toContain('Bestellnummer: #100-4711');
    expect(html.text).not.toContain('https://beispiel-shop.example/konto');
    const fake = await parseEmail(readFileSync(join(FIX, '05-fake-invoice.eml')));
    expect(fake.attachmentNames).toEqual(['Rechnung_99812.zip']);
  });
});

describe('pipeline processing (mocked LLM)', () => {
  it('merges confirmation, shipping and delivery into one order with a timeline', async () => {
    const db = memDb();
    const llm = new FakeLlm();
    for (const f of ['01-order-confirmation.eml', '02-shipping.eml', '03-delivery.eml', '04-newsletter.eml']) await ingest(db, llm, f);
    const orders = listOrders(db, view);
    expect(orders).toHaveLength(1);
    const o = orders[0]!;
    expect(o.status).toBe('delivered');
    expect(o.items).toHaveLength(2);
    expect(o.tracking_number).toBe('00340434161234567890');
    expect(getOrderEvents(db, o.id).map((e) => e.category)).toEqual(['order_confirmation', 'shipping', 'delivery']);
    expect((db.prepare(`SELECT status FROM emails WHERE subject LIKE 'Nur heute%'`).get() as { status: string }).status).toBe('irrelevant');
  });

  it('a suspicious mail without order number, amount or tracking number creates no order card', async () => {
    const db = memDb();
    const llm = new FakeLlm();
    llm.override = extraction({
      category: 'suspicious',
      order_number: null,
      total_cents: null,
      order_date: null,
      is_suspicious: true,
      suspicious_reasons: ['dubious advertising'],
    });
    const r = await ingest(db, llm, '04-newsletter.eml');
    expect(r).toEqual({ status: 'irrelevant', category: 'suspicious' });
    expect(listOrders(db, view)).toHaveLength(0);
    expect(db.prepare('SELECT status, category FROM emails').get()).toEqual({ status: 'irrelevant', category: 'suspicious' });
  });

  it('stage 2 has the final say on "suspicious": a stage-1 suspicion alone does not flag the order', async () => {
    const db = memDb();
    const llm = new FakeLlm();
    llm.classifyOverride = { category: 'suspicious', confidence: 0.6, suspicious_reasons: ['unknown payment domain'] };
    const r = await ingest(db, llm, '01-order-confirmation.eml');
    expect(r.status).toBe('extracted');
    const [o] = listOrders(db, view);
    expect(o!.suspicious).toBe(0);
    expect(o!.warnings).not.toContain('suspicious');
    expect(getOrderEvents(db, o!.id)[0]!.suspicious_reasons).toEqual([]);
  });

  it('a fake invoice becomes a suspicious orphan in the warnings', async () => {
    const db = memDb();
    const r = await ingest(db, new FakeLlm(), '05-fake-invoice.eml');
    expect(r.status).toBe('extracted');
    const [o] = listOrders(db, view);
    expect(o!.warnings).toEqual(expect.arrayContaining(['suspicious', 'orphan']));
  });

  it('a return without refund after 21 days shows refund_missing', async () => {
    const db = memDb();
    await ingest(db, new FakeLlm(), '07-return.eml');
    const [o] = listOrders(db, view);
    expect(o!.status).toBe('return_started');
    expect(o!.warnings).toContain('refund_missing');
  });

  it('manual folder mails skip stage 1', async () => {
    const db = memDb();
    const llm = new FakeLlm();
    const r = await ingest(db, llm, '04-newsletter.eml', 'Rechnungen');
    expect(llm.classifyCalls).toBe(0);
    expect(llm.extractCalls).toBe(1);
    expect(r.status).toBe('extracted'); // kept for review even though the LLM found it irrelevant
  });

  it('marks a mail failed after 3 failed attempts', () => {
    const db = memDb();
    const id = Number(
      db.prepare(`INSERT INTO emails (message_id, folder, uid, received_at, status) VALUES ('<x@y>', 'INBOX', 1, ?, 'pending')`).run(now.toISOString())
        .lastInsertRowid,
    );
    expect(markAttemptFailed(db, id, 'e1', now)).toBe('pending');
    expect(markAttemptFailed(db, id, 'e2', now)).toBe('pending');
    expect(markAttemptFailed(db, id, 'e3', now)).toBe('failed');
  });
});
