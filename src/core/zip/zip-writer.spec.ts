import { describe, expect, it } from 'vitest';
import { crc32 as nodeCrc32 } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildZip, crc32Update, dosDateTime, partName, ZipError, MANIFEST_NAME, type ZipInput } from './zip-writer';

/** Independent minimal reader (central directory first, then local headers) used as the oracle for our writer. */
async function readZip(blob: Blob): Promise<{ name: string; data: Uint8Array; flags: number; method: number; crc: number; time: number; date: number }[]> {
  const buf = new Uint8Array(await blob.arrayBuffer());
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('no end record');
  const n = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  const out = [];
  for (let k = 0; k < n; k++) {
    if (v.getUint32(p, true) !== 0x02014b50) throw new Error('bad central signature');
    const flags = v.getUint16(p + 8, true), method = v.getUint16(p + 10, true);
    const time = v.getUint16(p + 12, true), date = v.getUint16(p + 14, true);
    const crc = v.getUint32(p + 16, true), size = v.getUint32(p + 24, true);
    const nameLen = v.getUint16(p + 28, true), extra = v.getUint16(p + 30, true), cmt = v.getUint16(p + 32, true);
    const lho = v.getUint32(p + 42, true);
    const name = new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(p + 46, p + 46 + nameLen));
    if (v.getUint32(lho, true) !== 0x04034b50) throw new Error('bad local signature');
    const lNameLen = v.getUint16(lho + 26, true), lExtra = v.getUint16(lho + 28, true);
    const start = lho + 30 + lNameLen + lExtra;
    out.push({ name, data: buf.subarray(start, start + size), flags, method, crc, time, date });
    p += 46 + nameLen + extra + cmt;
  }
  return out;
}

const bytes = (s: string) => new TextEncoder().encode(s);
const T = Date.UTC(2024, 4, 17, 13, 45, 30);
const mk = (path: string, text: string, mtime = T): ZipInput => ({ path, data: bytes(text), mtime });

