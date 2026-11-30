/** Name normalisation (queue-engine-spec §2.3). Locale-independent. */
export function normalizeName(s: string): string {
  return s.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

const EXT = /\.(png|jpe?g|webp|gif|bmp|heic|avif)$/u;

export function stripImageExt(normalized: string): string {
  return normalized.replace(EXT, '');
}

/** All keys under which an asset/reference name may match. */
export function lookupKeys(name: string): string[] {
  const n = normalizeName(name);
  const s = stripImageExt(n);
  return s === n ? [n] : [n, s];
}
