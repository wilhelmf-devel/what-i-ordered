import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createI18n } from '../src/i18n/index.js';
import { mergeExtraction } from '../src/pipeline/merge.js';
import type { RunInfo } from '../src/scheduler.js';
import { buildServer } from '../src/web/server.js';
import { extraction, insertEmail, memDb, silentLogger } from './helpers.js';

const config = loadConfig({ IMAP_HOST: 'h', IMAP_USER: 'u', IMAP_PASSWORD: 'p', LLM_API_KEY: 'k', WEBMAIL_URL_TEMPLATE: 'https://mail.example.org/?search={messageId}' });
const now = new Date('2026-12-19T10:00:00Z');

function setup(run: Partial<RunInfo> = {}) {
  const db = memDb();
  const emailId = insertEmail(db, { message_id: '<a b@shop>' });
  const { orderId } = mergeExtraction(db, {
    emailId,
    occurredAt: '2026-12-10T10:00:00Z',
    extraction: extraction({ order_date: '2026-12-10', items: [1, 2, 3, 4, 5].map((n) => ({ name: `Artikel ${n}`, quantity: 1, price_cents: 100 })) }),
    fallbackMerchantName: 'x',
    fallbackMerchantDomain: null,
    now,
  });
  const info: RunInfo = { running: false, lastStartedAt: null, lastFinishedAt: null, lastOk: null, lastError: null, lastStats: null, nextRunAt: null, ...run };
  const app = buildServer({ db, config, i18n: createI18n('de', 'Europe/Berlin'), logger: silentLogger, runInfo: () => info, now: () => now });
  return { app, db, orderId };
}

