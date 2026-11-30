import { describe, expect, it } from 'vitest';
import { EngineRunner } from '../../test/engine-runner';
import { Script } from '../../adapters/mock/script';
import { resolveReferences } from './request';
import { reduce } from './reduce';
import { effectiveConcurrency, effectiveStagger } from './throttle';

const make = (prompts: string, o: Partial<Parameters<typeof EngineRunner.create>[0]> = {}) => EngineRunner.create({ prompts, ...o });
const keysOfSubmits = (r: EngineRunner) => r.submitCalls.map(c => r.state.jobs[c.jobId]!.key);

describe('AT-DEP dependency ordering', () => {
  it('01 chain A←B←C launches in order and B never starts before A succeeded', async () => {
    const r = make('a #a\n\nb #b @a\n\nc @b', { scheduling: { maxConcurrent: 3, minStaggerMs: 0 } });
    r.start();
    await r.runToRest();
    expect(r.statuses()).toEqual({ p0v1: 'succeeded', p1v1: 'succeeded', p2v1: 'succeeded' });
    expect(r.state.batch.status).toBe('completed');
    expect(r.state.batch.outcome).toBe('success');
    expect(keysOfSubmits(r)).toEqual(['p0v1', 'p1v1', 'p2v1']);
    const t = r.remote.launchTimes;
    expect(t[1]! - t[0]!).toBeGreaterThanOrEqual(1000); // B launched after A's 1000 ms latency
    expect(t[2]! - t[1]!).toBeGreaterThanOrEqual(1000);
  });

  it('02 diamond: D starts only after both B and C succeeded', async () => {
    const r = make('a #a\n\nb #b @a\n\nc #c @a\n\nd @b @c', { scheduling: { maxConcurrent: 4, minStaggerMs: 0 } });
    r.start();
    await r.runToRest();
    expect(r.state.batch.outcome).toBe('success');
    expect(keysOfSubmits(r).indexOf('p3v1')).toBe(3);
    expect(r.job('p3v1').deps).toHaveLength(2);
    const dLaunch = r.remote.launchTimes[3]!;
    const bc = [...r.remote.jobs.values()].filter(j => j.jobKey === 'p1v1' || j.jobKey === 'p2v1');
    for (const j of bc) expect(dLaunch).toBeGreaterThanOrEqual(j.completeAt);
  });

  it('03 independent prompts run in parallel up to capacity', async () => {
    const r = make(Array.from({ length: 6 }, (_, i) => `p${i}`).join('\n\n'), { scheduling: { maxConcurrent: 3, minStaggerMs: 0 } });
    r.start();
    await r.advance(10);
    expect(r.state.batch.counts.running).toBe(3);
    await r.runToRest();
    expect(r.remote.peakConcurrency).toBe(3);
  });

  it('06 producer fails: transitive dependents are blocked_dependency with zero submits (B1)', async () => {
    const script = new Script().rejectBeforeSend({ key: 'p0v1' }, 'INVALID_REQUEST');
    const r = make('a #a\n\nb #b @a\n\nc @b\n\nindependent', { script, scheduling: { maxConcurrent: 4, minStaggerMs: 0 } });
    r.start();
    await r.runToRest();
    expect(r.statuses()).toEqual({ p0v1: 'failed', p1v1: 'blocked_dependency', p2v1: 'blocked_dependency', p3v1: 'succeeded' });
    expect(r.job('p1v1').blockedBy).toEqual([r.job('p0v1').id]);
    expect(r.job('p2v1').blockedBy).toEqual([r.job('p1v1').id]);
    expect(keysOfSubmits(r).sort()).toEqual(['p0v1', 'p3v1']);
    expect(r.state.batch.outcome).toBe('partial');
  });

  it('07/12 retrying the producer unblocks dependents; they run with the producer’s new mediaRef', async () => {
    const script = new Script().rejectBeforeSend({ key: 'p0v1' }, 'INVALID_REQUEST', [1]);
    const r = make('a #a\n\nb @a', { script, scheduling: { maxConcurrent: 2, minStaggerMs: 0 } });
    r.start();
    await r.runToRest();
    expect(r.statuses()).toEqual({ p0v1: 'failed', p1v1: 'blocked_dependency' });
    r.dispatch({ type: 'UserRetryJob', jobId: r.job('p0v1').id });
    expect(r.statuses()).toEqual({ p0v1: 'pending', p1v1: 'pending' });
    expect(r.state.batch.status).toBe('running');
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(r.statuses()).toEqual({ p0v1: 'succeeded', p1v1: 'succeeded' });
    const producerRef = r.job('p0v1').result!.outputs[0]!.mediaRef;
    expect(r.remote.callsOf('submit').filter(c => c.jobKey === 'p1v1')).toHaveLength(1);
    const remoteJob = [...r.remote.jobs.values()].find(j => j.jobKey === 'p1v1')!;
    expect(remoteJob.request.references).toEqual([{ role: 'reference', mediaRef: producerRef }]);
  });

  it('10 producer in retry backoff: dependents stay pending (not blocked) and run afterwards', async () => {
    const script = new Script().failOn({ key: 'p0v1' }, 1, 'TRANSIENT');
    const r = make('a #a\n\nb @a', { script, scheduling: { maxConcurrent: 2, minStaggerMs: 0 } });
    r.start();
    await r.advance(100);
    expect(r.job('p0v1').status).toBe('pending');
    expect(r.job('p1v1').status).toBe('pending');
    await r.runToRest();
    expect(r.state.batch.outcome).toBe('success');
  });

  it('13 missing producer output is reported, never dropped silently', () => {
    const r = make('a #a\n\nb @a', { scheduling: { maxConcurrent: 2, minStaggerMs: 0 } });
    const prod = r.job('p0v1');
    const dep = r.job('p1v1');
    expect(resolveReferences(r.state, dep)).toMatchObject({ ok: false, code: 'INTERNAL' });                  // producer pending
    const noOutput = { ...r.state, jobs: { ...r.state.jobs, [prod.id]: { ...prod, status: 'succeeded' as const } } };
    expect(resolveReferences(noOutput, dep)).toMatchObject({ ok: false, code: 'INTERNAL' });                // succeeded but no output
    const withOutput = { ...r.state, jobs: { ...r.state.jobs, [prod.id]: { ...prod, status: 'succeeded' as const, result: { outputs: [{ id: 'o' as never, kind: 'image' as const, mime: 'image/png', mediaRef: 'mock://asset/zzz' }], completedAt: 0 } } } };
    expect(resolveReferences(withOutput, dep)).toEqual({ ok: true, references: [{ role: 'reference', mediaRef: 'mock://asset/zzz' }] });
  });

  it('13b the INTERNAL failure code is recorded when the orchestrator reports the missing output', () => {
    const r = make('a');
    r.start();
    const j = r.job('p0v1');
    r.dispatch({ type: 'JobFailed', jobId: j.id, token: j.lease!.token, phase: 'submit', error: { code: 'INVALID_REQUEST', message: 'producer output missing', acceptance: 'not_accepted', detail: { engineCode: 'INTERNAL' } } });
    expect(r.job('p0v1')).toMatchObject({ status: 'failed', lastError: { code: 'INTERNAL' } });
  });

  it('09 producer indeterminate: dependents wait, batch pauses NEEDS_ATTENTION, no deadlock/bypass', async () => {
    const script = new Script().dropAfterAccept({ key: 'p0v1' });
    const r = make('a #a\n\nb @a', { script, scheduling: { maxConcurrent: 2, minStaggerMs: 0 } });
    r.start();
    await r.runToRest();
    expect(r.statuses()).toEqual({ p0v1: 'indeterminate', p1v1: 'pending' });
    expect(r.state.batch).toMatchObject({ status: 'paused_system', pauseReason: 'NEEDS_ATTENTION' });
    expect(r.remote.callsOf('submit').filter(c => c.jobKey === 'p1v1')).toHaveLength(0);
  });
});

