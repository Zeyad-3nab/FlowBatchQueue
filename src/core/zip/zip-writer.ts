/**
 * ZIP writer (queue-engine-spec §12). STORE only (method 0), version 20, UTF-8 names (general purpose flag bit 11),
 * DOS date/time from `mtime` (UTC), table-driven streaming CRC-32, no ZIP64: archives are split into parts instead.
 * Deterministic: identical input ⇒ identical bytes. Entries are appended as Blob pieces; only CRC chunk windows are read.
 */
import { sanitizePath, uniquifyPaths } from '../naming/naming';

export interface ZipInput {
  path: string;
  /** `null`/`undefined` ⇒ the bytes are missing (e.g. evicted): skipped and listed in `_manifest.txt`. */
  data?: Blob | Uint8Array | null;
  /** Epoch ms; becomes the DOS timestamp (UTC, 1980–2107, 2 s resolution). */
  mtime: number;
}

export interface ZipOptions {
  /** Default 1.5 GiB. Must stay below 4 GiB (no ZIP64). */
  maxPartBytes?: number;
  /** Default 10 000 (the end record allows 65 535). */
  maxEntriesPerPart?: number;
}

export interface ZipPartEntry { path: string; size: number; crc32: number }
export interface ZipPart { blob: Blob; bytes: number; entries: ZipPartEntry[] }
export interface ZipResult {
  parts: ZipPart[];
  /** Paths (after sanitising) whose bytes were missing. */
  skipped: string[];
  status: 'complete' | 'partial';
}

export class ZipError extends Error {
  constructor(readonly code: 'ENTRY_TOO_LARGE' | 'NOTHING_TO_EXPORT' | 'INVALID_OPTIONS', message: string) {
    super(message);
    this.name = 'ZipError';
  }
}

export const DEFAULT_MAX_PART_BYTES = 1.5 * 1024 * 1024 * 1024;
export const DEFAULT_MAX_ENTRIES = 10_000;
export const MANIFEST_NAME = '_manifest.txt';

// ───────────────────────────── CRC-32 ─────────────────────────────

/** Slice-by-8 tables: T[k*256 + n] is the CRC of byte n followed by k zero bytes. T[0..255] is the classic table. */
const T = (() => {
  const t = new Uint32Array(256 * 8);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  for (let n = 0; n < 256; n++) {
    let c = t[n] as number;
    for (let k = 1; k < 8; k++) { c = (t[c & 0xff] as number) ^ (c >>> 8); t[k * 256 + n] = c >>> 0; }
  }
  return t;
})();