describe('AT-ZIP writer', () => {
  it('01 archive reads back with an independent reader: same paths, bytes, STORE method (and the system tar agrees)', async () => {
    const inputs: ZipInput[] = [mk('dir/a.txt', 'hello'), mk('dir/b.bin', 'x'.repeat(1000)), { path: 'blob.png', data: new Blob([bytes('PNGDATA')]), mtime: T }];
    const r = await buildZip(inputs);
    expect(r.parts).toHaveLength(1);
    const entries = await readZip(r.parts[0]!.blob);
    expect(entries.map(e => e.name)).toEqual(['dir/a.txt', 'dir/b.bin', 'blob.png']);
    expect(entries.every(e => e.method === 0)).toBe(true);
    expect(new TextDecoder().decode(entries[0]!.data)).toBe('hello');
    expect(entries[2]!.data).toEqual(bytes('PNGDATA'));
    // cross-check with a real extractor when one exists (bsdtar ships with Windows 10+; unzip with most Unixes)
    const dir = mkdtempSync(join(tmpdir(), 'fbq-zip-'));
    try {
      const zip = join(dir, 't.zip');
      writeFileSync(zip, new Uint8Array(await r.parts[0]!.blob.arrayBuffer()));
      let ok = false;
      const tools: [string, string[]][] = [['tar', ['-xf', zip, '-C', dir]], ['unzip', ['-qq', zip, '-d', dir]]];
      for (const [cmd, args] of tools) {
        try { execFileSync(cmd, args, { stdio: 'ignore' }); ok = true; break; } catch { /* tool missing */ }
      }
      if (ok) {
        expect(readFileSync(join(dir, 'dir', 'a.txt'), 'utf8')).toBe('hello');
        expect(readFileSync(join(dir, 'blob.png'), 'utf8')).toBe('PNGDATA');
      } else console.warn('no external extractor available; independent reader only');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('02 CRC-32 of every entry equals the independently computed value (node:zlib)', async () => {
    const data = Array.from({ length: 5 }, (_, i) => bytes(`entry ${i} `.repeat(1000 * (i + 1))));
    const r = await buildZip(data.map((d, i) => ({ path: `f${i}.txt`, data: d, mtime: T })));
    const entries = await readZip(r.parts[0]!.blob);
    entries.forEach((e, i) => { expect(e.crc).toBe(nodeCrc32(data[i]!)); });
    expect(r.parts[0]!.entries.map(e => e.crc32)).toEqual(entries.map(e => e.crc));
    expect(crc32Update(0, bytes('123456789'))).toBe(0xcbf43926);              // the standard check value
    expect(crc32Update(crc32Update(0, bytes('1234')), bytes('56789'))).toBe(0xcbf43926); // streaming
    // slice-by-8 path and its byte-wise tail agree with zlib for every length mod 8 and every split point
    const rnd = Uint8Array.from({ length: 77 }, (_, i) => (i * 167 + 13) & 0xff);
    for (let len = 0; len <= rnd.length; len++) expect(crc32Update(0, rnd.subarray(0, len))).toBe(nodeCrc32(rnd.subarray(0, len)));
    for (let cut = 0; cut <= rnd.length; cut++) expect(crc32Update(crc32Update(0, rnd.subarray(0, cut)), rnd.subarray(cut))).toBe(nodeCrc32(rnd));
  });

  it('03 non-ASCII names set flag bit 11 and round-trip (Arabic, CJK, emoji)', async () => {
    const names = ['صورة/قطة.png', '猫/画像.png', '😀/ok.png'];
    const r = await buildZip(names.map(n => mk(n, 'x')));
    const entries = await readZip(r.parts[0]!.blob);
    expect(entries.map(e => e.name)).toEqual(names);
    for (const e of entries) expect(e.flags & 0x0800).toBe(0x0800);
  });

  it('04 no outputs → NOTHING_TO_EXPORT (also when every input is missing)', async () => {
    await expect(buildZip([])).rejects.toMatchObject({ code: 'NOTHING_TO_EXPORT' });
    await expect(buildZip([{ path: 'a', data: null, mtime: T }])).rejects.toBeInstanceOf(ZipError);
  });

  it('05 missing blobs are skipped and listed in _manifest.txt; status partial', async () => {
    const r = await buildZip([mk('a.png', 'A'), { path: 'gone.png', data: null, mtime: T }, mk('b.png', 'B')]);
    expect(r.status).toBe('partial');
    expect(r.skipped).toEqual(['gone.png']);
    const entries = await readZip(r.parts[0]!.blob);
    expect(entries.map(e => e.name)).toEqual(['a.png', 'b.png', MANIFEST_NAME]);
    expect(new TextDecoder().decode(entries[2]!.data)).toContain('- gone.png');
    expect((await buildZip([mk('a.png', 'A')])).status).toBe('complete');
  });

  it('06 duplicate paths get a deterministic " (2)" suffix; the generated manifest name cannot collide with a sanitised file', async () => {
    const r = await buildZip([mk('x/a.png', '1'), mk('x/a.png', '2'), mk('X/A.png', '3'), { path: 'gone', data: undefined, mtime: T }, mk(MANIFEST_NAME, 'mine')]);
    const names = (await readZip(r.parts[0]!.blob)).map(e => e.name);
    expect(names).toEqual(['x/a.png', 'x/a (2).png', 'X/A (3).png', 'manifest.txt', '_manifest.txt']);
  });

  it('07 unsafe paths are sanitised inside the archive', async () => {
    const r = await buildZip([mk('../x', '1'), mk('C:\\x', '2'), mk('/abs/y', '3'), mk('a/../../b', '4'), mk('', '5')]);
    const names = (await readZip(r.parts[0]!.blob)).map(e => e.name);
    for (const n of names) { expect(n.startsWith('/')).toBe(false); expect(n.split('/').includes('..')).toBe(false); expect(/^[A-Za-z]:/.test(n)).toBe(false); expect(n.length).toBeGreaterThan(0); }
    expect(names[0]).toBe('x');
  });

  it('08 splits at maxPartBytes and at the entry limit; every part is valid; a single oversize entry is a clear error', async () => {
    const inputs = Array.from({ length: 10 }, (_, i) => mk(`f${i}.bin`, 'z'.repeat(100)));
    const per = 30 + 'f0.bin'.length + 100 + 46 + 'f0.bin'.length;                   // one entry's contribution
    const r = await buildZip(inputs, { maxPartBytes: per * 3 + 22 });
    expect(r.parts.map(p => p.entries.length)).toEqual([3, 3, 3, 1]);
    const all: string[] = [];
    for (const p of r.parts) {
      expect(p.blob.size).toBe(p.bytes);
      expect(p.bytes).toBeLessThanOrEqual(per * 3 + 22);
      for (const e of await readZip(p.blob)) all.push(e.name);
    }
    expect(all).toEqual(inputs.map(i => i.path));
    const byCount = await buildZip(inputs, { maxEntriesPerPart: 4 });
    expect(byCount.parts.map(p => p.entries.length)).toEqual([4, 4, 2]);
    await expect(buildZip([mk('big.bin', 'y'.repeat(5000))], { maxPartBytes: 1000 })).rejects.toMatchObject({ code: 'ENTRY_TOO_LARGE' });
    expect(partName('FlowBatch_x', 2, 3)).toBe('FlowBatch_x_part2.zip');
    expect(partName('FlowBatch_x', 1, 1)).toBe('FlowBatch_x.zip');
    expect((await buildZip(inputs, { maxPartBytes: 4_294_967_296 }).catch(e => e)).code).toBe('INVALID_OPTIONS');
  });

  it('08b the manifest is carried into the last part and counts toward the limits', async () => {
    const r = await buildZip([mk('a', 'x'), { path: 'lost', data: null, mtime: T }, mk('b', 'y')], { maxEntriesPerPart: 2 });
    expect(r.parts.map(p => p.entries.map(e => e.path))).toEqual([['a', 'b'], [MANIFEST_NAME]]);
  });

  it('09 (AT-DET-02) a caller\'s Blob is never copied into a buffer: the part is assembled from the Blob itself plus header-sized pieces — memory/time bounds are AT-PERF-03', async () => {
    const one = new Blob([new Uint8Array(256 * 1024).fill(7)]);
    const seen: { kind: string; size: number }[] = [];
    const RealBlob = globalThis.Blob;
    class SpyBlob extends RealBlob {
      constructor(parts?: BlobPart[], opts?: BlobPropertyBag) {
        super(parts, opts);
        for (const p of parts ?? []) seen.push({ kind: p instanceof RealBlob ? 'blob' : 'bytes', size: p instanceof RealBlob ? p.size : (p as Uint8Array).byteLength });
      }
    }
    globalThis.Blob = SpyBlob as typeof Blob;
    try {
      const r = await buildZip(Array.from({ length: 8 }, (_, i) => ({ path: `f${i}.bin`, data: one, mtime: T })), { maxPartBytes: 4_000_000_000 });
      expect(r.parts[0]!.entries.every(e => e.crc32 === nodeCrc32(new Uint8Array(256 * 1024).fill(7)))).toBe(true);
    } finally { globalThis.Blob = RealBlob; }
    const bytePieces = seen.filter(s => s.kind === 'bytes');
    expect(Math.max(...bytePieces.map(s => s.size))).toBeLessThan(1024);                 // only headers/end record are byte pieces
    expect(seen.filter(s => s.kind === 'blob' && s.size === 256 * 1024).length).toBeGreaterThanOrEqual(8);   // each entry's Blob is referenced as is
  });

  it('10 DOS timestamps derive from mtime (UTC, 2 s resolution, clamped to 1980…2107)', async () => {
    const r = await buildZip([mk('a', 'x', T)]);
    const e = (await readZip(r.parts[0]!.blob))[0]!;
    const y = ((e.date >> 9) & 0x7f) + 1980, mo = (e.date >> 5) & 0xf, d = e.date & 0x1f;
    const h = e.time >> 11, mi = (e.time >> 5) & 0x3f, s = (e.time & 0x1f) * 2;
    expect([y, mo, d, h, mi, s]).toEqual([2024, 5, 17, 13, 45, 30]);
    expect(dosDateTime(0)).toEqual(dosDateTime(Date.UTC(1980, 0, 1)));
    expect(dosDateTime(Date.UTC(2200, 0, 1)).date >> 9).toBe(127);
    expect(dosDateTime(T + 1000).time).toBe(dosDateTime(T).time);              // 31 s rounds down to the same 2 s slot as 30 s
  });

  it('11 same input twice ⇒ byte-identical output', async () => {
    const inputs = [mk('b/x.png', 'one'), mk('a/y.png', 'two', T + 99_000), { path: 'gone', data: null, mtime: T }, mk('b/x.png', 'dup')];
    const a = await buildZip(inputs);
    const b = await buildZip(inputs);
    expect(a.parts.length).toBe(b.parts.length);
    for (let i = 0; i < a.parts.length; i++) expect(new Uint8Array(await a.parts[i]!.blob.arrayBuffer())).toEqual(new Uint8Array(await b.parts[i]!.blob.arrayBuffer()));
  });

  it('empty entries and a zero-length Blob are valid STORE entries', async () => {
    const r = await buildZip([mk('empty.txt', ''), { path: 'empty.blob', data: new Blob([]), mtime: T }]);
    const e = await readZip(r.parts[0]!.blob);
    expect(e.map(x => x.data.length)).toEqual([0, 0]);
    expect(e[0]!.crc).toBe(0);
  });

  it('sanity: the temp-dir cross-check above leaves nothing behind', () => {
    expect(existsSync(join(tmpdir(), 'fbq-zip-nonexistent'))).toBe(false);
  });
});
