import { getState, setState, type Db } from './db/index.js';
import type { Logger } from './logger.js';

export interface RunInfo {
  running: boolean;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  /** null = never ran; false = last run crashed or could not see / process all mails. */
  lastOk: boolean | null;
  lastError: string | null;
  lastStats: unknown;
  nextRunAt: string | null;
}

/**
 * Runs a task every `intervalMinutes`, starting immediately. Runs never overlap:
 * a tick is skipped while the previous run is still busy.
 */
export class Scheduler {
  private timer: NodeJS.Timeout | null = null;
  private current: Promise<void> | null = null;
  private readonly abort = new AbortController();
  readonly info: RunInfo;

  constructor(
    private readonly db: Db,
    private readonly intervalMinutes: number,
    private readonly task: (signal: AbortSignal) => Promise<unknown>,
    private readonly logger: Logger,
  ) {
    const saved = getState(db, 'last_run');
    this.info = {
      running: false,
      lastStartedAt: null,
      lastFinishedAt: null,
      lastOk: null,
      lastError: null,
      lastStats: null,
      nextRunAt: null,
      ...(saved ? (JSON.parse(saved) as Partial<RunInfo>) : {}),
    };
    this.info.running = false;
  }

  start(): void {
    const ms = this.intervalMinutes * 60_000;
    this.timer = setInterval(() => this.tick(), ms);
    this.tick();
  }

  tick(): void {
    this.info.nextRunAt = new Date(Date.now() + this.intervalMinutes * 60_000).toISOString();
    if (this.current) {
      this.logger.info('previous run still busy, skipping this tick');
      return;
    }
    if (this.abort.signal.aborted) return;
    this.current = this.runOnce().finally(() => {
      this.current = null;
    });
  }

  private async runOnce(): Promise<void> {
    this.info.running = true;
    this.info.lastStartedAt = new Date().toISOString();
    this.logger.info('pipeline run started');
    try {
      const stats = await this.task(this.abort.signal);
      const problems = (stats as { problems?: string[] } | null | undefined)?.problems ?? [];
      this.info.lastOk = problems.length === 0;
      this.info.lastError = problems.length ? problems.join('\n') : null;
      this.info.lastStats = stats;
      this.logger.info({ stats }, 'pipeline run finished');
    } catch (err) {
      this.info.lastOk = false;
      this.info.lastError = (err as Error).message ?? String(err);
      this.logger.error({ err }, 'pipeline run crashed');
    } finally {
      this.info.running = false;
      this.info.lastFinishedAt = new Date().toISOString();
      try {
        const { running: _r, nextRunAt: _n, ...persist } = this.info;
        setState(this.db, 'last_run', JSON.stringify(persist));
      } catch {
        /* DB may already be closing */
      }
    }
  }

  /** Stops scheduling and waits for the current run to finish its current mail. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.abort.abort();
    this.info.nextRunAt = null;
    await this.current;
  }
}
