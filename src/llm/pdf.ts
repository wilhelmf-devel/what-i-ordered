import { extractText, getDocumentProxy } from 'unpdf';

/** Plain-text fallback for providers that cannot read PDFs natively. */
export async function pdfToText(content: Buffer, maxChars = 15_000): Promise<string> {
  const doc = await getDocumentProxy(new Uint8Array(content));
  const { text } = await extractText(doc, { mergePages: true });
  return text.replace(/[ \t]+/g, ' ').trim().slice(0, maxChars);
}
