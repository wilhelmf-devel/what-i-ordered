/** Builds the optional webmail link for a message from WEBMAIL_URL_TEMPLATE. */
export function webmailUrl(template: string | null, messageId: string): string | null {
  if (!template) return null;
  return template.replaceAll('{messageId}', encodeURIComponent(messageId));
}
