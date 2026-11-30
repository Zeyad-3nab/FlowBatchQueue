/** R2 edge cases and proof that the new invariant detectors (6, 13, 14, 15, 16) really detect their violations. */
import { describe, expect, it } from 'vitest';
import { EngineRunner } from '../../test/engine-runner';
import { Script } from '../../adapters/mock/script';
import { checkInvariants } from './invariants';
import { reduce } from './reduce';
import type { EngineContext, Job, JobId, QueueState } from '../types';

const same = { maxConcurrent: 1, minStaggerMs: 0 };
const T0 = 1_700_000_000_000;
const ctxAt = (now: number, supportsAbort = true): EngineContext => ({ now, rng: () => 0.5, newId: k => `${k}_x`, adapter: { submitIsIdempotent: false, supportsAbort } });
const mk = (prompts: string, o: Partial<Parameters<typeof EngineRunner.create>[0]> = {}) => EngineRunner.create({ prompts, scheduling: same, ...o });
const has = (v: string[], p: string) => v.some(x => x.startsWith(p));

describe('behaviours at the edges of the new rules', () => {
  it('a job accepted while polling is already suspended starts with a stopped clock; the clock starts when polling resumes', async () => {
    // p0's submit is rejected (session) in the same tick in which p1's submit is accepted; p0's event is processed first
    const script = new Script().failOn({ key: 'p0v1' }, 1, 'AUTH_EXPIRED').latency({}, 1e7);
    const r = EngineRunner.create({ prompts: 'a\n\nb', script, scheduling: { maxConcurrent: 2, minStaggerMs: 0, jobTimeoutMs: 60_000 } });
    r.start();
    await r.advance(10);
    expect(r.state.batch.pauseReason).toBe('NEEDS_SESSION');
    const b = r.job('p1v1');
    expect(b.remoteRef).toBeDefined();
    expect(b.remoteClockSince).toBeUndefined();
    expect(b.acceptedAt).toBeDefined();
    await r.advance(5 * 60_000);
    expect(r.job('p1v1')).toMatchObject({ status: 'running', remoteActiveMs: 0 });
    r.dispatch({ type: 'SessionRestored' });
    expect(r.job('p1v1').remoteClockSince).toBe(r.clock.now());
  });

  it('resume_poll while polling is suspended opens a new window with a stopped clock', async () => {
    const r = mk('a', { script: new Script().latency({}, 1e7).cancelSupported(false), scheduling: { ...same, jobTimeoutMs: 30_000 } });
    r.start();
    await r.runToRest();                                               // indeterminate(JOB_TIMEOUT)
    const st = { ...r.state, batch: { ...r.state.batch, status: 'paused_system' as const, pauseReason: 'STORAGE_FULL' as const } };
    const res = reduce(st, { type: 'ResolveIndeterminate', jobId: r.job('p0v1').id, action: 'resume_poll' }, ctxAt(r.clock.now()));
    expect(res.state.jobs[r.job('p0v1').id]).toMatchObject({ status: 'running', remoteActiveMs: 0 });
    expect(res.state.jobs[r.job('p0v1').id]!.remoteClockSince).toBeUndefined();
  });

  it('poll failures that accumulated during suspension are acted on (T14) once polling resumes', async () => {
    const r = mk('a', { script: new Script().latency({}, 1e7).cancelSupported(false), scheduling: { ...same, maxPollFailures: 2, jobTimeoutMs: 1e9 } });
    r.start();
    await r.advance(1000);
    const j = r.job('p0v1');
    const st: QueueState = { ...r.state, jobs: { ...r.state.jobs, [j.id]: { ...j, pollFailures: 5 } } };
    const res = reduce(st, { type: 'Tick' }, ctxAt(T0 + 2000, false));
    expect(res.state.jobs[j.id]).toMatchObject({ status: 'indeterminate', lastError: { code: 'POLL_EXHAUSTED' } });
  });

  it('exhausted poll failures are NOT acted on while polling is suspended (no cancel, no T14), only after it resumes', async () => {
    const r = mk('a', { script: new Script().latency({}, 1e7), scheduling: { ...same, maxPollFailures: 2, jobTimeoutMs: 1e9 } });
    r.start();
    await r.advance(1000);
    const j = r.job('p0v1');
    const suspended: QueueState = { ...r.state, batch: { ...r.state.batch, status: 'paused_system', pauseReason: 'NEEDS_SESSION' }, jobs: { ...r.state.jobs, [j.id]: { ...j, pollFailures: 5, remoteClockSince: undefined as never } } };
    const during = reduce(suspended, { type: 'Tick' }, ctxAt(T0 + 5000));
    expect(during.effects.some(e => e.type === 'cancelRemote')).toBe(false);
    expect(during.state.jobs[j.id]).toMatchObject({ status: 'running', pollFailures: 5 });
    const resumed: QueueState = { ...suspended, batch: { ...suspended.batch, status: 'running' } };
    const after = reduce(resumed, { type: 'Tick' }, ctxAt(T0 + 5000));
    expect(after.effects.some(e => e.type === 'cancelRemote')).toBe(true);        // T14 now runs: the adapter supports abort
  });

  it('a pending job left by a reclaimed never-dispatched launch is cancelled with proof never_dispatched on Stop', async () => {
    const r = mk('a');
    r.holdLaunches = true;
    r.dispatch({ type: 'StartBatch' });
    r.dispatch({ type: 'Tick' });                                      // T1, worker dies before the marker
    r.kill();
    await r.world.clock.advance(100_000);
    r.dispatch({ type: 'UserStop' });                                  // reclaim first (T6a → pending, keyReuse), then the sweep
    expect(r.job('p0v1')).toMatchObject({ status: 'cancelled', cancelProof: 'never_dispatched' });
    expect(r.job('p0v1')).toMatchObject({ launchCount: 1, dispatchCount: 0 });
  });

  it('UserRegenerate is refused in batch states that cannot take it', async () => {
    const r = mk('a');
    r.start();
    await r.runToRest();
    r.dispatch({ type: 'UserStop' });                                  // completed → invalid; use a stopped batch instead
    const st: QueueState = { ...r.state, batch: { ...r.state.batch, status: 'stopped' } };
    const res = reduce(st, { type: 'UserRegenerate', jobId: r.job('p0v1').id }, ctxAt(T0 + 1));
    expect(res.state).toBe(st);
  });
});