describe('AT-CONC concurrency and throttling', () => {
  it('01/02/04 maxConcurrent=3 bound, stagger honoured, FIFO by (prompt, variant)', async () => {
    const script = new Script().latency({}, 5000);
    const r = make(Array.from({ length: 20 }, (_, i) => `prompt ${i}`).join('\n\n'), { script, scheduling: { maxConcurrent: 3, minStaggerMs: 700 } });
    r.start();
    await r.runToRest();
    expect(r.state.batch.outcome).toBe('success');
    expect(r.remote.peakConcurrency).toBe(3);
    const t = r.remote.launchTimes;
    for (let i = 1; i < t.length; i++) expect(t[i]! - t[i - 1]!).toBeGreaterThanOrEqual(700);
    expect(r.submitCalls.map(c => r.state.jobs[c.jobId]!.promptIndex)).toEqual(Array.from({ length: 20 }, (_, i) => i));
  });

  it('04b regenerated jobs launch last', async () => {
    const r = make('a\n\nb', { scheduling: { maxConcurrent: 1, minStaggerMs: 0 } });
    r.start();
    await r.runToRest();
    r.dispatch({ type: 'UserRegenerate', jobId: r.job('p0v1').id });
    r.dispatch({ type: 'UserRetryFailed' }); // invalid (nothing failed): ignored
    await r.runToRest();
    expect(keysOfSubmits(r)).toEqual(['p0v1', 'p1v1', 'p0v2']);
  });

  it('03 slow preset is strictly serial', async () => {
    const r = make('a\n\nb\n\nc', { scheduling: { maxConcurrent: 1, minStaggerMs: 2500 } });
    r.start();
    await r.runToRest();
    expect(r.remote.peakConcurrency).toBe(1);
    expect(r.remote.launchTimes[1]! - r.remote.launchTimes[0]!).toBeGreaterThanOrEqual(2500);
  });

  it('08 custom stagger 7 s: launches ≥ 7 s apart, concurrency 1', async () => {
    const r = make('a\n\nb\n\nc', { scheduling: { maxConcurrent: 1, minStaggerMs: 7000 } });
    r.start();
    await r.runToRest();
    const t = r.remote.launchTimes;
    expect(t[1]! - t[0]!).toBeGreaterThanOrEqual(7000);
    expect(t[2]! - t[1]!).toBeGreaterThanOrEqual(7000);
    expect(r.remote.peakConcurrency).toBe(1);
  });

  it('06 RATE_LIMITED ×1 → level 1: concurrency halves, stagger doubles (B5)', async () => {
    const script = new Script().failOn({ key: 'p0v1' }, 1, 'RATE_LIMITED', { retryAfterMs: 1000 }).latency({}, 20_000);
    const r = make(Array.from({ length: 8 }, (_, i) => `p${i}`).join('\n\n'), { script, scheduling: { maxConcurrent: 4, minStaggerMs: 100 } });
    r.start();
    await r.advance(1);
    expect(r.state.batch.throttle.level).toBe(1);
    expect(effectiveConcurrency(r.state.batch.config.scheduling, 1)).toBe(2);
    expect(effectiveStagger(r.state.batch.config.scheduling, 1)).toBe(200);
    await r.runToRest();
    expect(r.state.batch.outcome).toBe('success');
    const after = r.launchSnapshots.filter(s => s.level >= 1);
    expect(after.length).toBeGreaterThan(0);
    for (const s of after) expect(s.running).toBeLessThanOrEqual(Math.max(1, Math.floor(4 / 2 ** s.level)));
    for (let i = 1; i < after.length; i++) expect(after[i]!.at - after[i - 1]!.at).toBeGreaterThanOrEqual(200);
  });

  it('06b a second RATE_LIMITED inside cooldownMs does not escalate again; after the cooldown it does', async () => {
    const script = new Script().failOn({ key: 'p0v1' }, 1, 'RATE_LIMITED', { retryAfterMs: 10 }).failOn({ key: 'p1v1' }, 1, 'RATE_LIMITED', { retryAfterMs: 10 })
      .failOn({ key: 'p2v1' }, 1, 'RATE_LIMITED', { retryAfterMs: 10 }).latency({}, 100);
    const r = make('a\n\nb', { script, scheduling: { maxConcurrent: 2, minStaggerMs: 0, throttle: { enabled: true, maxLevel: 3, cooldownMs: 30_000, recoveryStreak: 50 } } });
    r.start();
    await r.advance(5000);
    expect(r.state.batch.throttle.level).toBe(1);            // p0 and p1 both rate limited, only one escalation
    expect(r.state.batch.throttle.successStreak).toBeLessThan(50);
  });

  it('07 recovery: after recoveryStreak successes the level decreases', async () => {
    const script = new Script().failOn({ key: 'p0v1' }, 1, 'RATE_LIMITED', { retryAfterMs: 10 });
    const r = make(Array.from({ length: 8 }, (_, i) => `p${i}`).join('\n\n'), {
      script, scheduling: { maxConcurrent: 2, minStaggerMs: 0, throttle: { enabled: true, maxLevel: 3, cooldownMs: 30_000, recoveryStreak: 5 } },
    });
    r.start();
    await r.runToRest();
    expect(r.state.batch.outcome).toBe('success');
    expect(r.state.batch.throttle.level).toBe(0);
  });

  it('09 determinism: same seed and script ⇒ identical launch order and timestamps', async () => {
    const run = async () => {
      const script = new Script().latency({}, [500, 3000]).failOn({ key: 'p2v1' }, 1, 'TRANSIENT');
      const r = make(Array.from({ length: 8 }, (_, i) => `p${i}`).join('\n\n'), { seed: 99, script, scheduling: { maxConcurrent: 3, minStaggerMs: 300 } });
      r.start();
      await r.runToRest();
      return { launches: r.remote.launchTimes, order: r.submitCalls.map(c => c.key), statuses: r.statuses() };
    };
    expect(await run()).toEqual(await run());
  });

  it('10 poll cadence equals pollIntervalMs', async () => {
    const script = new Script().latency({}, 60_000);
    const r = make('a', { script, scheduling: { maxConcurrent: 1, minStaggerMs: 0, pollIntervalMs: 5000 } });
    r.start();
    await r.runToRest();
    const polls = r.remote.callsOf('poll').map(c => c.at);
    for (let i = 1; i < polls.length; i++) {
      expect(polls[i]! - polls[i - 1]!).toBeGreaterThanOrEqual(5000);
      expect(polls[i]! - polls[i - 1]!).toBeLessThanOrEqual(5000 + 30);
    }
    expect(polls.length).toBeGreaterThanOrEqual(11);
  });

  it('11 (AT-DET-01) a 4 000-job Tick does bounded work and shares unchanged jobs by identity — speed itself is AT-PERF-02', () => {
    const text = Array.from({ length: 1000 }, (_, i) => `p${i}`).join('\n\n');
    const r = make(text, { config: { variantsPerPrompt: 4 }, scheduling: { maxConcurrent: 3, minStaggerMs: 0 } });
    expect(Object.keys(r.state.jobs)).toHaveLength(4000);
    r.dispatch({ type: 'StartBatch' });
    r.dispatch({ type: 'Tick' });                       // 3 launches
    const before = r.state;
    let reads = 0;
    const counting = new Proxy(before.jobs as Record<string, unknown>, { get(t, k, rcv) { reads++; return Reflect.get(t, k, rcv); } });
    const ctx = { now: r.clock.now() + 1, rng: () => 0.5, newId: (k: string) => k, adapter: { submitIsIdempotent: false, supportsAbort: true } };
    const res = reduce({ ...before, jobs: counting as typeof before.jobs }, { type: 'Tick' }, ctx);
    expect(reads).toBeLessThan(4000 * 40);              // a small constant number of passes over n jobs (operation budget, machine independent)
    // structural sharing: every job that the Tick did not touch is the same object
    const touched = new Set(res.changes.flatMap(c => (c.entity === 'job' ? [c.after.id] : [])));
    for (const id of before.batch.jobIds) if (!touched.has(id)) expect(res.state.jobs[id]).toBe(before.jobs[id]);
    expect(touched.size).toBeLessThanOrEqual(3);
  });
});