/** Streaming update: start with 0 (crc state is the finalised value; this wrapper handles the xor-in/out). */
export function crc32Update(crc: number, bytes: Uint8Array): number {
  let c = (crc ^ 0xffffffff) >>> 0;
  const n = bytes.length;
  let i = 0;
  for (const end = n - (n & 7); i < end; i += 8) {
    const lo = (c ^ (bytes[i] as number) ^ ((bytes[i + 1] as number) << 8) ^ ((bytes[i + 2] as number) << 16) ^ ((bytes[i + 3] as number) << 24)) >>> 0;
    c = (T[1792 + (lo & 0xff)] as number) ^ (T[1536 + ((lo >>> 8) & 0xff)] as number)
      ^ (T[1280 + ((lo >>> 16) & 0xff)] as number) ^ (T[1024 + (lo >>> 24)] as number)
      ^ (T[768 + (bytes[i + 4] as number)] as number) ^ (T[512 + (bytes[i + 5] as number)] as number)
      ^ (T[256 + (bytes[i + 6] as number)] as number) ^ (T[bytes[i + 7] as number] as number);
  }
  for (; i < n; i++) c = (T[(c ^ (bytes[i] as number)) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function crcOf(data: Blob | Uint8Array): Promise<number> {
  if (data instanceof Uint8Array) return crc32Update(0, data);
  let crc = 0;
  const reader = data.stream().getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    crc = crc32Update(crc, value);
  }
  return crc;
}

// ───────────────────────────── structures ─────────────────────────────

/** DOS time/date (UTC). Clamped to the representable range 1980-01-01 … 2107-12-31. */
export function dosDateTime(mtimeMs: number): { time: number; date: number } {
  const d = new Date(Math.max(Date.UTC(1980, 0, 1), Math.min(Date.UTC(2107, 11, 31, 23, 59, 58), mtimeMs)));
  return {
    time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1),
    date: ((d.getUTCFullYear() - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
  };
}

const enc = new TextEncoder();

interface Prepared { path: string; name: Uint8Array; data: Blob | Uint8Array; size: number; crc: number; time: number; date: number }

function localHeader(p: Prepared): Uint8Array {
  const b = new Uint8Array(30 + p.name.length);
  const v = new DataView(b.buffer);
  v.setUint32(0, 0x04034b50, true);
  v.setUint16(4, 20, true);        // version needed
  v.setUint16(6, 0x0800, true);    // flags: UTF-8 names
  v.setUint16(8, 0, true);         // method: STORE
  v.setUint16(10, p.time, true);
  v.setUint16(12, p.date, true);
  v.setUint32(14, p.crc, true);
  v.setUint32(18, p.size, true);
  v.setUint32(22, p.size, true);
  v.setUint16(26, p.name.length, true);
  v.setUint16(28, 0, true);
  b.set(p.name, 30);
  return b;
}

function centralHeader(p: Prepared, offset: number): Uint8Array {
  const b = new Uint8Array(46 + p.name.length);
  const v = new DataView(b.buffer);
  v.setUint32(0, 0x02014b50, true);
  v.setUint16(4, 20, true);        // version made by (MS-DOS, 2.0)
  v.setUint16(6, 20, true);        // version needed
  v.setUint16(8, 0x0800, true);
  v.setUint16(10, 0, true);
  v.setUint16(12, p.time, true);
  v.setUint16(14, p.date, true);
  v.setUint32(16, p.crc, true);
  v.setUint32(20, p.size, true);
  v.setUint32(24, p.size, true);
  v.setUint16(28, p.name.length, true);
  v.setUint16(30, 0, true);        // extra
  v.setUint16(32, 0, true);        // comment
  v.setUint16(34, 0, true);        // disk
  v.setUint16(36, 0, true);        // internal attrs
  v.setUint32(38, 0, true);        // external attrs
  v.setUint32(42, offset, true);
  b.set(p.name, 46);
  return b;
}

function endRecord(entries: number, cdSize: number, cdOffset: number): Uint8Array {
  const b = new Uint8Array(22);
  const v = new DataView(b.buffer);
  v.setUint32(0, 0x06054b50, true);
  v.setUint16(4, 0, true);
  v.setUint16(6, 0, true);
  v.setUint16(8, entries, true);
  v.setUint16(10, entries, true);
  v.setUint32(12, cdSize, true);
  v.setUint32(16, cdOffset, true);
  v.setUint16(20, 0, true);
  return b;
}

/** `base.zip` for a single part, otherwise `base_part1.zip` … */
export function partName(base: string, index: number, total: number): string {
  return total <= 1 ? `${base}.zip` : `${base}_part${index}.zip`;
}

// ───────────────────────────── builder ─────────────────────────────

export async function buildZip(inputs: readonly ZipInput[], options: ZipOptions = {}): Promise<ZipResult> {
  const maxBytes = options.maxPartBytes ?? DEFAULT_MAX_PART_BYTES;
  const maxEntries = options.maxEntriesPerPart ?? DEFAULT_MAX_ENTRIES;
  if (maxBytes >= 0xffffffff || maxBytes < 22 + 30 + 46 + 2) throw new ZipError('INVALID_OPTIONS', 'maxPartBytes must be below 4 GiB (no ZIP64) and above the minimum header size.');
  if (maxEntries < 1 || maxEntries > 65_535) throw new ZipError('INVALID_OPTIONS', 'maxEntriesPerPart must be between 1 and 65535.');

  // sanitise + deterministic de-duplication (manifest name reserved last so it never displaces a real entry)
  const cleaned = inputs.map(i => sanitizePath(i.path) || 'file');
  const present = inputs.map(i => i.data !== null && i.data !== undefined);
  const skippedIdx = inputs.map((_, i) => i).filter(i => !present[i]);
  const unique = uniquifyPaths([...cleaned, MANIFEST_NAME]);
  const uniquePaths = unique.slice(0, inputs.length);
  const manifestPath = unique[inputs.length] as string;
  const skipped = skippedIdx.map(i => uniquePaths[i] as string);
  if (inputs.length - skippedIdx.length === 0) throw new ZipError('NOTHING_TO_EXPORT', 'There are no outputs to export.');

  const prepared: Prepared[] = [];
  for (let i = 0; i < inputs.length; i++) {
    if (!present[i]) continue;
    const inp = inputs[i] as ZipInput;
    const data = inp.data as Blob | Uint8Array;
    const size = data instanceof Uint8Array ? data.length : data.size;
    const { time, date } = dosDateTime(inp.mtime);
    prepared.push({ path: uniquePaths[i] as string, name: enc.encode(uniquePaths[i] as string), data, size, crc: await crcOf(data), time, date });
  }
  if (skipped.length > 0) {
    const text = `The following outputs could not be included because their data is no longer available:\n${skipped.map(s => `- ${s}`).join('\n')}\n`;
    const bytes = enc.encode(text);
    const { time, date } = dosDateTime(Math.max(...inputs.map(i => i.mtime)));
    prepared.push({ path: manifestPath, name: enc.encode(manifestPath), data: bytes, size: bytes.length, crc: crc32Update(0, bytes), time, date });
  }

  const parts: ZipPart[] = [];
  let pieces: BlobPart[] = [];
  let central: Uint8Array[] = [];
  let listed: ZipPartEntry[] = [];
  let offset = 0;
  let centralSize = 0;

  const flush = (): void => {
    if (listed.length === 0) return;
    const cdOffset = offset;
    const end = endRecord(listed.length, centralSize, cdOffset);
    const blob = new Blob([...pieces, ...(central as BlobPart[]), end as BlobPart], { type: 'application/zip' });
    parts.push({ blob, bytes: offset + centralSize + end.length, entries: listed });
    pieces = []; central = []; listed = []; offset = 0; centralSize = 0;
  };

  for (const p of prepared) {
    const entryBytes = 30 + p.name.length + p.size;
    const entryCentral = 46 + p.name.length;
    if (entryBytes + entryCentral + 22 > maxBytes) {
      throw new ZipError('ENTRY_TOO_LARGE', `"${p.path}" (${p.size} bytes) does not fit in one archive part of at most ${maxBytes} bytes.`);
    }
    if (listed.length >= maxEntries || offset + entryBytes + centralSize + entryCentral + 22 > maxBytes) flush();
    const lh = localHeader(p);
    central.push(centralHeader(p, offset));
    centralSize += entryCentral;
    pieces.push(lh as BlobPart, p.data as BlobPart);
    offset += lh.length + p.size;
    listed.push({ path: p.path, size: p.size, crc32: p.crc });
  }
  flush();
  return { parts, skipped, status: skipped.length > 0 ? 'partial' : 'complete' };
}
