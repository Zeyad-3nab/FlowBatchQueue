/** P3 acceptance: service-worker recovery (§7), duplicate prevention (§8), Stop + crash (§11C), commands. */
import { describe, expect, it } from 'vitest';
import { Harness } from '../test/system-harness';
import { Script } from '../adapters/mock/script';
import { ALL_CRASH_BOUNDARIES, type CrashBoundary } from '../test/fakes/crash';
import type { BatchId, Job } from '../core/types';

const THREE = '#fox a red fox\n\n@fox in the snow\n\nblue whale';

async function crashAt(h: Harness, boundary: CrashBoundary, text = THREE, config = {}): Promise<BatchId> {
  h.world.crash.arm(boundary);
  const id = await h.start(text, config);
  await h.runUntil(async () => h.sys.orchestrator.dead || await h.done(id), 300_000, 500);
  return id;
}

function keysCreatedTwice(h: Harness): string[] {
  return Object.entries(h.remote.createdWorkByKey).filter(([, n]) => n > 1).map(([k]) => k);
}

describe('AT-SW recovery', () => {
  it('AT-SW-01: kill after the dispatch marker (non-idempotent) ⇒ indeterminate after lease expiry, never resubmitted', async () => {
    const h = await Harness.create();
    const id = await crashAt(h, 'afterDispatchMarker', 'only prompt');
    expect(h.sys.orchestrator.dead).toBe(true);
    await h.restartWorker();
    await h.advance(89_000);
    expect((await h.jobs(id))[0]?.status).toBe('running'); // AT-SW-08: unexpired lease is not reclaimed early
    await h.advance(5_000);
    const [j] = await h.jobs(id);
    expect(j?.status).toBe('indeterminate');
    expect((await h.batch(id))?.status).toBe('paused_system');
    expect((await h.batch(id))?.pauseReason).toBe('NEEDS_ATTENTION');
    expect(h.remote.callsOf('submit')).toHaveLength(0);
    expect(await h.invariants(id)).toEqual([]);
  });

  it('AT-SW-01b: kill after T1, before the marker ⇒ pending again with the same key, adapter never called', async () => {
    const h = await Harness.create();
    const id = await crashAt(h, 'afterT1', 'only prompt');
    const keyBefore = (await h.jobs(id))[0]?.idempotencyKey;
    await h.restartWorker();
    expect(await h.runUntil(() => h.done(id), 600_000)).toBe(true);
    const [j] = await h.jobs(id);
    expect(j?.status).toBe('succeeded');
    expect(h.remote.callsOf('submit').map(c => c.idempotencyKey)).toEqual([keyBefore]);
  });

  it('AT-SW-02: same with an idempotent adapter and retry_same_key ⇒ same key, one remote job', async () => {
    const h = await Harness.create({ script: new Script().idempotent(true) });
    const id = await crashAt(h, 'afterAdapterAccept', 'only prompt', { retry: { onUnknownAcceptance: 'retry_same_key' } });
    await h.restartWorker();
    expect(await h.runUntil(() => h.done(id), 600_000)).toBe(true);
    const [j] = await h.jobs(id) as Job[];
    expect(j?.status).toBe('succeeded');
    expect(h.remote.createdWorkByKey[j!.idempotencyKey]).toBe(1);
  });

  it('AT-SW-03: kill after JobAccepted ⇒ next tick polls, submit count stays 1', async () => {
    const h = await Harness.create({ script: new Script().latency({}, 20_000) });
    const id = await crashAt(h, 'afterJobAccepted', 'only prompt');
    await h.restartWorker();
    expect(await h.runUntil(() => h.done(id), 600_000)).toBe(true);
    expect(h.remote.callsOf('submit')).toHaveLength(1);
    expect((await h.jobs(id))[0]?.status).toBe('succeeded');
  });

  it('AT-SW-04: kill mid-poll ⇒ polling resumes and completes', async () => {
    const h = await Harness.create({ script: new Script().latency({}, 20_000) });
    const id = await crashAt(h, 'afterPollResultBeforeCommit', 'only prompt');
    await h.restartWorker();
    expect(await h.runUntil(() => h.done(id), 600_000)).toBe(true);
    expect((await h.jobs(id))[0]?.status).toBe('succeeded');
    expect(h.remote.callsOf('submit')).toHaveLength(1);
  });

  it('AT-SW-06: crash-point enumeration — final state equals the no-crash run except at the documented ambiguity boundaries', async () => {
    const ambiguous = new Set<CrashBoundary>(['afterDispatchMarker', 'afterAdapterAccept']);
    for (const boundary of ALL_CRASH_BOUNDARIES) {
      const h = await Harness.create({ seed: 7 });
      const id = await crashAt(h, boundary);
      expect(h.sys.orchestrator.dead, `boundary ${boundary} was never reached`).toBe(true);
      await h.restartWorker();
      await h.runUntil(async () => (await h.done(id)) || (await h.batch(id))?.status === 'paused_system', 900_000);
      const jobs = await h.jobs(id);
      const msg = `boundary ${boundary}`;
      expect(await h.invariants(id), msg).toEqual([]);
      expect(keysCreatedTwice(h), msg).toEqual([]);
      if (ambiguous.has(boundary)) {
        expect(jobs.filter(j => j.status === 'indeterminate').length, msg).toBe(1);
      } else {
        expect(jobs.map(j => j.status), msg).toEqual(['succeeded', 'succeeded', 'succeeded']);
        // no duplicate downloads: one Chrome file per output
        expect(h.downloads.completedFiles(), msg).toHaveLength(3);
        expect((await h.batch(id))?.downloads, msg).toEqual({ total: 3, completed: 3, failed: 0 });
      }
    }
  }, 60_000);

  it('AT-SW-07: browser restart clears alarms ⇒ bootstrap recreates the alarm and the run resumes', async () => {
    const h = await Harness.create({ script: new Script().latency({}, 15_000) });
    const id = await h.start('one\n\ntwo\n\nthree\n\nfour');
    await h.advance(3_000);
    await h.restartWorker('startup', { browserRestart: true });
    expect(h.wake.hasPeriodic('tat:tick')).toBe(true);
    expect(await h.runUntil(() => h.done(id), 900_000)).toBe(true);
    expect((await h.batch(id))?.outcome).toBe('success');
    expect(keysCreatedTwice(h)).toEqual([]);
  });

  it('AT-SW-05: worker killed during backoff ⇒ the safety-net alarm exists and the restarted worker relaunches after notBefore', async () => {
    const h = await Harness.create({ script: new Script().failOn({}, 1, 'TRANSIENT') });
    const id = await h.start('only prompt');
    await h.advance(1_500);
    expect((await h.jobs(id))[0]?.status).toBe('pending'); // waiting for notBefore after a proven rejection
    expect(h.wake.hasPeriodic('tat:tick')).toBe(true);
    await h.restartWorker();
    expect(await h.runUntil(() => h.done(id), 600_000)).toBe(true);
    expect((await h.jobs(id))[0]?.status).toBe('succeeded');
  });

  it('AT-SW-12: session lost ⇒ paused_system(NEEDS_SESSION); session back ⇒ auto-resume', async () => {
    const t0 = 1_700_000_000_000;
    const h = await Harness.create({ script: new Script().sessionLoss(t0, t0 + 120_000) });
    const id = await h.start('one\n\ntwo');
    await h.advance(5_000);
    const b = await h.batch(id);
    expect(b?.status).toBe('paused_system');
    expect(b?.pauseReason).toBe('NEEDS_SESSION');
    expect(await h.runUntil(() => h.done(id), 900_000)).toBe(true);
    expect((await h.batch(id))?.outcome).toBe('success');
  });

  it('AT-SW-10/AT-HIST-07: history survives restarts and reflects the final state', async () => {
    const h = await Harness.create();
    const id = await h.start('one\n\ntwo');
    expect((await h.store.getHistory(id))?.status).toBe('running'); // AT-HIST-01: exists from creation
    expect(await h.runUntil(() => h.done(id), 600_000)).toBe(true);
    await h.restartWorker('startup', { browserRestart: true });
    const rec = await h.store.getHistory(id);
    expect(rec?.status).toBe('completed');
    expect(rec?.outputs).toHaveLength(2);
    expect(rec?.counts.succeeded).toBe(2);
  });
});

