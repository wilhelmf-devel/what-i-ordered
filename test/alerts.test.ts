import { describe, expect, it, vi } from 'vitest';
import { queueAlert, sendPendingAlerts, type MailTransport } from '../src/alerts/index.js';
import { refundMissingAlert, stripUrls, suspiciousAlert } from '../src/alerts/templates.js';
import { createI18n } from '../src/i18n/index.js';
import { mergeExtraction } from '../src/pipeline/merge.js';
import { extraction, insertEmail, memDb, silentLogger } from './helpers.js';

const URL_RE = /(https?|hxxps?|ftp):\/\/|www\.|\b[a-z0-9-]+\.(com|de|example|org|net|ru|xyz)\b(?!\])/i;
const i18n = createI18n('de', 'Europe/Berlin');

describe('alert content', () => {
  it('stripUrls removes all kinds of links', () => {
    const s = stripUrls(
      'Zahlen Sie hier: https://evil.example/pay?x=1 oder www.evil.example oder evil.example/login, hxxp://a.b/c, 192.168.1.1/x, mailto:a@b.c',
    );
    expect(s).not.toMatch(/https?:|www\.|evil\.example|hxxp|192\.168|mailto/);
  });

  it('suspicious alert contains no URLs, even if the LLM put some in', () => {
    const mail = suspiciousAlert(
      {
        fromName: 'Amaz0n Service https://amaz0n-rechnung.example',
        fromAddress: 'billing@amaz0n-rechnung.example',
        subject: 'Mahnung – jetzt zahlen unter www.amaz0n-rechnung.example',
        receivedAt: '2026-12-18T08:41:00Z',
        folder: 'INBOX',
        merchant: 'Amaz0n',
        totalCents: 38900,
        currency: 'EUR',
        reasons: ['Link zu http://amaz0n-rechnung.example/login', 'ZIP-Anhang'],
        summary: 'Angebliche Mahnung, bitte auf amaz0n-rechnung.example/login zahlen.',
        webmailUrl: null,
      },
      i18n,
    );
    expect(mail.text).not.toMatch(URL_RE);
    expect(mail.subject).not.toMatch(URL_RE);
    expect(mail.text).toContain('billing@amaz0n-rechnung[.]example');
    expect(mail.text).toMatch(/389,00\s€/);
    expect(mail.text).toContain('ZIP-Anhang');
    expect(mail.text).not.toMatch(/<[a-z]+[\s>]/i); // no HTML
  });

  it('refund alert contains no URLs', () => {
    const mail = refundMissingAlert(
      {
        merchant: 'Schuh Express',
        orderNumber: 'SE-55120',
        totalCents: 8995,
        currency: 'EUR',
        returnSince: '2026-11-16T10:00:00Z',
        days: 21,
        folder: 'INBOX',
        subject: 'Retoure angemeldet https://schuh-express.example/retoure',
        webmailUrl: null,
      },
      i18n,
    );
    expect(mail.text).not.toMatch(URL_RE);
    expect(mail.subject).toContain('Schuh Express');
  });
});

describe('alert sending', () => {
  it('sends each queued alert exactly once and retries failures up to 5 times', async () => {
    const db = memDb();
    const emailId = insertEmail(db, { message_id: '<fake@x>' });
    mergeExtraction(db, {
      emailId,
      occurredAt: '2026-12-18T08:41:00Z',
      extraction: extraction({ category: 'suspicious', is_suspicious: true, suspicious_reasons: ['x'] }),
      fallbackMerchantName: 'x',
      fallbackMerchantDomain: null,
      now: new Date(),
    });
    expect(queueAlert(db, 'suspicious', '<fake@x>')).toBe(true);
    expect(queueAlert(db, 'suspicious', '<fake@x>')).toBe(false);

    const failing: MailTransport = { sendMail: vi.fn().mockRejectedValue(new Error('smtp down')) };
    const ctx = {
      db,
      i18n,
      from: 'wio@example.org',
      recipients: ['a@example.org', 'b@example.org'],
      webmailTemplate: null,
      returnRefundWarnDays: 21,
      logger: silentLogger,
      now: () => new Date(),
    };
    await sendPendingAlerts({ ...ctx, transport: failing });
    expect(db.prepare('SELECT status, attempts FROM alerts').get()).toEqual({ status: 'failed', attempts: 1 });

    const ok: MailTransport = { sendMail: vi.fn().mockResolvedValue({}) };
    await sendPendingAlerts({ ...ctx, transport: ok });
    await sendPendingAlerts({ ...ctx, transport: ok });
    expect(ok.sendMail).toHaveBeenCalledTimes(1);
    const msg = (ok.sendMail as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(msg.to).toEqual(['a@example.org', 'b@example.org']);
    expect(Object.keys(msg).sort()).toEqual(['from', 'subject', 'text', 'to']);

    // a permanently failing alert stops after 5 attempts
    queueAlert(db, 'suspicious', '<fake@x>-other');
    for (let i = 0; i < 7; i++) await sendPendingAlerts({ ...ctx, transport: failing });
    expect(db.prepare(`SELECT attempts FROM alerts WHERE ref = '<fake@x>-other'`).get()).toEqual({ attempts: 5 });
  });
});
