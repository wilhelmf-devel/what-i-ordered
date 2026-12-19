import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';

const base = { IMAP_HOST: 'imap.example.org', IMAP_USER: 'u', IMAP_PASSWORD: 'p', LLM_API_KEY: 'k' };

describe('config', () => {
  it('applies defaults', () => {
    const c = loadConfig(base);
    expect(c.imap.port).toBe(993);
    expect(c.imap.security).toBe('tls');
    expect(c.imap.folders).toEqual(['INBOX']);
    expect(c.pollIntervalMinutes).toBe(30);
    expect(c.initialLookbackDays).toBe(0);
    expect(c.llm.provider).toBe('gemini');
    expect(c.llm.modelClassify).toBeTruthy();
    expect(c.smtp).toBeNull();
    expect(c.language).toBe('de');
    expect(c.arrivalCheckGating).toBe(true);
    expect(c.dataDir).toBe('/data');
    expect(c.llm.requestsPerMinute).toBe(0);
  });

  it('reads LLM_REQUESTS_PER_MINUTE and rejects negative values', () => {
    expect(loadConfig({ ...base, LLM_REQUESTS_PER_MINUTE: '10' }).llm.requestsPerMinute).toBe(10);
    expect(() => loadConfig({ ...base, LLM_REQUESTS_PER_MINUTE: '-1' })).toThrow(ConfigError);
  });

  it('_FILE wins over the plain variable and is trimmed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wio-'));
    const f = join(dir, 'pw');
    writeFileSync(f, '  from-file\n');
    const c = loadConfig({ ...base, IMAP_PASSWORD: 'plain', IMAP_PASSWORD_FILE: f });
    expect(c.imap.password).toBe('from-file');
  });

  it('_FILE alone satisfies a required secret', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wio-'));
    const f = join(dir, 'key');
    writeFileSync(f, 'secret-key');
    const { LLM_API_KEY: _k, ...rest } = base;
    expect(loadConfig({ ...rest, LLM_API_KEY_FILE: f }).llm.apiKey).toBe('secret-key');
  });

  it('reports an unreadable _FILE', () => {
    expect(() => loadConfig({ ...base, IMAP_PASSWORD_FILE: '/nonexistent/file' })).toThrow(/IMAP_PASSWORD_FILE/);
  });

  it('reports missing required variables', () => {
    try {
      loadConfig({});
      expect.fail('should throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const msg = (err as Error).message;
      expect(msg).toMatch(/IMAP_HOST/);
      expect(msg).toMatch(/IMAP_USER/);
      expect(msg).toMatch(/IMAP_PASSWORD/);
    }
    expect(() => loadConfig({ IMAP_HOST: 'h', IMAP_USER: 'u', IMAP_PASSWORD: 'p' })).toThrow(/LLM_API_KEY/);
  });

  it('does not need an API key for ollama', () => {
    const { LLM_API_KEY: _k, ...rest } = base;
    const c = loadConfig({ ...rest, LLM_PROVIDER: 'ollama', LLM_BASE_URL: 'http://ollama:11434/v1/' });
    expect(c.llm.apiKey).toBeNull();
    expect(c.llm.baseUrl).toBe('http://ollama:11434/v1');
  });

  it('rejects invalid values', () => {
    expect(() => loadConfig({ ...base, IMAP_PORT: 'abc' })).toThrow(/IMAP_PORT/);
    expect(() => loadConfig({ ...base, LLM_PROVIDER: 'foo' })).toThrow(/LLM_PROVIDER/);
    expect(() => loadConfig({ ...base, APP_LANGUAGE: 'fr' })).toThrow(/APP_LANGUAGE/);
    expect(() => loadConfig({ ...base, IMAP_SECURITY: 'ssl' })).toThrow(/IMAP_SECURITY/);
    expect(() => loadConfig({ ...base, TZ: 'Mars/Olympus' })).toThrow(/TZ/);
  });

  it('requires SMTP_FROM and ALERT_RECIPIENTS when SMTP_HOST is set', () => {
    expect(() => loadConfig({ ...base, SMTP_HOST: 'smtp.example.org' })).toThrow(/SMTP_FROM[\s\S]*ALERT_RECIPIENTS/);
    const c = loadConfig({
      ...base,
      SMTP_HOST: 'smtp.example.org',
      SMTP_FROM: 'wio@example.org',
      ALERT_RECIPIENTS: 'a@example.org, b@example.org',
    });
    expect(c.smtp?.recipients).toEqual(['a@example.org', 'b@example.org']);
    expect(c.smtp?.port).toBe(465);
  });

  it('treats empty strings as unset and parses lists/booleans', () => {
    const c = loadConfig({
      ...base,
      SMTP_HOST: '',
      IMAP_FOLDERS: 'INBOX, Shopping ,Rechnungen',
      IMAP_MANUAL_FOLDER: 'Rechnungen',
      ARRIVAL_CHECK_GATING: 'false',
    });
    expect(c.smtp).toBeNull();
    // manual folder is scanned separately, without classification
    expect(c.imap.folders).toEqual(['INBOX', 'Shopping']);
    expect(c.imap.manualFolder).toBe('Rechnungen');
    expect(c.arrivalCheckGating).toBe(false);
  });
});

describe('.env.example', () => {
  const file = readFileSync(join(import.meta.dirname, '..', '.env.example'), 'utf8');
  const env = Object.fromEntries(
    file
      .split('\n')
      .filter((l) => /^[A-Z_]+=/.test(l))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  );

  it('documents every variable from the README table', () => {
    const readme = readFileSync(join(import.meta.dirname, '..', 'README.md'), 'utf8');
    const vars = [...readme.matchAll(/^\| `([A-Z_]+)`/gm)].map((m) => m[1]!);
    expect(vars.length).toBeGreaterThan(30);
    for (const v of vars) expect(env, v).toHaveProperty(v);
  });

  it('is a valid configuration once the required values are filled in', () => {
    expect(() => loadConfig({ ...env, IMAP_PASSWORD: 'x', LLM_API_KEY: 'y' })).not.toThrow();
  });
});