describe('the new invariant detectors detect their violations', () => {
  const base = (): QueueState => mk('a').state;
  const withJob = (st: QueueState, key: string, p: Partial<Job>): QueueState => {
    const j = Object.values(st.jobs).find(x => x.key === key)!;
    return { ...st, jobs: { ...st.jobs, [j.id]: { ...j, ...p } } };
  };
  const running = (): QueueState => {
    const r = mk('a');
    r.start();
    return r.state;
  };

  it('6: dispatchCount > launchCount and attempts > launchCount', () => {
    const st = running();
    expect(has(checkInvariants(withJob(st, 'p0v1', { dispatchCount: 5 })), '6:')).toBe(true);
    expect(has(checkInvariants(withJob(st, 'p0v1', { attempts: 2 })), '6:')).toBe(true);
  });

  it('13: an unresolved submission in a resting state, with a different seq, or pending without keyReuse', () => {
    const st = running();
    const unresolved = { phase: 'submit' as const, submissionSeq: 1, hadRemoteRef: false, cause: { code: 'TRANSIENT' as const, message: 'x' }, at: 1 };
    expect(has(checkInvariants(withJob(st, 'p0v1', { uncertain: unresolved, status: 'failed', lease: undefined as never })), '13:')).toBe(true);
    expect(has(checkInvariants(withJob(st, 'p0v1', { uncertain: { ...unresolved, submissionSeq: 7 } })), '13:')).toBe(true);
    const pending = withJob(st, 'p0v1', { uncertain: unresolved, status: 'pending', lease: undefined as never, keyReuse: false });
    expect(has(checkInvariants(pending), '13:')).toBe(true);
    expect(has(checkInvariants(withJob(pending, 'p0v1', { keyReuse: true })), '13:')).toBe(false);
  });

  it('14: counters or startedAt moving the wrong way, and a cancellation that changes a counter', () => {
    const st = running();
    const j = Object.values(st.jobs)[0]!;
    const next = (p: Partial<Job>) => ({ ...st, jobs: { ...st.jobs, [j.id]: { ...j, ...p } } });
    expect(has(checkInvariants(next({ launchCount: 0 }), { prev: st }), '14:')).toBe(true);
    expect(has(checkInvariants(next({ dispatchCount: -1 }), { prev: st }), '14:')).toBe(true);
    expect(has(checkInvariants(next({ startedAt: 123 }), { prev: st }), '14:')).toBe(true);
    const cancelled = next({ status: 'cancelled', cancelProof: 'remote_cancelled', attempts: 0, lease: undefined as never, phase: undefined as never });
    expect(has(checkInvariants(cancelled, { prev: st }), '14:')).toBe(true);        // attempts refunded by the cancellation
  });

  it('15: a running timeout clock on a non-running job, without remoteRef, or while polling is suspended; negative budget', () => {
    const st = running();
    expect(has(checkInvariants(withJob(st, 'p0v1', { remoteClockSince: 5 })), '15:')).toBe(true);                       // running without remoteRef
    expect(has(checkInvariants(withJob(st, 'p0v1', { remoteActiveMs: -1 })), '15:')).toBe(true);
    const waiting = withJob(st, 'p0v1', { remoteRef: 'r', phase: 'polling', nextPollAt: 1, lease: undefined as never, remoteClockSince: 5 });
    expect(has(checkInvariants(waiting), '15:')).toBe(false);
    const suspended = { ...waiting, batch: { ...waiting.batch, status: 'paused_system' as const, pauseReason: 'NEEDS_SESSION' as const } };
    expect(has(checkInvariants(suspended), '15:')).toBe(true);
  });

  it('16: duplicate bindings, a non-tag binding to a job, and a missing required binding', () => {
    const st = base();
    const j = Object.values(st.jobs).find(x => x.key === 'p0v1')!;
    const asset = { role: 'start' as const, name: 'x', origin: 'global' as const, source: { type: 'asset' as const, assetId: 'a' as never } };
    expect(has(checkInvariants(withJob(st, 'p0v1', { request: { ...j.request, references: [asset, asset] } })), '16:')).toBe(true);
    expect(has(checkInvariants(withJob(st, 'p0v1', { request: { ...j.request, references: [{ ...asset, source: { type: 'job' as const, jobId: 'j' as JobId } }] } })), '16:')).toBe(true);
    const vid = (m: 'start' | 'start_end' | 'reference', references: (typeof asset)[]) => withJob(st, 'p0v1', { request: { ...j.request, kind: 'video' as const, video: { mode: m, durationSec: 5 }, references } });
    expect(has(checkInvariants(vid('start', [])), '16:')).toBe(true);                    // start mode without a start binding
    expect(has(checkInvariants(vid('start', [asset])), '16:')).toBe(false);
    expect(has(checkInvariants(vid('start_end', [asset])), '16:')).toBe(true);           // end missing
    expect(has(checkInvariants(vid('reference', [asset])), '16:')).toBe(true);           // no reference binding
  });
});
