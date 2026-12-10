/** P4 acceptance: Download Manager (§9), offscreen lifecycle + fallback ladder (§11E), history (§10), ZIP export (§11). */
import { describe, expect, it } from 'vitest';
import { Harness } from '../test/system-harness';
import { Script } from '../adapters/mock/script';
import type { BatchId } from '../core/types';

async function finished(h: Harness, id: BatchId, max = 900_000): Promise<void> {
  expect(await h.runUntil(() => h.done(id), max)).toBe(true);
}

describe('AT-DL downloads', () => {
  it('default: the file goes straight into Downloads (no folders), task completed, blob URL revoked', async () => {
    const h = await Harness.create();
    const id = await h.start('a red fox');
    await finished(h, id);
    const [t] = await h.tasks(id);
    expect(t?.status).toBe('completed');
    expect(t?.filename).toBe('001_v1.png');
    expect(t?.finalPath).toBe('C:/Downloads/001_v1.png');
    expect(h.blobHost.revoked).toContain(h.downloads.started[0]?.url);
  });

  it('AT-DL-01: with "a folder per batch": path FlowBatch/Images/batch_…/001.png, task completed, blob URL revoked', async () => {
    const h = await Harness.create();
    const id = await h.start('a red fox', { download: { subfolders: true } });
    await finished(h, id);
    const [t] = await h.tasks(id);
    expect(t?.status).toBe('completed');
    expect(t?.filename).toMatch(/^FlowBatch\/Images\/batch_20261121-120000-\w{4}\/001_v1\.png$/);
    expect(t?.finalPath).toBe(`C:/Downloads/${t?.filename}`);
    expect(h.blobHost.revoked).toContain(h.downloads.started[0]?.url);
  });

  it('AT-DL-03/OFF-09: blob interruptions are URL loss (recreated, never resumed); the job stays succeeded', async () => {
    const h = await Harness.create();
    let fails = 2;
    h.downloads.failWith = () => (fails-- > 0 ? 'NETWORK_FAILED' : undefined);
    const id = await h.start('x');
    await finished(h, id);
    const [t] = await h.tasks(id);
    expect(t?.status).toBe('completed');
    expect(t?.urlRecreations).toBe(2);
    expect(t?.attempts).toBe(0);
    expect((await h.jobs(id))[0]?.status).toBe('succeeded');
    // AT-OFF-16: the old Chrome items were erased, only the final one remains
    expect([...h.downloads.items.values()]).toHaveLength(1);
  });

  it('AT-DL-05: USER_CANCELED ⇒ cancelled, not retried', async () => {
    const h = await Harness.create();
    h.downloads.durationMs = () => 60_000;
    const id = await h.start('x');
    await h.runUntil(async () => (await h.tasks(id))[0]?.status === 'downloading', 60_000);
    h.downloads.userCancel(h.downloads.started[0]!.id);
    await finished(h, id);
    expect((await h.tasks(id))[0]?.status).toBe('cancelled');
    expect(h.downloads.started).toHaveLength(1);
  });

  it('AT-DL-08: onChanged missed ⇒ reconciliation still marks the task completed', async () => {
    const h = await Harness.create();
    h.downloads.onChanged = () => undefined;
    const id = await h.start('x');
    await finished(h, id, 120_000);
    expect((await h.tasks(id))[0]?.status).toBe('completed');
  });

  it('AT-DL-09: another extension renames the file ⇒ completed with RENAMED_BY_OTHER, file kept', async () => {
    const h = await Harness.create();
    h.downloads.renamer = () => 'renamed-by-someone.png';
    const id = await h.start('x');
    await finished(h, id);
    const [t] = await h.tasks(id);
    expect(t?.status).toBe('completed');
    expect(t?.warning).toBe('RENAMED_BY_OTHER');
    expect(h.downloads.completedFiles()).toHaveLength(1);
  });

  it('AT-DL-10: a file already on disk ⇒ Chrome uniquifies and the task says UNIQUIFIED; own suffixing never does', async () => {
    const h = await Harness.create();
    h.downloads.disk.add('c:/downloads/flowbatch/images/batch_20261121-120000-'.toLowerCase()); // unrelated
    const { batchId } = await h.ok('createBatch', { text: 'x' });
    const id = batchId as BatchId;
    const folder = (await h.batch(id))!.folder;
    h.downloads.disk.add(['C:/Downloads', folder, '001_v1.png'].filter(Boolean).join('/').toLowerCase());
    await h.ok('startBatch', { batchId: id });
    await finished(h, id);
    expect((await h.tasks(id))[0]?.warning).toBe('UNIQUIFIED');
  });

  it('AD-6: variants of one named prompt get distinct names (no warning)', async () => {
    const h = await Harness.create();
    const id2 = await h.start('#cat a cat', { download: { namingTemplate: 'name-first' }, variantsPerPrompt: 2 });
    await finished(h, id2);
    const names = (await h.tasks(id2)).map(t => t.filename.split('/').pop()).sort();
    expect(names).toEqual(['cat_v1.png', 'cat_v2.png']);
    expect((await h.tasks(id2)).every(t => t.warning === undefined)).toBe(true);
  });

  it('AT-DL-11: bytes not stored ⇒ re-acquired through fetchAsset; failing fetch ⇒ task failed, job still succeeded', async () => {
    const h = await Harness.create();
    const strip = (): void => {
      const orig = h.adapter.poll.bind(h.adapter);
      h.adapter.poll = async (r, c) => { const out = await orig(r, c); if (out.kind === 'completed') for (const o of out.result.outputs) delete o.bytes; return out; };
    };
    strip();
    const id = await h.start('x');
    await finished(h, id);
    expect((await h.tasks(id))[0]?.status).toBe('completed');
    expect(h.remote.callsOf('fetch')).toHaveLength(1);

    strip();
    h.adapter.fetchAsset = async () => { throw { code: 'TRANSIENT', message: 'gone' }; };
    const id2 = await h.start('y');
    await finished(h, id2);
    const [t] = await h.tasks(id2);
    expect(t?.status).toBe('failed');
    expect(t?.error?.code).toBe('ACQUIRE_FAILED');
    expect((await h.jobs(id2))[0]?.status).toBe('succeeded');
    expect((await h.batch(id2))?.downloads.failed).toBe(1);

    // AT-DL-12: Retry downloads ⇒ completed, counters corrected
    h.adapter.fetchAsset = async () => new Blob(['ok']);
    await h.ok('retryDownloads', { batchId: id2 });
    await finished(h, id2);
    expect((await h.batch(id2))?.downloads).toEqual({ total: 1, completed: 1, failed: 0 });
  });

  it('AT-DL-13: downloads disabled ⇒ no tasks, outputs stored, ZIP export still works', async () => {
    const h = await Harness.create();
    const id = await h.start('a\n\nb', { download: { enabled: false } });
    await finished(h, id);
    expect(await h.tasks(id)).toHaveLength(0);
    const r = await h.ok('exportZip', { batchId: id });
    expect(r.files).toBe(2);
    await finished(h, id);
    const [zip] = await h.tasks(id);
    expect(zip?.kind).toBe('export');
    expect(zip?.status).toBe('completed');
    expect(zip?.filename.endsWith('.zip')).toBe(true);
  });

  it('AT-DL-07: kill after download() before the id is persisted ⇒ adopted by URL, no second file', async () => {
    const h = await Harness.create();
    h.downloads.durationMs = () => 30_000;
    h.world.crash.arm('afterDownloadCallBeforePersist');
    const id = await h.start('x');
    await h.runUntil(async () => h.sys.orchestrator.dead, 60_000, 200);
    expect(h.sys.orchestrator.dead).toBe(true);
    await h.restartWorker();
    await finished(h, id);
    expect(h.downloads.started).toHaveLength(1);
    expect((await h.tasks(id))[0]?.status).toBe('completed');
  });
});