describe('web', () => {
  it('renders the overview with large-print card content', async () => {
    const { app } = setup();
    const res = await app.inject('/');
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Beispiel Shop');
    expect(res.body).toMatch(/48,99\s€/);
    expect(res.body).toContain('Bestellt am Do, 10.12.2026');
    expect(res.body).toContain('+2 weitere');
    expect(res.body).toContain('Ja – habe ich bestellt');
  });

  it('tabs: "warnings" holds only red warnings, "to check" is split into sections, most urgent first', async () => {
    const { app, db } = setup();
    const add = (x: Parameters<typeof extraction>[0], at: string) =>
      mergeExtraction(db, { emailId: insertEmail(db, {}), occurredAt: at, extraction: extraction(x), fallbackMerchantName: 'x', fallbackMerchantDomain: null, now });
    add({ category: 'suspicious', merchant_name: 'Fake Inkasso', merchant_domain: 'fake.example', order_number: null, total_cents: 2350, order_date: null, is_suspicious: true }, '2026-12-15T10:00:00Z');
    add({ category: 'shipping', merchant_name: 'Kleiner Laden', merchant_domain: 'klein.example', order_number: 'K1', total_cents: null, order_date: null }, '2026-11-20T10:00:00Z');
    const check = (await app.inject('/')).body;
    const pos = (needle: string) => check.indexOf(needle);
    expect(pos('id="sec-danger"')).toBeGreaterThan(0);
    expect(pos('id="sec-danger"')).toBeLessThan(pos('id="sec-attention"'));
    expect(pos('id="sec-attention"')).toBeLessThan(pos('id="sec-confirm"'));
    expect(pos('Fake Inkasso')).toBeLessThan(pos('Kleiner Laden'));
    expect(check).toContain('Achtung – 1 × bitte zuerst ansehen');
    const warnings = (await app.inject('/?tab=warnings')).body;
    expect(warnings).toContain('Fake Inkasso');
    expect(warnings).not.toContain('Kleiner Laden');
    expect(warnings).not.toContain('Beispiel Shop');
  });

  it('shows the date of the mail, not the date it was processed', async () => {
    const { app, db } = setup();
    mergeExtraction(db, {
      emailId: insertEmail(db, {}),
      occurredAt: '2026-10-03T08:00:00Z',
      extraction: extraction({ category: 'shipping', merchant_name: 'Altbestand', merchant_domain: 'alt.example', order_number: 'A1', order_date: null, total_cents: null }),
      fallbackMerchantName: 'x',
      fallbackMerchantDomain: null,
      now,
    });
    const body = (await app.inject('/?tab=all')).body;
    expect(body).toContain('E-Mail vom Sa, 03.10.2026');
    expect(body).toContain('Oktober 2026');
  });

  it('JSON API: confirm and undo', async () => {
    const { app, db, orderId } = setup();
    let res = await app.inject({ method: 'POST', url: `/orders/${orderId}/confirm`, payload: { value: 'disputed' } });
    expect(res.statusCode).toBe(200);
    expect(res.json().order.warnings).toContain('disputed');
    expect(res.json().html).toContain('data-order-card');
    res = await app.inject({ method: 'POST', url: `/orders/${orderId}/confirm`, payload: { value: null } });
    expect(res.json().order.user_confirmed).toBeNull();
    const row = db.prepare('SELECT user_confirmed_at FROM orders WHERE id = ?').get(orderId) as { user_confirmed_at: string };
    expect(row.user_confirmed_at).toBe(now.toISOString());
    res = await app.inject({ method: 'POST', url: `/orders/${orderId}/confirm`, payload: { value: 'maybe' } });
    expect(res.statusCode).toBe(400);
  });

  it('"yes" clears a suspicion until another suspicious mail arrives', async () => {
    const { app, db } = setup();
    // The mail date is chosen by the sender, so a back-dated mail must warn as well.
    const fake = (occurredAt: string) =>
      mergeExtraction(db, {
        emailId: insertEmail(db, {}),
        occurredAt,
        extraction: extraction({ category: 'suspicious', merchant_name: 'Laden', merchant_domain: 'laden.example', order_number: 'L1', order_date: '2026-12-10', is_suspicious: true, suspicious_reasons: ['Komische Domain'] }),
        fallbackMerchantName: 'x',
        fallbackMerchantDomain: null,
        now,
      }).orderId;
    const id = fake('2026-12-15T10:00:00Z');
    const confirm = async (value: string | null) =>
      (await app.inject({ method: 'POST', url: `/orders/${id}/confirm`, payload: { value } })).json();

    expect((await app.inject(`/orders/${id}`)).body).toContain('hebt die Warnung auf');
    let res = await confirm('ok');
    expect(res.order.warnings).toEqual([]);
    expect(res.html).not.toContain('hebt die Warnung auf');
    expect((await app.inject('/?tab=warnings')).body).not.toContain('Laden');
    expect((await app.inject(`/orders/${id}`)).body).toContain('Komische Domain');

    expect((await confirm(null)).order.warnings).toContain('suspicious');
    expect((await confirm('disputed')).order.warnings).toEqual(['suspicious', 'disputed', 'orphan']);

    await confirm('ok');
    expect(fake('2026-12-01T10:00:00Z')).toBe(id);
    const page = (await app.inject(`/orders/${id}`)).body;
    expect(page).toContain('hebt die Warnung auf');
    expect(page).toMatch(/name="value" value="ok"/);
    res = await confirm('ok');
    expect(res.order.warnings).toEqual([]);
  });

  it('"the money is back" ends a return until the next return', async () => {
    const { app, db, orderId } = setup();
    const mail = (category: 'return' | 'refund', at: string) =>
      mergeExtraction(db, { emailId: insertEmail(db, {}), occurredAt: at, extraction: extraction({ category }), fallbackMerchantName: 'x', fallbackMerchantDomain: null, now });
    const post = (value: unknown) => app.inject({ method: 'POST', url: `/orders/${orderId}/refunded`, payload: { value } });
    expect((await post(true)).statusCode).toBe(409);
    expect((await app.inject(`/orders/${orderId}`)).body).not.toContain('Ist das Geld zurück?');

    mail('return', '2026-11-11T10:00:00Z');
    expect((await app.inject('/?tab=warnings')).body).toContain('Ist das Geld zurück?');
    let res = (await post(true)).json();
    expect(res.order).toMatchObject({ status: 'refunded', warnings: [] });
    expect(res.html).toContain('Ist das Geld zurück?'); // can be undone
    res = (await post(false)).json();
    expect(res.order).toMatchObject({ status: 'return_started', warnings: ['refund_missing'] });

    await post(true);
    mail('return', '2026-11-12T10:00:00Z');
    expect((await app.inject('/?tab=warnings')).body).toContain('Beispiel Shop');
    mail('refund', '2026-12-01T10:00:00Z');
    expect((await app.inject(`/orders/${orderId}`)).body).toContain('Geld zurückerstattet');
    expect((await post('maybe')).statusCode).toBe(400);
  });

  it('a disputed order can be settled; a new demand opens it again, a refund does not', async () => {
    const { app, db, orderId } = setup();
    const mail = (category: 'invoice' | 'refund') =>
      mergeExtraction(db, { emailId: insertEmail(db, {}), occurredAt: '2026-12-15T10:00:00Z', extraction: extraction({ category }), fallbackMerchantName: 'x', fallbackMerchantDomain: null, now });
    const post = async (route: string, value: unknown) => (await app.inject({ method: 'POST', url: `/orders/${orderId}/${route}`, payload: { value } })).json();
    expect((await post('resolved', true)).ok).toBe(false);
    expect((await post('confirm', 'disputed')).html).toContain('Ist das geklärt?');
    const res = await post('resolved', true);
    expect(res.order.warnings).toEqual([]);
    expect(res.html).toContain('done-pill');
    expect((await post('resolved', false)).order.warnings).toEqual(['disputed']);

    await post('resolved', true);
    mail('refund');
    expect((await app.inject('/?tab=warnings')).body).not.toContain('Beispiel Shop');
    mail('invoice');
    expect((await app.inject('/?tab=warnings')).body).toContain('Beispiel Shop');

    await post('resolved', true);
    await post('confirm', null);
    expect((await post('confirm', 'disputed')).order.warnings).toEqual(['disputed']);
  });

  it('form POST works without JS and redirects back', async () => {
    const { app, orderId } = setup();
    const res = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/arrived`,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'value=true&back=%2F%3Ftab%3Dall',
    });
    expect(res.statusCode).toBe(303);
    expect(res.headers.location).toBe(`/?tab=all#order-${orderId}`);
    const json = await app.inject({ method: 'POST', url: `/orders/${orderId}/arrived`, payload: { value: false } });
    expect(json.json().order.user_arrived).toBe(false);
  });

  it('detail page shows the mail reference with webmail link', async () => {
    const { app, orderId } = setup();
    const res = await app.inject(`/orders/${orderId}`);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('https://mail.example.org/?search=%3Ca%20b%40shop%3E');
    expect(res.body).toContain('Artikel 5');
    expect((await app.inject('/orders/999')).statusCode).toBe(404);
  });

  it('healthz reflects the last run', async () => {
    expect((await setup().app.inject('/healthz')).statusCode).toBe(200);
    expect((await setup({ lastOk: false, lastError: 'boom' }).app.inject('/healthz')).statusCode).toBe(503);
  });

  it('says on the overview when the last run failed', async () => {
    expect((await setup({ lastOk: true }).app.inject('/')).body).not.toContain('nicht abgerufen');
    expect((await setup({ lastOk: false, lastError: 'boom' }).app.inject('/')).body).toContain('nicht abgerufen');
  });

  it('failed mails can be queued again from the status page', async () => {
    const { app, db } = setup();
    expect((await app.inject('/status')).body).not.toContain('/status/retry');
    db.prepare(`UPDATE emails SET status = 'failed', attempts = 3`).run();
    expect((await app.inject('/status')).body).toContain('/status/retry');
    expect((await app.inject({ method: 'POST', url: '/status/retry' })).statusCode).toBe(303);
    expect(db.prepare('SELECT status, attempts FROM emails').get()).toEqual({ status: 'pending', attempts: 0 });
  });

  it('status page and text size cookie', async () => {
    const { app } = setup();
    expect((await app.inject('/status')).body).toContain('Systemstatus');
    const res = await app.inject({ method: 'POST', url: '/prefs/textsize', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: 'textsize=1' }, payload: 'dir=up' });
    expect(res.headers['set-cookie']).toContain('textsize=2');
    expect((await app.inject({ url: '/', headers: { cookie: 'textsize=3' } })).body).toContain('class="ts-3"');
  });
});
