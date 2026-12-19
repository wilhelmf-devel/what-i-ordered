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
    expect(res.body).toContain('Passt – habe ich bestellt');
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

  it('status page and text size cookie', async () => {
    const { app } = setup();
    expect((await app.inject('/status')).body).toContain('Systemstatus');
    const res = await app.inject({ method: 'POST', url: '/prefs/textsize', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: 'textsize=1' }, payload: 'dir=up' });
    expect(res.headers['set-cookie']).toContain('textsize=2');
    expect((await app.inject({ url: '/', headers: { cookie: 'textsize=3' } })).body).toContain('class="ts-3"');
  });
});
