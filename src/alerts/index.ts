import nodemailer from 'nodemailer';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import type { I18n } from '../i18n/index.js';
import type { Logger } from '../logger.js';
import { webmailUrl } from '../util/webmail.js';
import { refundMissingAlert, suspiciousAlert, type AlertMail } from './templates.js';

export const MAX_ALERT_ATTEMPTS = 5;

export interface MailTransport {
  sendMail(msg: { from: string; to: string[]; subject: string; text: string }): Promise<unknown>;
}

export function createTransport(smtp: NonNullable<Config['smtp']>): MailTransport {
  const t = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.security === 'tls',
    requireTLS: smtp.security === 'starttls',
    ignoreTLS: smtp.security === 'none',
    auth: smtp.user ? { user: smtp.user, pass: smtp.password ?? '' } : undefined,
  });
  return {
    // Plain text only: no html, no attachments.
    sendMail: (msg) => t.sendMail({ from: msg.from, to: msg.to, subject: msg.subject, text: msg.text }),
  };
}

export type AlertKind = 'suspicious' | 'refund_missing';

/** Queues an alert once per (kind, ref). Returns true if it was newly queued. */
export function queueAlert(db: Db, kind: AlertKind, ref: string): boolean {
  const res = db
    .prepare(`INSERT OR IGNORE INTO alerts (kind, ref, status, attempts) VALUES (?, ?, 'pending', 0)`)
    .run(kind, ref);
  return res.changes > 0;
}

interface AlertRow {
  id: number;
  kind: AlertKind;
  ref: string;
  attempts: number;
}

export interface AlertContext {
  db: Db;
  i18n: I18n;
  transport: MailTransport;
  from: string;
  recipients: string[];
  webmailTemplate: string | null;
  returnRefundWarnDays: number;
  logger: Logger;
  now: () => Date;
}

export function buildAlert(db: Db, row: Pick<AlertRow, 'kind' | 'ref'>, ctx: Pick<AlertContext, 'i18n' | 'webmailTemplate' | 'returnRefundWarnDays'>): AlertMail | null {
  if (row.kind === 'suspicious') {
    const r = db
      .prepare(
        `SELECT m.message_id, m.from_name, m.from_address, m.subject, m.received_at, m.folder,
                e.summary, e.suspicious_reasons, e.raw_extraction, o.merchant_name, o.total_cents, o.currency
           FROM emails m
           LEFT JOIN order_events e ON e.email_id = m.id
           LEFT JOIN orders o ON o.id = e.order_id
          WHERE m.message_id = ? ORDER BY e.id DESC LIMIT 1`,
      )
      .get(row.ref) as Record<string, string | number | null> | undefined;
    if (!r) return null;
    const raw = r.raw_extraction ? (JSON.parse(r.raw_extraction as string) as { total_cents?: number | null; currency?: string | null }) : {};
    return suspiciousAlert(
      {
        fromName: r.from_name as string | null,
        fromAddress: r.from_address as string | null,
        subject: r.subject as string | null,
        receivedAt: r.received_at as string,
        folder: r.folder as string,
        merchant: r.merchant_name as string | null,
        // Prefer the amount stated in this very mail.
        totalCents: (raw.total_cents ?? r.total_cents ?? null) as number | null,
        currency: (raw.currency ?? r.currency ?? null) as string | null,
        reasons: JSON.parse((r.suspicious_reasons as string | null) ?? '[]') as string[],
        summary: r.summary as string | null,
        webmailUrl: webmailUrl(ctx.webmailTemplate, r.message_id as string),
      },
      ctx.i18n,
    );
  }

  const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(row.ref)) as Record<string, string | number | null> | undefined;
  if (!o) return null;
  const ret = db
    .prepare(
      `SELECT e.occurred_at, m.folder, m.subject, m.message_id FROM order_events e JOIN emails m ON m.id = e.email_id
        WHERE e.order_id = ? AND e.category = 'return' ORDER BY e.occurred_at DESC LIMIT 1`,
    )
    .get(Number(row.ref)) as { occurred_at: string; folder: string; subject: string | null; message_id: string } | undefined;
  return refundMissingAlert(
    {
      merchant: o.merchant_name as string,
      orderNumber: o.order_number as string | null,
      totalCents: o.total_cents as number | null,
      currency: o.currency as string | null,
      returnSince: ret?.occurred_at ?? null,
      days: ctx.returnRefundWarnDays,
      folder: ret?.folder ?? 'INBOX',
      subject: ret?.subject ?? null,
      webmailUrl: ret ? webmailUrl(ctx.webmailTemplate, ret.message_id) : null,
    },
    ctx.i18n,
  );
}

/** Sends every queued/failed alert (max. 5 attempts each). */
export async function sendPendingAlerts(ctx: AlertContext): Promise<{ sent: number; failed: number }> {
  const rows = ctx.db
    .prepare(`SELECT id, kind, ref, attempts FROM alerts WHERE status != 'sent' AND attempts < ? ORDER BY id`)
    .all(MAX_ALERT_ATTEMPTS) as AlertRow[];
  let sent = 0;
  let failed = 0;
  for (const row of rows) {
    const mail = buildAlert(ctx.db, row, ctx);
    if (!mail) {
      ctx.db.prepare(`UPDATE alerts SET status = 'failed', attempts = ? WHERE id = ?`).run(MAX_ALERT_ATTEMPTS, row.id);
      continue;
    }
    try {
      await ctx.transport.sendMail({ from: ctx.from, to: ctx.recipients, subject: mail.subject, text: mail.text });
      ctx.db
        .prepare(`UPDATE alerts SET status = 'sent', attempts = attempts + 1, sent_at = ? WHERE id = ?`)
        .run(ctx.now().toISOString(), row.id);
      sent++;
      ctx.logger.info({ kind: row.kind, ref: row.ref }, 'alert sent');
    } catch (err) {
      ctx.db.prepare(`UPDATE alerts SET status = 'failed', attempts = attempts + 1 WHERE id = ?`).run(row.id);
      failed++;
      ctx.logger.error({ err, kind: row.kind, ref: row.ref, attempt: row.attempts + 1 }, 'sending alert failed');
    }
  }
  return { sent, failed };
}