describe('P6 soak (reduced scale)', () => {
  it('100 prompts × 2 variants with dependencies, random faults and a worker kill every 20 s ⇒ invariants hold, no duplicates', async () => {
    const script = new Script()
      .latency({}, [500, 8_000])
      .failOn({ promptRegex: /7\b/ }, 1, 'TRANSIENT')
      .failOn({ promptRegex: /13\b/ }, '*', 'CONTENT_POLICY')
      .failPollTransient({ promptRegex: /5\b/ }, 2);
    const h = await Harness.create({ script, seed: 42 });
    const prompts = Array.from({ length: 100 }, (_, i) => (i % 10 === 0 ? `#n${i} prompt ${i}` : i % 10 === 1 ? `@n${i - 1} prompt ${i}` : `prompt ${i}`));
    const id = await h.start(prompts.join('\n\n'), { variantsPerPrompt: 2, speed: 'fast' });
    for (let round = 0; round < 200 && !(await h.done(id)); round++) {
      await h.advance(20_000);
      await h.restartWorker(round % 7 === 0 ? 'startup' : 'wake', { browserRestart: round % 7 === 0 });
    }
    // the batch may end paused for attention when a kill hit a submit (documented ambiguity); resolve those and finish
    for (let i = 0; i < 5 && !(await h.done(id)); i++) {
      for (const j of await h.jobs(id)) if (j.status === 'indeterminate') await h.ok('resolveIndeterminate', { batchId: id, jobId: j.id, action: 'dismiss' });
      const b = await h.batch(id);
      if (b?.status === 'paused_system' || b?.status === 'paused') await h.cmd('resumeBatch', { batchId: id });
      await h.runUntil(() => h.done(id), 600_000);
    }
    expect(await h.done(id)).toBe(true);
    expect(await h.invariants(id)).toEqual([]);
    expect(keysCreatedTwice(h)).toEqual([]);
    const jobs = await h.jobs(id);
    expect(jobs).toHaveLength(200);
    expect(jobs.filter(j => j.status === 'succeeded').length).toBeGreaterThan(150);
    const tasks = await h.tasks(id);
    const done = tasks.filter(t => t.status === 'completed');
    // exactly one Chrome file per completed task: no duplicate downloads across all the kills
    expect(h.downloads.completedFiles().length).toBe(done.length);
    expect(done.length).toBe(jobs.filter(j => j.status === 'succeeded').length);
  }, 120_000);
});

