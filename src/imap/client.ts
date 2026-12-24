import { ImapFlow, type FetchMessageObject } from 'imapflow';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import type { Logger } from '../logger.js';
import { normalizeMessageId, syntheticMessageId } from '../mail/parse.js';

export function createImapClient(cfg: Config['imap'], logger: Logger): ImapFlow {
  return new ImapFlow({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.security === 'tls',
    doSTARTTLS: cfg.security === 'starttls' ? true : cfg.security === 'none' ? false : undefined,
    auth: { user: cfg.user, pass: cfg.password },
    tls: { rejectUnauthorized: cfg.tlsRejectUnauthorized },
    logger: false,
    disableAutoIdle: true,
    clientInfo: { name: 'what-i-ordered' },
  }).on('error', (err: Error) => logger.warn({ err }, 'IMAP connection error'));
}

interface ImapState {
  folder: string;
  uidvalidity: number;
  last_uid: number;
}

export interface SyncOptions {
  /** True when the DB was just created or no mail has been recorded yet. */
  initial: boolean;
  lookbackDays: number;
  manualFolder: string | null;
  now: Date;
}

/**
 * A manual folder seen for the first time is read completely if it holds at most this many mails:
 * they were moved there on purpose, perhaps right after creating the folder. A larger folder is an
 * existing archive, which would be costly to process unasked.
 */
export const MANUAL_FOLDER_FULL_SCAN_MAX = 50;

const ENVELOPE_QUERY = { uid: true, envelope: true, internalDate: true } as const;

function recordEmail(db: Db, folder: string, msg: FetchMessageObject, isManual: boolean): 'new' | 'requeued' | 'known' {
  const env = msg.envelope ?? {};
  const from = env.from?.[0];
  const internal = msg.internalDate ? new Date(msg.internalDate) : null;
  const header = env.date ? new Date(env.date) : null;
  const date = header && !Number.isNaN(header.getTime()) ? header : (internal ?? new Date());
  // Use the mail's own Date header (a mail moved into the manual folder keeps its real date),
  // unless it is missing or implausibly far in the future compared to the server's arrival time.
  const received = internal && date.getTime() > internal.getTime() + 86_400_000 ? internal : date;
  const messageId =
    normalizeMessageId(env.messageId) ??
    syntheticMessageId(from?.address?.toLowerCase() ?? '', date.toISOString(), env.subject?.trim() ?? '');

  const existing = db.prepare('SELECT id, status, folder FROM emails WHERE message_id = ?').get(messageId) as
    | { id: number; status: string; folder: string }
    | undefined;

  if (!existing) {
    db.prepare(
      `INSERT INTO emails (message_id, folder, uid, from_name, from_address, subject, received_at, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
    ).run(
      messageId,
      folder,
      msg.uid,
      from?.name?.trim() || null,
      from?.address?.toLowerCase() ?? null,
      env.subject ?? null,
      received.toISOString(),
    );
    return 'new';
  }

  // A mail moved into the manual folder is extracted even if stage 1 rejected it earlier.
  if (isManual && existing.folder !== folder && (existing.status === 'irrelevant' || existing.status === 'failed')) {
    db.prepare(
      `UPDATE emails SET folder = ?, uid = ?, status = 'pending', attempts = 0, last_error = NULL WHERE id = ?`,
    ).run(folder, msg.uid, existing.id);
    return 'requeued';
  }
  // Still waiting: follow the mail to its new location (e.g. after a move or UIDVALIDITY change).
  if (existing.status === 'pending' && (existing.folder !== folder || isManual)) {
    db.prepare('UPDATE emails SET folder = ?, uid = ? WHERE id = ?').run(folder, msg.uid, existing.id);
  } else if (existing.status === 'pending' && existing.folder === folder) {
    db.prepare('UPDATE emails SET uid = ? WHERE id = ?').run(msg.uid, existing.id);
  }
  return 'known';
}

/**
 * Lists new mails of one folder (read-only, envelopes only) and records them as `pending`.
 * Never changes flags, never moves or deletes.
 */
export async function syncFolder(
  client: ImapFlow,
  db: Db,
  folder: string,
  opts: SyncOptions,
  logger: Logger,
): Promise<{ new: number; requeued: number }> {
  const lock = await client.getMailboxLock(folder, { readOnly: true, description: 'what-i-ordered sync' });
  try {
    const mb = client.mailbox;
    if (!mb) throw new Error(`mailbox ${folder} not open`);
    const uidValidity = Number(mb.uidValidity);
    const uidNext = mb.uidNext;
    const state = db.prepare('SELECT * FROM imap_state WHERE folder = ?').get(folder) as ImapState | undefined;
    const isManual = folder === opts.manualFolder;

    let range: string | null = null;
    let lastUid = state?.last_uid ?? 0;
    if (!state || state.uidvalidity !== uidValidity) {
      if (state) logger.warn({ folder }, 'UIDVALIDITY changed, rescanning folder');
      // New folder after the initial run: start from now. UIDVALIDITY change: rescan the lookback window.
      const lookback = opts.initial || state ? opts.lookbackDays : 0;
      if (isManual && !state && mb.exists > 0 && mb.exists <= MANUAL_FOLDER_FULL_SCAN_MAX) {
        range = '1:*';
      } else if (lookback > 0 && mb.exists > 0) {
        const since = new Date(opts.now.getTime() - lookback * 86_400_000);
        const uids = (await client.search({ since }, { uid: true })) || [];
        range = uids.length ? uids.join(',') : null;
      }
      if (isManual && !state && mb.exists > MANUAL_FOLDER_FULL_SCAN_MAX) {
        logger.warn({ folder, mails: mb.exists, lookbackDays: lookback }, 'manual folder already holds many mails, older ones are skipped');
      }
      lastUid = 0;
    } else if (uidNext - 1 > state.last_uid) {
      range = `${state.last_uid + 1}:*`;
    }

    let added = 0;
    let requeued = 0;
    let maxUid = Math.max(lastUid, uidNext - 1);
    if (range) {
      for await (const msg of client.fetch(range, ENVELOPE_QUERY, { uid: true })) {
        if (state && state.uidvalidity === uidValidity && msg.uid <= state.last_uid) continue; // "*" quirk
        const r = recordEmail(db, folder, msg, isManual);
        if (r === 'new') added++;
        if (r === 'requeued') requeued++;
        maxUid = Math.max(maxUid, msg.uid);
      }
    }
    db.prepare(
      `INSERT INTO imap_state (folder, uidvalidity, last_uid) VALUES (?, ?, ?)
       ON CONFLICT(folder) DO UPDATE SET uidvalidity = excluded.uidvalidity, last_uid = excluded.last_uid`,
    ).run(folder, uidValidity, maxUid);
    return { new: added, requeued };
  } finally {
    lock.release();
  }
}

/** Downloads the full raw source of one message (BODY.PEEK[], does not set \Seen). */
export async function fetchSource(client: ImapFlow, folder: string, uid: number): Promise<Buffer | null> {
  const lock = await client.getMailboxLock(folder, { readOnly: true, description: 'what-i-ordered fetch' });
  try {
    const msg = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
    return msg && msg.source ? msg.source : null;
  } finally {
    lock.release();
  }
}
