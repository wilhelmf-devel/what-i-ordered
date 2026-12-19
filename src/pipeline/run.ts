import type { ImapFlow } from 'imapflow';
import { queueAlert, sendPendingAlerts, type MailTransport } from '../alerts/index.js';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import type { I18n } from '../i18n/index.js';
import { fetchSource, syncFolder } from '../imap/client.js';
import { CallBudget, type LlmClient } from '../llm/client.js';
import { LlmBudgetExceeded, LlmRateLimited } from '../llm/types.js';
import type { Logger } from '../logger.js';
import { parseEmail } from '../mail/parse.js';
import { listOrders } from './orders.js';
import { markAttemptFailed, processEmail, type EmailRow } from './process.js';

/** Suspicious mails older than this (e.g. found during a backfill) are shown, but not e-mailed about. */
export const SUSPICIOUS_ALERT_MAX_AGE_DAYS = 14;

export interface RunStats {
  newMails: number;
  processed: number;
  extracted: number;
  irrelevant: number;
  failed: number;
  leftover: number;
  llmCalls: number;
  alertsSent: number;
  alertsFailed: number;
}

export interface PipelineDeps {
  db: Db;
  config: Config;
  llm: LlmClient;
  logger: Logger;
  i18n: I18n;
  imapFactory: () => ImapFlow;
  transport: MailTransport | null;
  now?: () => Date;
}

export class Pipeline {
  private readonly now: () => Date;

  constructor(private readonly d: PipelineDeps) {
    this.now = d.now ?? (() => new Date());
  }

  /** One full run: sync folders, process pending mails, queue and send alerts. */
  async run(signal?: AbortSignal): Promise<RunStats> {
    const { db, config, logger } = this.d;
    const stats: RunStats = {
      newMails: 0,
      processed: 0,
      extracted: 0,
      irrelevant: 0,
      failed: 0,
      leftover: 0,
      llmCalls: 0,
      alertsSent: 0,
      alertsFailed: 0,
    };
    const budget = new CallBudget(config.llm.maxCallsPerRun);
    this.d.llm.budget = budget;

    const client = this.d.imapFactory();
    await client.connect();
    try {
      const initial = (db.prepare('SELECT COUNT(*) AS n FROM emails').get() as { n: number }).n === 0;
      const folders = [...config.imap.folders, ...(config.imap.manualFolder ? [config.imap.manualFolder] : [])];
      for (const folder of folders) {
        if (signal?.aborted) break;
        try {
          const r = await syncFolder(
            client,
            db,
            folder,
            { initial, lookbackDays: config.initialLookbackDays, manualFolder: config.imap.manualFolder, now: this.now() },
            logger,
          );
          stats.newMails += r.new + r.requeued;
          if (r.new || r.requeued) logger.info({ folder, ...r }, 'new mails recorded');
        } catch (err) {
          logger.error({ err, folder }, 'could not read folder');
        }
      }

      const pending = db
        .prepare(`SELECT id, message_id, folder, uid, received_at, attempts FROM emails WHERE status = 'pending' ORDER BY received_at`)
        .all() as EmailRow[];

      for (let i = 0; i < pending.length; i++) {
        const row = pending[i]!;
        if (signal?.aborted) break;
        if (budget.remaining === 0) {
          stats.leftover = pending.length - i;
          logger.warn({ leftover: stats.leftover }, 'LLM call limit reached, remaining mails stay queued');
          break;
        }
        try {
          const source = await fetchSource(client, row.folder, row.uid);
          if (!source) throw new Error(`message UID ${row.uid} no longer in folder ${row.folder}`);
          const mail = await parseEmail(source);
          const res = await processEmail(db, this.d.llm, row, mail, {
            skipClassify: row.folder === config.imap.manualFolder,
            now: this.now(),
          });
          stats.processed++;
          if (res.status === 'irrelevant') stats.irrelevant++;
          else {
            stats.extracted++;
            logger.info({ orderId: res.merge.orderId, category: res.category, created: res.merge.created }, 'mail merged');
            const ageDays = (this.now().getTime() - Date.parse(row.received_at)) / 86_400_000;
            if (res.merge.suspicious && config.smtp && ageDays <= SUSPICIOUS_ALERT_MAX_AGE_DAYS) {
              queueAlert(db, 'suspicious', row.message_id);
            }
          }
        } catch (err) {
          if (err instanceof LlmBudgetExceeded) {
            stats.leftover = pending.length - i;
            logger.warn({ leftover: stats.leftover }, 'LLM call limit reached, remaining mails stay queued');
            break;
          }
          if (err instanceof LlmRateLimited) {
            // Not the mail's fault: no failed attempt is counted, the rest waits for the next run.
            stats.leftover = pending.length - i;
            logger.warn({ leftover: stats.leftover, err: err.message }, 'LLM rate limit reached, remaining mails stay queued');
            break;
          }
          const state = markAttemptFailed(db, row.id, (err as Error).message ?? String(err), this.now());
          if (state === 'failed') stats.failed++;
          logger.error({ err, emailId: row.id, state }, 'processing mail failed');
        }
      }
    } finally {
      await client.logout().catch(() => client.close());
    }
    stats.llmCalls = budget.used;

    if (config.smtp && this.d.transport) {
      for (const o of listOrders(db, this.viewSettings())) {
        if (o.warnings.includes('refund_missing')) queueAlert(db, 'refund_missing', String(o.id));
      }
      const r = await sendPendingAlerts({
        db,
        i18n: this.d.i18n,
        transport: this.d.transport,
        from: config.smtp.from,
        recipients: config.smtp.recipients,
        webmailTemplate: config.webmailUrlTemplate,
        returnRefundWarnDays: config.returnRefundWarnDays,
        logger,
        now: this.now,
      });
      stats.alertsSent = r.sent;
      stats.alertsFailed = r.failed;
    }
    return stats;
  }

  viewSettings() {
    const c = this.d.config;
    return {
      now: this.now(),
      timeZone: c.timeZone,
      deliveryOverdueDays: c.deliveryOverdueDays,
      returnRefundWarnDays: c.returnRefundWarnDays,
      arrivalCheckGating: c.arrivalCheckGating,
    };
  }
}
