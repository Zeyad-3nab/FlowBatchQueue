/** AD-6 filename uniqueness, AD-8 defaults, and the audit's remaining test gaps (m6, m7). */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EngineRunner } from '../test/engine-runner';
import { Script } from '../adapters/mock/script';
import { simulateDownloadManager } from '../test/download-manager-sim';
import { assignUniqueFilename, filenameKey } from './naming/naming';
import { defaultBatchConfig } from './engine/defaults';
import { buildZip } from './zip/zip-writer';
import type { DownloadTask } from './types';

const nameFirst = { download: { ...defaultBatchConfig().download, namingTemplate: 'name-first' as const } };
const same = { maxConcurrent: 1, minStaggerMs: 0 };
const task = (requested: string, status: DownloadTask['status'] = 'pending'): DownloadTask =>
  ({ id: requested as never, rev: 0, kind: 'output', batchId: 'b' as never, status, requestedFilename: requested, filename: requested, source: { type: 'directUrl', url: 'u' }, strategy: 'offscreen_blob', urlGeneration: 0, urlRecreations: 0, attempts: 0, maxAttempts: 4, notBefore: 0, createdAt: 0, updatedAt: 0 });

describe('AT-DL filename uniqueness (the manager owns it; the pure helper is exercised through a simulator)', () => {
  it('18 identical requested names get " (2)", " (3)" deterministically', () => {
    const out = simulateDownloadManager(['a/x.png', 'a/x.png', 'a/x.png'].map(n => task(n)));
    expect(out.map(t => t.filename)).toEqual(['a/x.png', 'a/x (2).png', 'a/x (3).png']);
  });

  it('19 name-first with variantsPerPrompt=1: a regenerated variant gets _v2 and collides with nothing', async () => {
    const r = EngineRunner.create({ prompts: 'a #hero', config: nameFirst, scheduling: same });
    r.start(); await r.runToRest();
    r.dispatch({ type: 'UserRegenerate', jobId: r.job('p0v1').id }); r.dispatch({ type: 'Tick' }); await r.runToRest();
    expect(r.downloadTasks.map(t => t.requestedFilename)).toEqual(['FlowBatch/Images/batch_test/hero.png', 'FlowBatch/Images/batch_test/hero_v2.png']);
    expect(simulateDownloadManager(r.downloadTasks).map(t => t.filename)).toEqual(r.downloadTasks.map(t => t.requestedFilename));
  });

  it('20 sanitiser collisions (#[a/b] and #[ab]) are resolved by suffixing, not by Chrome', async () => {
    const r = EngineRunner.create({ prompts: '#[a/b] x\n\n#[ab] y', config: nameFirst, scheduling: same });
    r.start(); await r.runToRest();
    expect(r.downloadTasks.map(t => t.requestedFilename)).toEqual(['FlowBatch/Images/batch_test/ab.png', 'FlowBatch/Images/batch_test/ab.png']);
    expect(simulateDownloadManager(r.downloadTasks).map(t => t.filename)).toEqual(['FlowBatch/Images/batch_test/ab.png', 'FlowBatch/Images/batch_test/ab (2).png']);
  });

  it('21 uniqueness is checked against ALL tasks of the batch in any status, NFC-normalised and case-insensitively', () => {
    const done = [task('d/Café.png', 'completed'), task('d/gone.png', 'failed'), task('d/stopped.png', 'cancelled')];
    const out = simulateDownloadManager([task('d/café.png'), task('D/CAFÉ.PNG'), task('d/gone.png'), task('d/stopped.png'), task('d/fresh.png')], done);
    expect(out.map(t => t.filename)).toEqual(['d/café (2).png', 'D/CAFÉ (3).PNG', 'd/gone (2).png', 'd/stopped (2).png', 'd/fresh.png']);
    expect(filenameKey('d/Café.png')).toBe(filenameKey('d/café.png'));
  });

  it('22 suffixing is deterministic for a creation order and never changes requestedFilename', () => {
    const input = ['x.png', 'y.png', 'x.png', 'x.png', 'y.png'].map(n => task(n));
    const a = simulateDownloadManager(input), b = simulateDownloadManager(input);
    expect(a.map(t => t.filename)).toEqual(b.map(t => t.filename));
    expect(a.map(t => t.requestedFilename)).toEqual(['x.png', 'y.png', 'x.png', 'x.png', 'y.png']);
    expect(a.map(t => t.filename)).toEqual(['x.png', 'y.png', 'x (2).png', 'x (3).png', 'y (2).png']);
  });

  it('24 the reducer emits requestedFilename with filename equal provisionally; the helper is pure', async () => {
    const r = EngineRunner.create({ prompts: 'a', scheduling: same });
    r.start(); await r.runToRest();
    for (const t of r.downloadTasks) expect(t.filename).toBe(t.requestedFilename);
    const taken = new Set([filenameKey('a.png')]);
    expect(assignUniqueFilename('a.png', taken)).toBe('a (2).png');
    expect(taken.size).toBe(1);                                          // the helper does not mutate its input
    expect(assignUniqueFilename('noext', new Set([filenameKey('noext')]))).toBe('noext (2)');
    expect(assignUniqueFilename('d.v/file', new Set([filenameKey('d.v/file')]))).toBe('d.v/file (2)');
  });
});