describe('AT-OFF offscreen lifecycle and fallback ladder', () => {
  it('AT-OFF-01: a 120 s download survives repeated worker restarts; the document is not closed', async () => {
    const h = await Harness.create();
    h.downloads.durationMs = () => 120_000;
    const id = await h.start('x');
    await h.runUntil(async () => (await h.tasks(id))[0]?.status === 'downloading', 60_000);
    for (let i = 0; i < 5; i++) { await h.advance(20_000); await h.restartWorker(); expect(h.blobHost.alive).toBe(true); }
    await finished(h, id);
    expect(h.downloads.started).toHaveLength(1);
    expect(h.blobHost.creations).toBe(1);
  });

  it('AT-OFF-02: offscreen destroyed mid-download ⇒ recreated, new URL, one file, urlRecreations 1, attempts unchanged', async () => {
    const h = await Harness.create();
    h.downloads.durationMs = () => 30_000;
    const id = await h.start('x');
    await h.runUntil(async () => (await h.tasks(id))[0]?.status === 'downloading', 60_000);
    h.blobHost.destroy();
    await finished(h, id);
    const [t] = await h.tasks(id);
    expect(t?.status).toBe('completed');
    expect(t?.urlRecreations).toBe(1);
    expect(t?.attempts).toBe(0);
    expect(h.blobHost.creations).toBe(2);
    expect(h.downloads.completedFiles()).toHaveLength(1);
    expect([...h.downloads.items.values()]).toHaveLength(1);
  });

  it('AT-OFF-03: worker and document both lost (browser restart) mid-download ⇒ one file', async () => {
    const h = await Harness.create();
    h.downloads.durationMs = () => 30_000;
    const id = await h.start('x');
    await h.runUntil(async () => (await h.tasks(id))[0]?.status === 'downloading', 60_000);
    await h.restartWorker('startup', { browserRestart: true });
    await finished(h, id);
    expect(h.downloads.completedFiles()).toHaveLength(1);
  });

  it('AT-OFF-04/05: the document closes only after ≥ 30 s idle, decided from the database', async () => {
    const h = await Harness.create();
    const id = await h.start('x');
    await finished(h, id);
    await h.restartWorker();
    await h.advance(40_000);
    await h.sys.orchestrator.tick();
    await h.quiesce();
    expect(h.blobHost.alive).toBe(false);
  });

  it('AT-OFF-08/10: stalled blob downloads are recreated, then demoted to the next rung — never failed', async () => {
    const h = await Harness.create();
    h.downloads.durationMs = url => (url.startsWith('blob:') ? 1e12 : 2_000);
    const id = await h.start('x');
    await finished(h, id, 3_600_000);
    const [t] = await h.tasks(id);
    expect(t?.status).toBe('completed');
    expect(t?.strategy).toBe('data_url');
    expect(h.downloads.started.filter(s => s.url.startsWith('blob:'))).toHaveLength(6); // 1 + 5 recreations
  });

  it('AT-OFF-11/13: blob rejected ⇒ data: URL for small files; larger than dataUrlMaxBytes ⇒ manual save, never a data: URL', async () => {
    const h = await Harness.create();
    h.downloads.rejectSchemes = ['blob:'];
    const small = await h.start('small');
    await finished(h, small);
    expect((await h.tasks(small))[0]?.strategy).toBe('data_url');

    h.script.output({ bytesPerOutput: 4096 });
    const big = await h.start('big', { download: { dataUrlMaxBytes: 1024 } });
    await finished(h, big);
    const [t] = await h.tasks(big);
    expect(t?.status).toBe('ready');
    expect(t?.strategy).toBe('manual_save');
    expect(t?.needsUserAction).toBe('SAVE_FROM_PANEL');
    expect(h.downloads.started.filter(s => s.url.startsWith('data:')).length).toBe(1); // only the small one

    // AT-OFF-12: the panel saves it ⇒ completed
    await h.ok('markSaved', { taskId: t!.id, filename: 'big.png', bytes: 4096 });
    const [after] = await h.tasks(big);
    expect(after?.status).toBe('completed');
    expect((await h.batch(big))?.downloads.completed).toBe(1);
  });

  it('AT-OFF-06: blobs of non-terminal tasks survive eviction even when over budget', async () => {
    const h = await Harness.create({ settings: { history: { maxStoredBytes: 1024 * 1024 } } });
    h.script.output({ bytesPerOutput: 600_000 });
    h.downloads.rejectSchemes = ['blob:', 'data:']; // tasks wait for a manual save ⇒ stay non-terminal
    const id = await h.start('a\n\nb\n\nc');
    await finished(h, id);
    await h.sys.commands.maintenance(true);
    for (const t of await h.tasks(id)) expect(t.source.type === "stored" && await h.store.hasBlob(t.source.blobKey)).toBe(true);
  });
});

