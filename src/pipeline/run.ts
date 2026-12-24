import type { ImapFlow } from 'imapflow';
import { queueAlert, sendPendingAlerts, type MailTransport } from '../alerts/index.js';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import type { I18n } from '../i18n/index.js';
import { fetchSource, syncFolder } from '../imap/client.js';
import { CallBudget, type LlmClient } from '../llm/client.js';
import { LlmBudgetExceeded, LlmRateLimited, LlmUnavailable } from '../llm/types.js';
import type { Logger } from '../logger.js';
import { parseEmail } from '../mail/parse.js';
import { listOrders } from './orders.js';
import { markAttemptFailed, markDeferred, processEmail, type EmailRow } from './process.js';

/** Suspicious mails older than this (e.g. found during a backfill) are shown, but not e-mailed about. */
export const SUSPICIOUS_ALERT_MAX_AGE_DAYS = 14;

/** After this many mails in a row without an answer from the LLM provider, the run gives up. */
export const MAX_CONSECUTIVE_UNAVAILABLE = 3;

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
  /** What kept this run from seeing or processing all mails; empty = everything is fine. */
  problems: string[];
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

function errorText(err: unknown): string {
  return (err as Error)?.message ?? String(err);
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
      problems: [],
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
          stats.problems.push(`could not read mail folder "${folder}": ${errorText(err)}`);
        }
      }

      const pending = db
        .prepare(`SELECT id, message_id, folder, uid, received_at, attempts FROM emails WHERE status = 'pending'
                   ORDER BY processed_at IS NOT NULL, received_at`)
        .all() as EmailRow[];

      // Mails the LLM provider gave no answer for. They can only be to blame themselves if another mail
      // passed both stages (= both models work) in this run; otherwise no failed attempt is counted.
      const unanswered: { id: number; error: string; fatal: boolean }[] = [];
      let consecutive = 0;
      let bothModelsWork = false;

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
          consecutive = 0;
          if (res.status === 'irrelevant') stats.irrelevant++;
          else {
            stats.extracted++;
            bothModelsWork = true;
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
            // Slow progress is normal on a free tier; no progress at all is a problem (e.g. quota used up).
            if (stats.processed === 0) stats.problems.push(err.message);
            break;
          }
          if (err instanceof LlmUnavailable) {
            markDeferred(db, row.id, err.message, this.now());
            unanswered.push({ id: row.id, error: err.message, fatal: err.fatal });
            consecutive++;
            logger.error({ err, emailId: row.id }, 'LLM provider not available, mail stays queued');
            if (err.fatal || consecutive >= MAX_CONSECUTIVE_UNAVAILABLE) {
              stats.leftover = pending.length - i - 1;
              break;
            }
            continue;
          }
          // Connection lost: every further mail would fail as well, so leave them for the next run.
          if (client.usable === false) throw err;
          const state = markAttemptFailed(db, row.id, errorText(err), this.now());
          if (state === 'failed') stats.failed++;
          logger.error({ err, emailId: row.id, state }, 'processing mail failed');
        }
      }

      for (const u of unanswered) {
        if (!bothModelsWork || u.fatal) stats.leftover++;
        else if (markAttemptFailed(db, u.id, u.error, this.now()) === 'failed') stats.failed++;
      }
      if (unanswered.length && (!bothModelsWork || consecutive > 0)) stats.problems.push(unanswered.at(-1)!.error);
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