describe('AT-CFG-05 canonical defaults (data-model.md)', () => {
  it('match the specification', () => {
    const c = defaultBatchConfig();
    expect(c.maxReferencesPerJob).toBe(100);
    expect(c.retry).toMatchObject({ maxAttempts: 3, orphanRecoveryLimit: 5, onUnknownAcceptance: 'indeterminate' });
    expect(c.scheduling).toMatchObject({ callTimeoutMs: 25_000, leaseTtlMs: 90_000, jobTimeoutMs: 600_000, stopGraceMs: 120_000 });
    expect(c.download).toMatchObject({ folderRoot: 'FlowBatch', maxAttempts: 4, maxUrlRecreations: 5, stallTimeoutMs: 60_000, urlFailureThreshold: 3, dataUrlMaxBytes: 1024 * 1024 });
    expect(c.references).toEqual({ global: { image: { subject: [], scene: [], style: [] }, video: { refs: [] } }, perPrompt: {} });
  });
});

describe('audit test gaps', () => {
  it('AT-DEP-14 a cancelled producer blocks its pending dependents outside the stop sweep', async () => {
    const r = EngineRunner.create({ prompts: 'a #a\n\nb @a', scheduling: same });
    r.holdLaunches = true;
    r.dispatch({ type: 'StartBatch' });
    r.dispatch({ type: 'Tick' });                                       // p0 leased (submit step), not executed
    const p0 = r.job('p0v1');
    r.dispatch({ type: 'JobCancelConfirmed', jobId: p0.id, token: p0.lease!.token, proof: 'not_accepted' });
    expect(r.job('p0v1')).toMatchObject({ status: 'cancelled', cancelProof: 'not_accepted' });
    expect(r.job('p1v1')).toMatchObject({ status: 'blocked_dependency', blockedBy: [p0.id] });
    expect(r.state.batch.status).toBe('completed');
  });

  it('AT-RETRY-17 poll backoff is capped by maxPollIntervalMs', async () => {
    const r = EngineRunner.create({ prompts: 'a', script: new Script().latency({}, 1e7).failPollTransient({}, 6), scheduling: { ...same, maxPollIntervalMs: 3000, minPollIntervalMs: 1000, maxPollFailures: 20, jobTimeoutMs: 1e9 } });
    r.start();
    await r.advance(120_000);
    const polls = r.remote.callsOf('poll').map(c => c.at);
    expect(polls.length).toBeGreaterThan(8);
    for (let i = 1; i < 7; i++) expect(polls[i]! - polls[i - 1]!).toBeLessThanOrEqual(3000);   // uncapped, 2 s·2^k·jitter would reach ~38–77 s
  });

  it('AT-ZIP-13 UTF-8 flag (bit 11) is set in BOTH the local and the central header', async () => {
    const r = await buildZip([{ path: 'é/猫.png', data: new Uint8Array([1, 2, 3]), mtime: Date.UTC(2024, 0, 1) }]);
    const buf = new Uint8Array(await r.parts[0]!.blob.arrayBuffer());
    const v = new DataView(buf.buffer);
    expect(v.getUint32(0, true)).toBe(0x04034b50);
    expect(v.getUint16(6, true) & 0x0800).toBe(0x0800);                  // local header
    let eocd = buf.length - 22;
    while (v.getUint32(eocd, true) !== 0x06054b50) eocd--;
    const cd = v.getUint32(eocd + 16, true);
    expect(v.getUint32(cd, true)).toBe(0x02014b50);
    expect(v.getUint16(cd + 8, true) & 0x0800).toBe(0x0800);             // central header
  });

  const hasPowerShell = (() => { try { return spawnSync('powershell', ['-NoProfile', '-Command', '1'], { encoding: 'utf8' }).status === 0; } catch { return false; } })();
  it.skipIf(!hasPowerShell)('AT-ZIP-14 an independent reader outside this process (.NET ZipFile via PowerShell) reads non-ASCII names, sizes and times', async () => {
    const names = ['صورة/قطة.png', '猫/画像 1.png', '😀/ok.png'];
    const r = await buildZip(names.map((p, i) => ({ path: p, data: new Uint8Array(i + 1), mtime: Date.UTC(2024, 4, 17, 13, 45, 30) })));
    const dir = mkdtempSync(join(tmpdir(), 'fbq-zip14-'));
    try {
      const file = join(dir, 't.zip');
      writeFileSync(file, new Uint8Array(await r.parts[0]!.blob.arrayBuffer()));
      const script = "Add-Type -AssemblyName System.IO.Compression.FileSystem; $z=[IO.Compression.ZipFile]::OpenRead($env:FBQ_ZIP); $z.Entries | ForEach-Object { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($_.FullName)) + ':' + $_.Length + ':' + $_.LastWriteTime.ToString('s') }; $z.Dispose()";
      const out = spawnSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8', env: { ...process.env, FBQ_ZIP: file } });
      expect(out.status).toBe(0);
      const lines = out.stdout.trim().split(/\r?\n/);
      const expected = r.parts[0]!.entries.map((e, i) => `${Buffer.from(e.path, 'utf8').toString('base64')}:${i + 1}:2024-05-17T13:45:30`);
      // sanitisation turns spaces into underscores: compare against what the writer reports
      expect(lines).toEqual(expected);
      expect(r.parts[0]!.entries.map(e => e.path)).toEqual(['صورة/قطة.png', '猫/画像_1.png', '😀/ok.png']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
