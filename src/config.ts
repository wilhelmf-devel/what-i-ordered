import { readFileSync } from 'node:fs';
import { z } from 'zod';

/** Variables that may also be given as `<NAME>_FILE` (path to a file holding the value). */
export const SECRET_VARS = ['IMAP_PASSWORD', 'LLM_API_KEY', 'SMTP_PASSWORD'] as const;

export const LLM_PROVIDERS = ['gemini', 'openai', 'anthropic', 'ollama'] as const;
export type LlmProviderName = (typeof LLM_PROVIDERS)[number];

/** Default models per provider: the cheap tiers by default. All overridable via env. */
export const DEFAULT_MODELS: Record<LlmProviderName, { classify: string; extract: string }> = {
  gemini: { classify: 'gemini-flash-lite-latest', extract: 'gemini-flash-latest' },
  openai: { classify: 'gpt-5-nano', extract: 'gpt-5-mini' },
  anthropic: { classify: 'claude-haiku-5-5', extract: 'claude-haiku-5-5' },
  ollama: { classify: 'qwen2.5:7b', extract: 'qwen2.5:7b' },
};

export const DEFAULT_BASE_URLS: Record<LlmProviderName, string> = {
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  ollama: 'http://localhost:11434/v1',
};

const emptyToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);

const bool = (def: boolean) =>
  z.preprocess(
    emptyToUndefined,
    z
      .enum(['true', 'false', '1', '0', 'yes', 'no'])
      .default(def ? 'true' : 'false')
      .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  );

const int = (def: number, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  z.preprocess(emptyToUndefined, z.coerce.number().int().min(min).max(max).default(def));

const str = () => z.preprocess(emptyToUndefined, z.string().trim().optional());
const reqStr = () => z.preprocess(emptyToUndefined, z.string().trim().min(1));

const list = (def: string) =>
  z.preprocess(
    emptyToUndefined,
    z
      .string()
      .default(def)
      .transform((s) =>
        s
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean),
      ),
  );

const security = (def: 'tls' | 'starttls' | 'none') =>
  z.preprocess(emptyToUndefined, z.enum(['tls', 'starttls', 'none']).default(def));

const EnvSchema = z
  .object({
    IMAP_HOST: reqStr(),
    IMAP_PORT: int(993, 1, 65535),
    IMAP_SECURITY: security('tls'),
    IMAP_USER: reqStr(),
    IMAP_PASSWORD: reqStr(),
    IMAP_FOLDERS: list('INBOX'),
    IMAP_MANUAL_FOLDER: str(),
    IMAP_TLS_REJECT_UNAUTHORIZED: bool(true),

    POLL_INTERVAL_MINUTES: int(30, 1),
    INITIAL_LOOKBACK_DAYS: int(0, 0, 3650),

    LLM_PROVIDER: z.preprocess(emptyToUndefined, z.enum(LLM_PROVIDERS).default('gemini')),
    LLM_API_KEY: str(),
    LLM_BASE_URL: z.preprocess(emptyToUndefined, z.url().optional()),
    LLM_MODEL_CLASSIFY: str(),
    LLM_MODEL_EXTRACT: str(),
    LLM_MAX_CALLS_PER_RUN: int(200, 1),
    LLM_REQUESTS_PER_MINUTE: int(0, 0, 100_000),

    SMTP_HOST: str(),
    SMTP_PORT: int(465, 1, 65535),
    SMTP_SECURITY: security('tls'),
    SMTP_USER: str(),
    SMTP_PASSWORD: str(),
    SMTP_FROM: str(),
    ALERT_RECIPIENTS: list(''),

    APP_LANGUAGE: z.preprocess(emptyToUndefined, z.enum(['de', 'en']).default('de')),
    APP_PORT: int(8080, 1, 65535),
    TZ: z.preprocess(emptyToUndefined, z.string().default('Europe/Berlin')),
    DATA_DIR: z.preprocess(emptyToUndefined, z.string().default('/data')),

    DELIVERY_OVERDUE_DAYS: int(14, 1),
    RETURN_REFUND_WARN_DAYS: int(21, 1),
    ARRIVAL_CHECK_GATING: bool(true),
    WEBMAIL_URL_TEMPLATE: str(),
    LOG_LEVEL: z.preprocess(
      emptyToUndefined,
      z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    ),
  })
  .superRefine((env, ctx) => {
    if (env.LLM_PROVIDER !== 'ollama' && !env.LLM_API_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['LLM_API_KEY'],
        message: `required for LLM_PROVIDER=${env.LLM_PROVIDER}`,
      });
    }
    if (env.SMTP_HOST) {
      if (!env.SMTP_FROM) {
        ctx.addIssue({ code: 'custom', path: ['SMTP_FROM'], message: 'required when SMTP_HOST is set' });
      }
      if (env.ALERT_RECIPIENTS.length === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['ALERT_RECIPIENTS'],
          message: 'required when SMTP_HOST is set',
        });
      }
    }
    try {
      new Intl.DateTimeFormat('en', { timeZone: env.TZ });
    } catch {
      ctx.addIssue({ code: 'custom', path: ['TZ'], message: `unknown time zone "${env.TZ}"` });
    }
  });