describe('AT-SC stop + crash', () => {
  it('AT-SC-01: Stop, worker killed after the marker ⇒ indeterminate (never cancelled), batch stopped', async () => {
    const h = await Harness.create();
    const id = await crashAt(h, 'afterDispatchMarker', 'only prompt');
    await h.restartWorker();
    await h.ok('stopBatch', { batchId: id });
    await h.advance(200_000);
    const [j] = await h.jobs(id);
    expect(j?.status).toBe('indeterminate');
    expect((await h.batch(id))?.status).toBe('stopped');
    expect(await h.invariants(id)).toEqual([]);
  });

  it('AT-SC-03: Stop, killed after T1 before the marker ⇒ cancelled(never_dispatched)', async () => {
    const h = await Harness.create();
    const id = await crashAt(h, 'afterT1', 'only prompt');
    await h.restartWorker();
    await h.ok('stopBatch', { batchId: id });
    await h.advance(200_000);
    const [j] = await h.jobs(id);
    expect(j?.status).toBe('cancelled');
    expect(j?.cancelProof).toBe('never_dispatched');
    expect(h.remote.callsOf('submit')).toHaveLength(0);
  });

  it('AT-SC-04: Stop while waiting with a remoteRef, worker killed ⇒ remote cancel confirmed ⇒ cancelled(remote_cancelled)', async () => {
    const h = await Harness.create({ script: new Script().latency({}, 300_000) });
    const id = await h.start('slow prompt');
    await h.advance(10_000);
    expect((await h.jobs(id))[0]?.remoteRef).toBeDefined();
    await h.ok('stopBatch', { batchId: id });
    await h.restartWorker();
    await h.advance(200_000);
    const [j] = await h.jobs(id);
    expect(j?.status).toBe('cancelled');
    expect(j?.cancelProof).toBe('remote_cancelled');
    expect((await h.batch(id))?.status).toBe('stopped');
  });

  it('AT-SC-07: Stop with never-launched jobs ⇒ cancelled(never_launched); invariants hold', async () => {
    const h = await Harness.create({ script: new Script().latency({}, 5_000) });
    const id = await h.start(['a', 'b', 'c', 'd', 'e', 'f'].join('\n\n'), { speed: 'slow' });
    await h.advance(1_000);
    await h.ok('stopBatch', { batchId: id });
    await h.runUntil(async () => (await h.batch(id))?.status === 'stopped', 300_000);
    const jobs = await h.jobs(id);
    expect(jobs.filter(j => j.cancelProof === 'never_launched').length).toBeGreaterThanOrEqual(4);
    for (const j of jobs) if (j.status === 'cancelled') expect(j.cancelProof).toBeDefined();
    expect(await h.invariants(id)).toEqual([]);
  });
});

