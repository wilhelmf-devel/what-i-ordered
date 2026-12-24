import { join } from 'node:path';
import { createTransport } from './alerts/index.js';
import { ConfigError, loadConfig, type Config } from './config.js';
import { openDb } from './db/index.js';
import { createI18n } from './i18n/index.js';
import { createImapClient } from './imap/client.js';
import { createLlmClient } from './llm/index.js';
import { createLogger } from './logger.js';
import { refreshAllStatuses } from './pipeline/merge.js';
import { Pipeline } from './pipeline/run.js';
import { Scheduler } from './scheduler.js';
import { buildServer } from './web/server.js';

async function main(): Promise<void> {
  let config: Config;
  try {
    config = loadConfig();
  } catch (err) {
    const msg = err instanceof ConfigError ? err.message : `Invalid configuration: ${(err as Error).message}`;
    createLogger('error').fatal(msg);
    process.stderr.write(`${msg}\n`);
    process.exit(2);
  }

  const logger = createLogger(config.logLevel);
  const { db, created } = openDb(join(config.dataDir, 'what-i-ordered.db'));
  refreshAllStatuses(db, new Date());
  logger.info({ dataDir: config.dataDir, created }, 'database ready');

  const i18n = createI18n(config.language, config.timeZone);
  const llm = createLlmClient(config, logger);
  const transport = config.smtp ? createTransport(config.smtp) : null;
  if (!config.smtp) logger.info('SMTP_HOST not set: alert e-mails are disabled');

  const pipeline = new Pipeline({
    db,
    config,
    llm,
    logger,
    i18n,
    transport,
    imapFactory: () => createImapClient(config.imap, logger),
  });
  const scheduler = new Scheduler(db, config.pollIntervalMinutes, (signal) => pipeline.run(signal), logger);

  const app = buildServer({ db, config, i18n, logger, runInfo: () => scheduler.info });
  await app.listen({ host: '0.0.0.0', port: config.port });
  logger.info(
    { port: config.port, provider: config.llm.provider, interval: config.pollIntervalMinutes },
    'what-i-ordered started',
  );
  scheduler.start();

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'shutting down: finishing current mail');
    const force = setTimeout(() => {
      logger.warn('shutdown timed out, exiting');
      process.exit(1);
    }, 25_000);
    force.unref();
    try {
      await scheduler.stop();
      await app.close();
    } finally {
      db.close();
      logger.info('bye');
      process.exit(0);
    }
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  process.stderr.write(`fatal: ${(err as Error).stack ?? String(err)}\n`);
  process.exit(1);
});