describe('AT-HIST and ZIP', () => {
  it('AT-HIST-02: retention keeps the newest N finished batches per kind', async () => {
    const h = await Harness.create({ settings: { history: { maxBatchesPerKind: 2 } } });
    const ids: BatchId[] = [];
    for (const p of ['one', 'two', 'three']) { const id = await h.start(p); await finished(h, id); ids.push(id); await h.advance(1_000); }
    await h.sys.commands.maintenance(true);
    expect(await h.batch(ids[0]!)).toBeUndefined();
    expect(await h.store.getHistory(ids[0]!)).toBeUndefined();
    expect(await h.batch(ids[2]!)).toBeDefined();
    expect((await h.store.listHistory()).length).toBe(2);
  });

  it('AT-HIST-10: LRU blob eviction over the byte budget sets stored:false and keeps the record', async () => {
    const h = await Harness.create({ settings: { history: { maxStoredBytes: 1024 * 1024 } } });
    h.script.output({ bytesPerOutput: 400_000 });
    const first = await h.start('a\n\nb');
    await finished(h, first);
    await h.advance(5_000);
    const second = await h.start('c\n\nd');
    await finished(h, second);
    await h.sys.commands.maintenance(true);
    const rec = await h.store.getHistory(first);
    expect(rec?.outputs.some(o => !o.stored)).toBe(true);
    expect((await h.store.getHistory(second))?.outputs.every(o => o.stored)).toBe(true);
  });

  it('AT-ZIP-12: export goes through the Download Manager and is recorded in history', async () => {
    const h = await Harness.create();
    const id = await h.start('a\n\nb\n\nc');
    await finished(h, id);
    const r = await h.ok('exportZip', { batchId: id });
    expect(r).toMatchObject({ parts: 1, files: 3, status: 'complete' });
    await finished(h, id);
    const zip = (await h.tasks(id)).find(t => t.kind === 'export');
    expect(zip?.status).toBe('completed');
    expect((await h.store.getHistory(id))?.exports).toHaveLength(1);
  });

  it('AT-ZIP-04: a batch without any output cannot be exported', async () => {
    const h = await Harness.create({ script: new Script().failOn({}, '*', 'CONTENT_POLICY') });
    const id = await h.start('blocked');
    await finished(h, id);
    const r = await h.cmd('exportZip', { batchId: id });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
  });

  it('restore creates a new draft batch with the same prompts and restoredFrom; delete removes everything', async () => {
    const h = await Harness.create();
    const id = await h.start('a fox\n\na whale');
    await finished(h, id);
    const r = await h.ok('restoreFromHistory', { batchId: id });
    const nb = await h.batch(r.batchId as BatchId);
    expect(nb?.status).toBe('created');
    expect(nb?.restoredFrom).toBe(id);
    expect(nb?.prompts.map(p => p.raw)).toEqual(['a fox', 'a whale']);
    await h.ok('deleteHistory', { batchId: id });
    expect(await h.batch(id)).toBeUndefined();
    expect(await h.tasks(id)).toHaveLength(0);
  });
});
