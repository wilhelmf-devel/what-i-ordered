import formbody from '@fastify/formbody';
import fastifyStatic from '@fastify/static';
import { Eta } from 'eta';
import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import type { I18n } from '../i18n/index.js';
import type { Logger } from '../logger.js';
import {
  getOrder,
  getOrderEvents,
  listOrders,
  setArrived,
  setConfirmed,
  setRefunded,
  setResolved,
  type OrderView,
  type ViewSettings,
} from '../pipeline/orders.js';
import { requeueFailed } from '../pipeline/process.js';
import type { RunInfo } from '../scheduler.js';
import { severity } from '../pipeline/status.js';
import { webmailUrl } from '../util/webmail.js';
import { ICON_SPRITE, icon } from './icons.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const TABS = ['check', 'all', 'warnings'] as const;
type Tab = (typeof TABS)[number];
const TEXT_SIZES = [0, 1, 2, 3, 4] as const;
const DEFAULT_TEXT_SIZE = 1;

export interface WebDeps {
  db: Db;
  config: Config;
  i18n: I18n;
  logger: Logger;
  runInfo: () => RunInfo;
  now?: () => Date;
}

function textSize(req: FastifyRequest): number {
  const m = /(?:^|;\s*)textsize=(\d)/.exec(req.headers.cookie ?? '');
  const n = m ? Number(m[1]) : DEFAULT_TEXT_SIZE;
  return (TEXT_SIZES as readonly number[]).includes(n) ? n : DEFAULT_TEXT_SIZE;
}

function wantsJson(req: FastifyRequest): boolean {
  return (
    (req.headers['content-type'] ?? '').includes('application/json') ||
    (req.headers.accept ?? '').includes('application/json')
  );
}

/** Only redirect back to our own pages. */
function safeBack(req: FastifyRequest, fallback: string): string {
  const ref = req.headers.referer;
  if (!ref) return fallback;
  try {
    const u = new URL(ref);
    if (u.host !== req.headers.host) return fallback;
    return u.pathname + u.search;
  } catch {
    return fallback;
  }
}

export function inCheckTab(o: OrderView): boolean {
  return o.user_confirmed === null || o.warnings.length > 0;
}

/** Sections of the "to check" tab, most urgent first. Empty sections are left out. */
export type CheckSection = 'danger' | 'attention' | 'confirm';

export function checkSections(orders: OrderView[]): { key: CheckSection; orders: OrderView[] }[] {
  const list = orders.filter(inCheckTab);
  const sections: { key: CheckSection; orders: OrderView[] }[] = [
    { key: 'danger', orders: list.filter((o) => severity(o.warnings) === 'danger') },
    { key: 'attention', orders: list.filter((o) => severity(o.warnings) === 'attention') },
    { key: 'confirm', orders: list.filter((o) => severity(o.warnings) === null) },
  ];
  return sections.filter((s) => s.orders.length > 0);
}

/**
 * "warnings" holds only what needs action (red: suspicious, disputed, refund missing); amber hints
 * like "overdue" or "no order confirmation" are common after a backfill and would drown them out.
 * They are listed in the "to check" tab instead.
 */
export function selectTab(orders: OrderView[], tab: Tab): OrderView[] {
  if (tab === 'all') return orders;
  if (tab === 'warnings') return orders.filter((o) => severity(o.warnings) === 'danger');
  return checkSections(orders).flatMap((s) => s.orders);
}