describe('AT-DUP and commands', () => {
  it('AT-DUP-02: the same commandId twice ⇒ one batch, identical reply', async () => {
    const h = await Harness.create();
    const a = await h.cmd('createBatch', { text: 'x\n\ny' }, 'same-id');
    const b = await h.cmd('createBatch', { text: 'x\n\ny' }, 'same-id');
    expect(b).toEqual(a);
    expect(await h.store.listBatches()).toHaveLength(1);
  });

  it('AT-DUP-03: Start twice (different commandIds) ⇒ one start, second INVALID_STATE', async () => {
    const h = await Harness.create();
    const { batchId } = await h.ok('createBatch', { text: 'x' });
    expect((await h.cmd('startBatch', { batchId: batchId as BatchId })).ok).toBe(true);
    const r2 = await h.cmd('startBatch', { batchId: batchId as BatchId });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error.code).toBe('INVALID_STATE');
  });

  it('AT-DUP-05: ticks racing downloads.onChanged ⇒ one chrome download per task', async () => {
    const h = await Harness.create();
    const id = await h.start('a\n\nb\n\nc\n\nd');
    for (let i = 0; i < 20; i++) { void h.sys.orchestrator.tick(); await h.advance(300); }
    expect(await h.runUntil(() => h.done(id), 600_000)).toBe(true);
    const perFile = new Map<string, number>();
    for (const s of h.downloads.started) perFile.set(s.filename, (perFile.get(s.filename) ?? 0) + 1);
    expect([...perFile.values()].every(n => n === 1)).toBe(true);
    expect(h.downloads.started).toHaveLength(4);
  });

  it('AT-DUP-01: two orchestrators racing on one database (lock held by one) ⇒ each job launched once', async () => {
    const h = await Harness.create({ script: new Script().latency({}, 3_000) });
    const id = await h.start('a\n\nb\n\nc');
    // a second worker instance over the SAME store (e.g. a zombie): CAS + leases must fence it
    const first = h.sys;
    await h.restartWorker();
    first.orchestrator.dead = false; // the zombie keeps ticking
    for (let i = 0; i < 10; i++) { void first.orchestrator.tick(); void h.sys.orchestrator.tick(); await h.advance(1_000); }
    first.orchestrator.kill();
    expect(await h.runUntil(() => h.done(id), 600_000)).toBe(true);
    expect(keysCreatedTwice(h)).toEqual([]);
    expect(Object.values(h.remote.submitCountByJobKey).every(n => n === 1)).toBe(true);
  });

  it('createBatch re-validates: unresolved reference ⇒ VALIDATION_FAILED with diagnostics, nothing stored', async () => {
    const h = await Harness.create();
    const r = await h.cmd('createBatch', { text: 'a cat @missing' });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('VALIDATION_FAILED');
      expect(r.error.diagnostics?.some(d => d.code === 'E_UNRESOLVED_REF')).toBe(true);
    }
    expect(await h.store.listBatches()).toHaveLength(0);
  });

  it('createBatch rejects an unsafe config ⇒ INVALID_CONFIG', async () => {
    const h = await Harness.create();
    const r = await h.cmd('createBatch', { text: 'x', config: { scheduling: { leaseTtlMs: 1000 } } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INVALID_CONFIG');
  });

  it('pause/resume and retryFailed go through the reducer; invalid ones reply INVALID_STATE', async () => {
    const h = await Harness.create({ script: new Script().failOn({ key: 'p1v1' }, '*', 'CONTENT_POLICY') });
    const id = await h.start('fine\n\nbad');
    expect(await h.runUntil(() => h.done(id), 600_000)).toBe(true);
    expect((await h.batch(id))?.outcome).toBe('partial');
    const p = await h.cmd('pauseBatch', { batchId: id });
    expect(p.ok).toBe(false);
    h.script.rules.length = 0;
    await h.ok('retryFailed', { batchId: id });
    expect(await h.runUntil(() => h.done(id), 600_000)).toBe(true);
    expect((await h.batch(id))?.outcome).toBe('success');
  });

  it('ping reports health and the last tick', async () => {
    const h = await Harness.create();
    const d = await h.ok('ping', {});
    expect(d.adapter).toBe('mock');
    expect(typeof d.lastTickAt).toBe('number');
  });
});
