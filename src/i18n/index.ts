import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Language = 'de' | 'en';
type Dict = { [k: string]: string | Dict };

const DIR = dirname(fileURLToPath(import.meta.url));
const cache = new Map<Language, Dict>();

function load(lang: Language): Dict {
  let d = cache.get(lang);
  if (!d) {
    d = JSON.parse(readFileSync(join(DIR, `${lang}.json`), 'utf8')) as Dict;
    cache.set(lang, d);
  }
  return d;
}

export type Translate = (key: string, vars?: Record<string, string | number>) => string;

export interface I18n {
  lang: Language;
  locale: string;
  t: Translate;
  /** "Mo, 23.12.2026" — accepts YYYY-MM-DD or an ISO timestamp. */
  date(value: string | null | undefined): string;
  /** "Mo, 23.12." */
  shortDate(value: string | null | undefined): string;
  /** "23.12.2026, 14:05" */
  dateTime(value: string | Date | null | undefined): string;
  /** "49,99 €" */
  money(cents: number | null | undefined, currency?: string | null): string;
  monthLabel(yyyyMm: string): string;
}

export function createI18n(lang: Language, timeZone: string): I18n {
  const dict = load(lang);
  const t: Translate = (key, vars) => {
    let v: string | Dict | undefined = dict;
    for (const part of key.split('.')) v = typeof v === 'object' ? v[part] : undefined;
    let s = typeof v === 'string' ? v : key;
    if (vars) for (const [k, val] of Object.entries(vars)) s = s.replaceAll(`{${k}}`, String(val));
    return s;
  };
  const locale = t('locale');

  /** Date-only values are formatted in UTC so they never shift by a day. */
  const toDate = (value: string): { d: Date; tz: string } =>
    /^\d{4}-\d{2}-\d{2}$/.test(value)
      ? { d: new Date(`${value}T12:00:00Z`), tz: 'UTC' }
      : { d: new Date(value), tz: timeZone };

  const parts = (value: string, withYear: boolean) => {
    const { d, tz } = toDate(value);
    const p = Object.fromEntries(
      new Intl.DateTimeFormat(locale, { timeZone: tz, weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric' })
        .formatToParts(d)
        .map((x) => [x.type, x.value]),
    );
    const wd = (p.weekday ?? '').replace(/\.$/, '');
    if (lang === 'de') return `${wd}, ${p.day}.${p.month}.${withYear ? p.year : ''}`;
    return `${wd}, ${p.day}/${p.month}${withYear ? `/${p.year}` : ''}`;
  };

  return {
    lang,
    locale,
    t,
    date: (v) => (v ? parts(v, true) : ''),
    shortDate: (v) => (v ? parts(v, false) : ''),
    dateTime: (v) => {
      if (!v) return '';
      const d = typeof v === 'string' ? new Date(v) : v;
      return new Intl.DateTimeFormat(locale, { timeZone, dateStyle: 'medium', timeStyle: 'short' }).format(d);
    },
    money: (cents, currency) => {
      if (cents === null || cents === undefined) return '';
      try {
        return new Intl.NumberFormat(locale, { style: 'currency', currency: currency || 'EUR' }).format(cents / 100);
      } catch {
        return `${(cents / 100).toFixed(2)} ${currency ?? ''}`.trim();
      }
    },
    monthLabel: (ym) =>
      new Intl.DateTimeFormat(locale, { timeZone: 'UTC', month: 'long', year: 'numeric' }).format(new Date(`${ym}-15T12:00:00Z`)),
  };
}
