import type { Db } from '../db/index.js';
import type { LlmProvider } from '../llm/types.js';
import { CLASSIFY_BODY_CHARS } from '../llm/client.js';
import type { Category } from '../llm/schemas.js';
import type { ParsedEmail } from '../mail/parse.js';
import { mergeExtraction, type MergeResult } from './merge.js';
import { domainKey, orderNumberKey } from './normalize.js';

export interface EmailRow {
  id: number;
  message_id: string;
  folder: string;
  uid: number;
  received_at: string;
  attempts: number;
}

export type ProcessOutcome =
  | { status: 'irrelevant'; category: Category }
  | { status: 'extracted'; category: Category; merge: MergeResult };

/**
 * Runs stage 1 (unless `skipClassify`) and stage 2 for one parsed mail and merges the result.
 * Throws on LLM errors; the caller handles attempts/failed state.
 */
export async function processEmail(
  db: Db,
  llm: LlmProvider,
  row: EmailRow,
  mail: ParsedEmail,
  opts: { skipClassify: boolean; now: Date },
): Promise<ProcessOutcome> {
  const headers = {
    fromName: mail.fromName,
    fromAddress: mail.fromAddress,
    replyTo: mail.replyTo,
    subject: mail.subject,
    date: mail.date.toISOString(),
    attachmentNames: mail.attachmentNames,
  };

  if (!opts.skipClassify) {
    const c = await llm.classify({ ...headers, bodyStart: mail.text.slice(0, CLASSIFY_BODY_CHARS) });
    if (c.category === 'irrelevant') {
      markProcessed(db, row.id, 'irrelevant', 'irrelevant', opts.now);
      return { status: 'irrelevant', category: 'irrelevant' };
    }
  }

  const x = await llm.extract({ ...headers, body: mail.text, pdfs: mail.pdfs });

  // Stage 2 sees the whole mail and has the final say, also about "suspicious"; stage 1 only routes.
  // It may still decide a classified mail is irrelevant (e.g. advertising). Manual-folder mails are always kept.
  if (x.category === 'irrelevant' && !opts.skipClassify && !x.is_suspicious) {
    markProcessed(db, row.id, 'irrelevant', 'irrelevant', opts.now);
    return { status: 'irrelevant', category: 'irrelevant' };
  }
  // A suspicious mail without any order anchor (order number, amount, tracking number) is not shown as an
  // order card: in practice these are dubious advertising mails, and an empty card only adds noise.
  const suspicious = x.category === 'suspicious' || x.is_suspicious;
  if (
    suspicious &&
    !opts.skipClassify &&
    !orderNumberKey(x.order_number) &&
    x.total_cents === null &&
    !x.tracking_number
  ) {
    markProcessed(db, row.id, 'irrelevant', 'suspicious', opts.now);
    return { status: 'irrelevant', category: 'suspicious' };
  }
  // A manual-folder mail that stage 2 calls irrelevant is stored as an invoice so it shows up for review.
  const extraction = x.category === 'irrelevant' ? { ...x, category: 'invoice' as const } : x;

  const merge = db.transaction(() => {
    const m = mergeExtraction(db, {
      emailId: row.id,
      occurredAt: row.received_at,
      extraction,
      fallbackMerchantName: mail.fromName ?? mail.fromAddress ?? '?',
      fallbackMerchantDomain: domainKey(mail.fromAddress),
      now: opts.now,
    });
    markProcessed(db, row.id, 'extracted', extraction.category, opts.now);
    return m;
  })();
  return { status: 'extracted', category: extraction.category, merge };
}

function markProcessed(db: Db, id: number, status: string, category: string, now: Date): void {
  db.prepare('UPDATE emails SET status = ?, category = ?, last_error = NULL, processed_at = ? WHERE id = ?').run(
    status,
    category,
    now.toISOString(),
    id,
  );
}

export const MAX_EMAIL_ATTEMPTS = 3;

/** Notes an error that is probably not the mail's fault: no attempt is counted, the mail moves to the end of the queue. */
export function markDeferred(db: Db, id: number, error: string, now: Date): void {
  db.prepare('UPDATE emails SET last_error = ?, processed_at = ? WHERE id = ?').run(error.slice(0, 1000), now.toISOString(), id);
}

/** Queues all failed mails again. Returns how many. */
export function requeueFailed(db: Db): number {
  return db.prepare(`UPDATE emails SET status = 'pending', attempts = 0, processed_at = NULL WHERE status = 'failed'`).run().changes;
}

/** Records a failed attempt; after 3 failed runs the mail is marked `failed`. */
export function markAttemptFailed(db: Db, id: number, error: string, now: Date): 'pending' | 'failed' {
  const row = db.prepare('SELECT attempts FROM emails WHERE id = ?').get(id) as { attempts: number };
  const attempts = row.attempts + 1;
  const status = attempts >= MAX_EMAIL_ATTEMPTS ? 'failed' : 'pending';
  db.prepare('UPDATE emails SET attempts = ?, status = ?, last_error = ?, processed_at = ? WHERE id = ?').run(
    attempts,
    status,
    error.slice(0, 1000),
    now.toISOString(),
    id,
  );
  return status;
}
