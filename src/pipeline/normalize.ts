const MULTI_PART_SLD = new Set(['co', 'com', 'org', 'net', 'ac', 'gov', 'or', 'ne']);

/** "https://www.Shop.example.co.uk/x" -> "example.co.uk". Returns null if it is not a domain. */
export function domainKey(domain: string | null | undefined): string | null {
  if (!domain) return null;
  let d = domain.trim().toLowerCase();
  d = d.replace(/^[a-z]+:\/\//, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '');
  if (d.includes('@')) d = d.slice(d.lastIndexOf('@') + 1);
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)) return null;
  const labels = d.split('.').filter(Boolean);
  if (labels.length <= 2) return labels.join('.');
  const tld = labels.at(-1)!;
  const sld = labels.at(-2)!;
  const keep = tld.length === 2 && MULTI_PART_SLD.has(sld) ? 3 : 2;
  return labels.slice(-keep).join('.');
}

const LEGAL_SUFFIXES =
  /\b(gmbh|mbh|ag|kg|ohg|ug|haftungsbeschrankt|e\.?\s?k|se|co|inc|llc|ltd|limited|plc|bv|nv|sarl|sas|srl|spa|s\.?a|corp|corporation|company|online ?shop|shop|store|de|com)\b/g;

/** Normalized merchant name: lower-case, no diacritics, no legal suffixes, alphanumerics only. */
export function nameKey(name: string | null | undefined): string {
  if (!name) return '';
  let n = name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  n = n.replace(/ß/g, 'ss');
  // "amazon.de" -> "amazon"
  const asDomain = domainKey(n);
  if (asDomain && !n.includes(' ')) n = asDomain.split('.')[0]!;
  const stripped = n.replace(LEGAL_SUFFIXES, ' ').replace(/[^a-z0-9]+/g, '');
  return stripped || n.replace(/[^a-z0-9]+/g, '');
}

export function merchantKeys(name: string | null, domain: string | null): { merchantKey: string; nameKey: string } {
  const nk = nameKey(name) || nameKey(domain) || 'unknown';
  const dk = domainKey(domain);
  return { merchantKey: dk ?? `name:${nk}`, nameKey: nk };
}

/** Trimmed, whitespace and leading '#' removed, upper-cased. */
export function orderNumberKey(nr: string | null | undefined): string | null {
  if (!nr) return null;
  const k = nr.trim().replace(/^#+/, '').replace(/\s+/g, '').toUpperCase();
  return k || null;
}