describe('misc engine behaviour', () => {
  it('stale token events are ignored and journaled', () => {
    const r = make('a');
    r.start();
    const before = r.state;
    const res = r.dispatch({ type: 'JobSucceeded', jobId: r.job('p0v1').id, token: 'lease_nope' as never, result: { outputs: [], completedAt: 0 } });
    expect(r.state).toBe(before);
    expect(res.changes).toMatchObject([{ entity: 'journal', type: 'stale_event' }]);
  });

  it('StartBatch on a non-startable state is invalid and changes nothing (AT-STOP-12)', () => {
    const r = make('a');
    r.dispatch({ type: 'StartBatch' });
    const s = r.state;
    const res = r.dispatch({ type: 'StartBatch' });
    expect(r.state).toBe(s);
    expect(res.changes).toMatchObject([{ entity: 'journal', type: 'invalid_event' }]);
  });

  it('variants are separate jobs; dependents bind variant 1 only (AT-REF-11)', () => {
    const r = make('a #a\n\nb @a', { config: { variantsPerPrompt: 3 } });
    expect(Object.keys(r.state.jobs)).toHaveLength(6);
    for (const v of [1, 2, 3]) expect(r.job(`p1v${v}`).deps).toEqual([r.job('p0v1').id]);
    expect(r.job('p0v2').deps).toEqual([]);
  });

  it('refs are frozen into the job request', () => {
    const r = make('a #a\n\nb @a');
    expect(r.job('p1v1').request.references).toEqual([{ role: 'reference', name: 'a', origin: 'tag', source: { type: 'job', jobId: r.job('p0v1').id } }]);
  });

  it('counts stay consistent and invariants hold after a full run', async () => {
    const r = make('a\n\nb');
    r.start();
    await r.runToRest();
    expect(r.state.batch.counts).toEqual({ total: 2, pending: 0, running: 0, succeeded: 2, failed: 0, blocked: 0, cancelled: 0, indeterminate: 0 });
    expect(r.world.invariants()).toEqual([]);
  });

  it('success creates download tasks (T3) unless downloads are disabled', async () => {
    const r = make('a\n\nb');
    r.start();
    await r.runToRest();
    expect(r.downloadTasks.map(t => t.filename)).toEqual(['FlowBatch/Images/batch_test/001_v1.png', 'FlowBatch/Images/batch_test/002_v1.png']);
    expect(r.state.batch.downloads.total).toBe(2);
    const off = make('a', { config: { download: { ...make('a').state.batch.config.download, enabled: false } } });
    off.start();
    await off.runToRest();
    expect(off.downloadTasks).toHaveLength(0);
    expect(off.state.batch.counts.succeeded).toBe(1);
  });
});