export function buildServer(deps: WebDeps): FastifyInstance {
  const { db, config, i18n, logger } = deps;
  const now = deps.now ?? (() => new Date());
  const eta = new Eta({ views: join(HERE, 'views'), cache: true, autoEscape: true });

  const app = Fastify({ // Request logs are info level; only warnings and errors are logged.
    loggerInstance: logger.child({ mod: 'web' }, { level: logger.levelVal > 40 ? logger.level : 'warn' }) as FastifyBaseLogger, trustProxy: false });
  app.register(formbody);
  app.register(fastifyStatic, { root: join(HERE, 'static'), prefix: '/static/', maxAge: '1h' });

  const settings = (): ViewSettings => ({
    now: now(),
    timeZone: config.timeZone,
    deliveryOverdueDays: config.deliveryOverdueDays,
    returnRefundWarnDays: config.returnRefundWarnDays,
    arrivalCheckGating: config.arrivalCheckGating,
  });

  const base = (req: FastifyRequest) => ({
    i18n,
    t: i18n.t,
    lang: i18n.lang,
    textSize: textSize(req),
    textSizes: TEXT_SIZES.length,
    back: req.url,
    icon,
    iconSprite: ICON_SPRITE,
    severity,
  });

  const render = (reply: FastifyReply, view: string, data: Record<string, unknown>, code = 200) =>
    reply.code(code).type('text/html; charset=utf-8').header('cache-control', 'no-store').send(eta.render(view, data));

  // Security headers: no external resources, no framing.
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header(
      'content-security-policy',
      "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
    );
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'same-origin');
    return payload;
  });

  app.get('/', async (req, reply) => {
    const q = req.query as { tab?: string };
    const tab: Tab = (TABS as readonly string[]).includes(q.tab ?? '') ? (q.tab as Tab) : 'check';
    const all = listOrders(db, settings());
    const counts = Object.fromEntries(TABS.map((t) => [t, selectTab(all, t).length])) as Record<Tab, number>;
    const orders = selectTab(all, tab);
    const sections = tab === 'check' ? checkSections(all) : [];
    const groups: { label: string; orders: OrderView[] }[] = [];
    if (tab === 'all') {
      for (const o of orders) {
        const ym = o.sort_date.slice(0, 7);
        const label = i18n.monthLabel(ym);
        const last = groups.at(-1);
        if (last?.label === label) last.orders.push(o);
        else groups.push({ label, orders: [o] });
      }
    }
    return render(reply, 'index', { ...base(req), tab, tabs: TABS, counts, orders, groups, sections, outage: deps.runInfo().lastOk === false });
  });

  app.get('/orders/:id', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const order = Number.isInteger(id) ? getOrder(db, id, settings()) : null;
    if (!order) return render(reply, 'notfound', base(req), 404);
    const events = getOrderEvents(db, id).map((e) => ({
      ...e,
      webmail: webmailUrl(config.webmailUrlTemplate, e.email.message_id),
    }));
    return render(reply, 'order', { ...base(req), order, events });
  });

  async function respond(req: FastifyRequest, reply: FastifyReply, id: number, ok: boolean) {
    if (!ok) {
      return wantsJson(req) ? reply.code(404).send({ ok: false, error: 'not found' }) : render(reply, 'notfound', base(req), 404);
    }
    if (wantsJson(req)) {
      const order = getOrder(db, id, settings())!;
      const detail = (req.body as { view?: string } | undefined)?.view === 'detail';
      const html = eta.render('card', { ...base(req), back: safeBack(req, '/'), order, detail });
      return reply.send({
        ok: true,
        order: { id, user_confirmed: order.user_confirmed, user_arrived: !!order.user_arrived, status: order.status, warnings: order.warnings },
        html,
      });
    }
    const back = (req.body as { back?: string } | undefined)?.back;
    const target = back && back.startsWith('/') && !back.startsWith('//') ? back : safeBack(req, '/');
    return reply.redirect(`${target.split('#')[0]}#order-${id}`, 303);
  }

  app.post('/orders/:id/confirm', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const raw = (req.body as { value?: unknown } | undefined)?.value;
    let value: 'ok' | 'disputed' | null;
    if (raw === 'ok' || raw === 'disputed') value = raw;
    else if (raw === null || raw === '' || raw === undefined || raw === 'null') value = null;
    else return reply.code(400).send({ ok: false, error: 'value must be "ok", "disputed" or null' });
    return respond(req, reply, id, Number.isInteger(id) && setConfirmed(db, id, value, now()));
  });

  const parseBool = (req: FastifyRequest): boolean | null => {
    const raw = (req.body as { value?: unknown } | undefined)?.value;
    if (raw === true || raw === 'true') return true;
    if (raw === false || raw === 'false') return false;
    return null;
  };
  const badBool = (reply: FastifyReply) => reply.code(400).send({ ok: false, error: 'value must be true or false' });

  app.post('/orders/:id/arrived', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const value = parseBool(req);
    if (value === null) return badBool(reply);
    if (value && Number.isInteger(id)) {
      const o = getOrder(db, id, settings());
      if (o && !o.gate.enabled) return reply.code(409).send({ ok: false, error: 'arrival not plausible yet' });
    }
    return respond(req, reply, id, Number.isInteger(id) && setArrived(db, id, value, now()));
  });

  app.post('/orders/:id/refunded', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const value = parseBool(req);
    if (value === null) return badBool(reply);
    if (value && Number.isInteger(id)) {
      const o = getOrder(db, id, settings());
      if (o && o.status !== 'return_started') return reply.code(409).send({ ok: false, error: 'no open return' });
    }
    return respond(req, reply, id, Number.isInteger(id) && setRefunded(db, id, value, now()));
  });

  app.post('/orders/:id/resolved', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const value = parseBool(req);
    if (value === null) return badBool(reply);
    if (value && Number.isInteger(id)) {
      const o = getOrder(db, id, settings());
      if (o && o.user_confirmed !== 'disputed') return reply.code(409).send({ ok: false, error: 'order is not disputed' });
    }
    return respond(req, reply, id, Number.isInteger(id) && setResolved(db, id, value, now()));
  });

  app.post('/prefs/textsize', async (req, reply) => {
    const dir = (req.body as { dir?: string } | undefined)?.dir;
    const cur = textSize(req);
    const next = Math.min(TEXT_SIZES.length - 1, Math.max(0, cur + (dir === 'up' ? 1 : dir === 'down' ? -1 : 0)));
    reply.header('set-cookie', `textsize=${next}; Path=/; Max-Age=31536000; SameSite=Lax`);
    return reply.redirect(safeBack(req, '/'), 303);
  });

  app.get('/status', async (req, reply) => {
    const counts = Object.fromEntries(
      (db.prepare('SELECT status, COUNT(*) AS n FROM emails GROUP BY status').all() as { status: string; n: number }[]).map(
        (r) => [r.status, r.n],
      ),
    ) as Record<string, number>;
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    const orders = (db.prepare('SELECT COUNT(*) AS n FROM orders').get() as { n: number }).n;
    const alerts = Object.fromEntries(
      (db.prepare('SELECT status, COUNT(*) AS n FROM alerts GROUP BY status').all() as { status: string; n: number }[]).map(
        (r) => [r.status, r.n],
      ),
    ) as Record<string, number>;
    const failedMails = db
      .prepare(`SELECT from_address, subject, received_at, last_error FROM emails WHERE status = 'failed' ORDER BY received_at DESC LIMIT 20`)
      .all();
    return render(reply, 'status', {
      ...base(req),
      run: deps.runInfo(),
      counts,
      total,
      orders,
      alerts,
      failedMails,
      cfg: {
        provider: config.llm.provider,
        modelClassify: config.llm.modelClassify,
        modelExtract: config.llm.modelExtract,
        smtp: config.smtp ? config.smtp.recipients.join(', ') : null,
        folders: config.imap.folders.join(', '),
        manualFolder: config.imap.manualFolder,
        interval: config.pollIntervalMinutes,
      },
    });
  });

  app.post('/status/retry', async (_req, reply) => {
    requeueFailed(db);
    return reply.redirect('/status', 303);
  });

  app.get('/healthz', async (_req, reply) => {
    try {
      db.prepare('SELECT 1').get();
    } catch (err) {
      return reply.code(503).send({ ok: false, error: 'database not reachable' });
    }
    const run = deps.runInfo();
    if (run.lastOk === false) return reply.code(503).send({ ok: false, error: 'last run failed', detail: run.lastError });
    return reply.send({ ok: true, lastRun: run.lastFinishedAt, running: run.running });
  });

  app.setNotFoundHandler((req, reply) => render(reply, 'notfound', base(req), 404));
  return app;
}
