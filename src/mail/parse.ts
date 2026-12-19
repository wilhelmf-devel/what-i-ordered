import { createHash } from 'node:crypto';
import { convert } from 'html-to-text';
import { simpleParser, type AddressObject } from 'mailparser';

export interface PdfAttachment {
  filename: string;
  content: Buffer;
}

export interface ParsedEmail {
  messageId: string;
  fromName: string | null;
  fromAddress: string | null;
  replyTo: string | null;
  subject: string;
  date: Date;
  text: string;
  attachmentNames: string[];
  pdfs: PdfAttachment[];
}

export const MAX_PDFS = 3;
export const MAX_PDF_BYTES = 5 * 1024 * 1024;

/** Stable fallback ID for mails without a Message-ID header. */
export function syntheticMessageId(from: string, date: string, subject: string): string {
  const hash = createHash('sha256').update(`${from}\n${date}\n${subject}`).digest('hex');
  return `<sha256-${hash}@what-i-ordered.local>`;
}

export function normalizeMessageId(id: string | null | undefined): string | null {
  if (!id) return null;
  const t = id.trim();
  if (!t) return null;
  return t.startsWith('<') ? t : `<${t}>`;
}

export function htmlToText(html: string): string {
  return convert(html, {
    wordwrap: false,
    selectors: [
      // Links and images carry no information we need and must never leak into prompts/alerts as URLs.
      { selector: 'a', options: { ignoreHref: true } },
      { selector: 'img', format: 'skip' },
      { selector: 'style', format: 'skip' },
      { selector: 'script', format: 'skip' },
    ],
  });
}

function firstAddress(a: AddressObject | AddressObject[] | undefined): { name: string | null; address: string | null } {
  const obj = Array.isArray(a) ? a[0] : a;
  const v = obj?.value?.[0];
  return { name: v?.name?.trim() || null, address: v?.address?.trim().toLowerCase() || null };
}

function collapse(text: string): string {
  return text
    .replace(/\r/g, '')
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();
}

export async function parseEmail(source: Buffer | string): Promise<ParsedEmail> {
  const m = await simpleParser(source, { skipTextLinks: true, skipImageLinks: true });
  const from = firstAddress(m.from);
  const replyTo = firstAddress(m.replyTo);
  const date = m.date ?? new Date();
  const subject = m.subject?.trim() ?? '';

  // Prefer the HTML part converted to text (usually more complete); fall back to text/plain.
  let text = '';
  if (typeof m.html === 'string' && m.html.trim()) text = htmlToText(m.html);
  if (text.trim().length < 50 && m.text) text = m.text;
  text = collapse(text);

  const attachments = m.attachments ?? [];
  const pdfs: PdfAttachment[] = [];
  for (const a of attachments) {
    const isPdf = a.contentType === 'application/pdf' || /\.pdf$/i.test(a.filename ?? '');
    if (isPdf && pdfs.length < MAX_PDFS && a.content.length <= MAX_PDF_BYTES) {
      pdfs.push({ filename: a.filename ?? 'attachment.pdf', content: a.content });
    }
  }

  const messageId =
    normalizeMessageId(m.messageId) ??
    syntheticMessageId(from.address ?? '', date.toISOString(), subject);

  return {
    messageId,
    fromName: from.name,
    fromAddress: from.address,
    replyTo: replyTo.address,
    subject,
    date,
    text,
    attachmentNames: attachments
      .filter((a) => !a.related)
      .map((a) => a.filename ?? `(${a.contentType})`),
    pdfs,
  };
}
