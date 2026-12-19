import type { I18n } from '../i18n/index.js';

/** Anything that looks like a URL or a link target: scheme URLs, www.*, bare domains with a path. */
const URL_PATTERNS: RegExp[] = [
  /\b[a-z][a-z0-9+.-]{1,20}:\/\/\S+/gi, // http://, https://, hxxp://, ftp://, ...
  /\b(?:mailto|javascript|data|tel|file):\S+/gi,
  /\bwww\d{0,3}\.\S+/gi,
  /\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?\/\S*/gi, // example.com/path
  /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?(?:\/\S*)?/g, // IP addresses
];

/** Removes URL-looking strings. Used on every text that came from the mail or the LLM. */
export function stripUrls(text: string, replacement = '[link removed]'): string {
  let out = text;
  for (const re of URL_PATTERNS) out = out.replace(re, replacement);
  return out;
}

/**
 * "Defangs" a domain or address so that mail clients do not turn it into a link:
 * "billing@paypa1-secure.com" -> "billing@paypa1-secure[.]com".
 */
export function defang(text: string): string {
  return text.replace(/\./g, '[.]');
}

/** Single line, no control characters, URLs stripped, length-limited. */
function clean(text: string | null | undefined, i18n: I18n, max = 300): string {
  if (!text) return i18n.t('alert.unknown');
  const oneLine = text.replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '');
  const s = stripUrls(oneLine, i18n.t('alert.linkRemoved')).trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export interface SuspiciousAlertData {
  fromName: string | null;
  fromAddress: string | null;
  subject: string | null;
  receivedAt: string;
  folder: string;
  merchant: string | null;
  totalCents: number | null;
  currency: string | null;
  reasons: string[];
  summary: string | null;
  webmailUrl: string | null;
}

export interface AlertMail {
  subject: string;
  text: string;
}

function senderLine(name: string | null, address: string | null, i18n: I18n): string {
  const addr = address ? defang(address) : i18n.t('alert.unknown');
  return name ? `${clean(name, i18n, 100)} <${addr}>` : addr;
}

function footer(lines: string[], folder: string, webmailUrl: string | null, i18n: I18n): void {
  lines.push('');
  lines.push(i18n.t('alert.whereMail', { folder }));
  // The webmail link is built from the app's own configuration (WEBMAIL_URL_TEMPLATE), never from the mail.
  if (webmailUrl) lines.push(`${i18n.t('alert.webmail')}: ${webmailUrl}`);
  lines.push('');
  lines.push('-- ');
  lines.push(i18n.t('alert.footer'));
}

export function suspiciousAlert(d: SuspiciousAlertData, i18n: I18n): AlertMail {
  const sender = senderLine(d.fromName, d.fromAddress, i18n);
  const lines = [
    i18n.t('alert.suspiciousIntro'),
    '',
    `${i18n.t('alert.sender')}: ${sender}`,
    `${i18n.t('alert.subject')}: ${clean(d.subject, i18n)}`,
    `${i18n.t('alert.date')}: ${i18n.dateTime(d.receivedAt)}`,
    `${i18n.t('alert.merchant')}: ${clean(d.merchant, i18n, 100)}`,
    `${i18n.t('alert.amount')}: ${d.totalCents !== null ? i18n.money(d.totalCents, d.currency) : i18n.t('alert.unknown')}`,
  ];
  if (d.reasons.length) {
    lines.push('', `${i18n.t('alert.reasons')}:`);
    for (const r of d.reasons) lines.push(`  - ${clean(r, i18n)}`);
  }
  if (d.summary) lines.push('', `${i18n.t('alert.summary')}: ${clean(d.summary, i18n, 500)}`);
  footer(lines, d.folder, d.webmailUrl, i18n);
  const subjectSender = d.fromName ? clean(d.fromName, i18n, 60) : d.fromAddress ? defang(d.fromAddress) : '?';
  return { subject: i18n.t('alert.suspiciousSubject', { sender: subjectSender }), text: lines.join('\n') };
}

export interface RefundAlertData {
  merchant: string;
  orderNumber: string | null;
  totalCents: number | null;
  currency: string | null;
  returnSince: string | null;
  days: number;
  folder: string;
  subject: string | null;
  webmailUrl: string | null;
}

export function refundMissingAlert(d: RefundAlertData, i18n: I18n): AlertMail {
  const merchant = clean(d.merchant, i18n, 100);
  const lines = [
    i18n.t('alert.refundIntro', { days: d.days }),
    '',
    `${i18n.t('alert.merchant')}: ${merchant}`,
    `${i18n.t('alert.orderNumber')}: ${clean(d.orderNumber, i18n, 60)}`,
    `${i18n.t('alert.amount')}: ${d.totalCents !== null ? i18n.money(d.totalCents, d.currency) : i18n.t('alert.unknown')}`,
    `${i18n.t('alert.returnSince')}: ${d.returnSince ? i18n.date(d.returnSince) : i18n.t('alert.unknown')}`,
    `${i18n.t('alert.subject')}: ${clean(d.subject, i18n)}`,
  ];
  footer(lines, d.folder, d.webmailUrl, i18n);
  return { subject: i18n.t('alert.refundSubject', { merchant }), text: lines.join('\n') };
}
