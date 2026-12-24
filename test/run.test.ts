import type { ImapFlow } from 'imapflow';
import { beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import type { Db } from '../src/db/index.js';
import { createI18n } from '../src/i18n/index.js';
import { MANUAL_FOLDER_FULL_SCAN_MAX, syncFolder } from '../src/imap/client.js';
import type { LlmClient } from '../src/llm/client.js';
import { LlmRateLimited, LlmUnavailable } from '../src/llm/types.js';
import { requeueFailed } from '../src/pipeline/process.js';
import { Pipeline } from '../src/pipeline/run.js';
import { Scheduler } from '../src/scheduler.js';
import { extraction, insertEmail, memDb, silentLogger } from './helpers.js';

const now = new Date('2026-12-19T10:00:00Z');
const config = loadConfig({ IMAP_HOST: 'h', IMAP_USER: 'u', IMAP_PASSWORD: 'p', LLM_API_KEY: 'k' });
let db: Db;

beforeEach(() => {
  db = memDb();
});

/** IMAP stand-in: a folder with `count` mails (UIDs 1..count); every fetched mail has its UID as subject. */
function imap(count = 0, over: Record<string, unknown> = {}): ImapFlow {
  return {
    usable: true,
    mailbox: { uidValidity: 1n, uidNext: count + 1, exists: count },
    connect: async () => {},
    logout: async () => {},
    close: () => {},
    getMailboxLock: async () => ({ release: () => {} }),
    search: async () => [],
    fetch: async function* () {
      for (let uid = 1; uid <= count; uid++) {
        yield { uid, envelope: { messageId: `<f${uid}@x>`, from: [{ address: 'a@b.example' }], subject: `${uid}`, date: now }, internalDate: now };
      }
    },
    fetchOne: async (uid: string) => ({ source: Buffer.from(`From: a@b.example\r\nSubject: ${uid}\r\nDate: Sat, 19 Dec 2026 09:00:00 +0000\r\n\r\nx`) }),
    ...over,
  } as unknown as ImapFlow;
}

/** `answer` returns an error to throw, or null for a normal shipping mail. */
function run(answer: (subject: string) => Error | null, client = imap()) {
  const llm = {
    classify: async (i: { subject: string }) => {
      if (i.subject === 'ad') return { category: 'irrelevant', confidence: 1, suspicious_reasons: [] };
      return { category: 'shipping', confidence: 1, suspicious_reasons: [] };
    },
    extract: async (i: { subject: string }) => {
      const err = answer(i.subject);
      if (err) throw err;
      return extraction({ category: 'shipping', order_number: `N-${i.subject}` });
    },
  } as unknown as LlmClient;
  return new Pipeline({
    db, config, llm, logger: silentLogger, i18n: createI18n('de', 'Europe/Berlin'), transport: null, imapFactory: () => client, now: () => now,
  }).run();
}

const mails = (n: number) => Array.from({ length: n }, () => insertEmail(db));
const row = (id: number) => db.prepare('SELECT status, attempts FROM emails WHERE id = ?').get(id);
const uid = (id: number) => String((db.prepare('SELECT uid FROM emails WHERE id = ?').get(id) as { uid: number }).uid);

describe('run: LLM outages', () => {
  it('a rejected API key never costs a mail an attempt and stops the run at once', async () => {
    const [a, b] = mails(2);
    for (let i = 0; i < 4; i++) {
      const s = await run(() => new LlmUnavailable('invalid key', true));
      expect(s).toMatchObject({ failed: 0, leftover: 2 });
      expect(s.problems).toEqual([expect.stringContaining('invalid key')]);
    }
    expect([row(a!), row(b!)]).toEqual([{ status: 'pending', attempts: 0 }, { status: 'pending', attempts: 0 }]);
    expect((await run(() => null)).problems).toEqual([]);
    expect(row(a!)).toEqual({ status: 'extracted', attempts: 0 });
  });

  it('an outage stops the run after a few mails; nothing is lost', async () => {
    const ids = mails(5);
    let calls = 0;
    const s = await run(() => (calls++, new LlmUnavailable('503', false)));
    expect(calls).toBe(3);
    expect(s.leftover).toBe(5);
    for (const id of ids) expect(row(id)).toEqual({ status: 'pending', attempts: 0 });
  });

  it('a mail that alone gets no answer moves back in the queue and fails after 3 runs', async () => {
    const [bad] = mails(1);
    const badUid = uid(bad!);
    for (let i = 1; i <= 3; i++) {
      mails(1);
      const seen: string[] = [];
      await run((subject) => (seen.push(subject), subject === badUid ? new LlmUnavailable('timeout', false) : null));
      if (i > 1) expect(seen.at(-1)).toBe(badUid);
      expect(row(bad!)).toEqual({ status: i === 3 ? 'failed' : 'pending', attempts: i });
    }
    expect(requeueFailed(db)).toBe(1);
    expect(row(bad!)).toEqual({ status: 'pending', attempts: 0 });
  });

  it('a rate limit is a problem only when the run got nowhere', async () => {
    mails(2);
    expect((await run(() => new LlmRateLimited('quota'))).problems).toHaveLength(1);
    let first = true;
    const s = await run(() => (first ? ((first = false), null) : new LlmRateLimited('quota')));
    expect(s.problems).toEqual([]);
  });
});

describe('run: mailbox', () => {
  it('a lost connection aborts the run without counting attempts', async () => {
    const [a] = mails(1);
    const client = imap(0, { fetchOne: async () => { throw new Error('connection closed'); } });
    Object.assign(client, { usable: false });
    await expect(run(() => null, client)).rejects.toThrow('connection closed');
    expect(row(a!)).toEqual({ status: 'pending', attempts: 0 });
  });

  it('an unreadable folder makes the run count as not OK', async () => {
    const client = imap(0, { getMailboxLock: async () => { throw new Error('no such folder'); } });
    const s = new Scheduler(db, 30, () => run(() => null, client), silentLogger);
    s.tick();
    await s.stop();
    expect(s.info.lastOk).toBe(false);
    expect(s.info.lastError).toContain('"INBOX"');
  });

  it('a new manual folder is read completely, unless it is a large archive', async () => {
    const opts = { initial: false, lookbackDays: 0, manualFolder: 'Rechnungen', now };
    insertEmail(db, { message_id: '<f1@x>' });
    db.prepare(`UPDATE emails SET status = 'irrelevant'`).run();
    expect(await syncFolder(imap(2), db, 'Rechnungen', opts, silentLogger)).toEqual({ new: 1, requeued: 1 });
    expect(await syncFolder(imap(2), db, 'Rechnungen', opts, silentLogger)).toEqual({ new: 0, requeued: 0 });
    db = memDb();
    expect(await syncFolder(imap(MANUAL_FOLDER_FULL_SCAN_MAX + 1), db, 'Rechnungen', opts, silentLogger)).toEqual({ new: 0, requeued: 0 });
    expect(await syncFolder(imap(2), db, 'Andere', opts, silentLogger)).toEqual({ new: 0, requeued: 0 });
  });
});