export interface Config {
  imap: {
    host: string;
    port: number;
    security: 'tls' | 'starttls' | 'none';
    user: string;
    password: string;
    folders: string[];
    manualFolder: string | null;
    tlsRejectUnauthorized: boolean;
  };
  pollIntervalMinutes: number;
  initialLookbackDays: number;
  llm: {
    provider: LlmProviderName;
    apiKey: string | null;
    baseUrl: string;
    modelClassify: string;
    modelExtract: string;
    maxCallsPerRun: number;
    /** 0 = no pacing. */
    requestsPerMinute: number;
  };
  smtp: {
    host: string;
    port: number;
    security: 'tls' | 'starttls' | 'none';
    user: string | null;
    password: string | null;
    from: string;
    recipients: string[];
  } | null;
  language: 'de' | 'en';
  port: number;
  timeZone: string;
  dataDir: string;
  deliveryOverdueDays: number;
  returnRefundWarnDays: number;
  arrivalCheckGating: boolean;
  webmailUrlTemplate: string | null;
  logLevel: string;
}

export class ConfigError extends Error {}

/**
 * Resolves `*_FILE` variants: if `<NAME>_FILE` is set, its (trimmed) file content wins over `<NAME>`.
 */
export function resolveSecretFiles(env: NodeJS.ProcessEnv): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { ...env };
  for (const name of SECRET_VARS) {
    const file = env[`${name}_FILE`];
    if (file && file.trim() !== '') {
      try {
        out[name] = readFileSync(file.trim(), 'utf8').trim();
      } catch (err) {
        throw new ConfigError(`${name}_FILE: cannot read "${file}": ${(err as Error).message}`);
      }
    }
  }
  return out;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const resolved = resolveSecretFiles(env);
  const parsed = EnvSchema.safeParse(resolved);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`);
    throw new ConfigError(`Invalid configuration:\n${lines.join('\n')}`);
  }
  const e = parsed.data;
  const manual = e.IMAP_MANUAL_FOLDER ?? null;
  return {
    imap: {
      host: e.IMAP_HOST,
      port: e.IMAP_PORT,
      security: e.IMAP_SECURITY,
      user: e.IMAP_USER,
      password: e.IMAP_PASSWORD,
      // The manual folder is scanned separately; never classify it twice.
      folders: e.IMAP_FOLDERS.filter((f) => f !== manual),
      manualFolder: manual,
      tlsRejectUnauthorized: e.IMAP_TLS_REJECT_UNAUTHORIZED,
    },
    pollIntervalMinutes: e.POLL_INTERVAL_MINUTES,
    initialLookbackDays: e.INITIAL_LOOKBACK_DAYS,
    llm: {
      provider: e.LLM_PROVIDER,
      apiKey: e.LLM_API_KEY ?? null,
      baseUrl: (e.LLM_BASE_URL ?? DEFAULT_BASE_URLS[e.LLM_PROVIDER]).replace(/\/+$/, ''),
      modelClassify: e.LLM_MODEL_CLASSIFY ?? DEFAULT_MODELS[e.LLM_PROVIDER].classify,
      modelExtract: e.LLM_MODEL_EXTRACT ?? DEFAULT_MODELS[e.LLM_PROVIDER].extract,
      maxCallsPerRun: e.LLM_MAX_CALLS_PER_RUN,
      requestsPerMinute: e.LLM_REQUESTS_PER_MINUTE,
    },
    smtp: e.SMTP_HOST
      ? {
          host: e.SMTP_HOST,
          port: e.SMTP_PORT,
          security: e.SMTP_SECURITY,
          user: e.SMTP_USER ?? null,
          password: e.SMTP_PASSWORD ?? null,
          from: e.SMTP_FROM!,
          recipients: e.ALERT_RECIPIENTS,
        }
      : null,
    language: e.APP_LANGUAGE,
    port: e.APP_PORT,
    timeZone: e.TZ,
    dataDir: e.DATA_DIR,
    deliveryOverdueDays: e.DELIVERY_OVERDUE_DAYS,
    returnRefundWarnDays: e.RETURN_REFUND_WARN_DAYS,
    arrivalCheckGating: e.ARRIVAL_CHECK_GATING,
    webmailUrlTemplate: e.WEBMAIL_URL_TEMPLATE ?? null,
    logLevel: e.LOG_LEVEL,
  };
}
