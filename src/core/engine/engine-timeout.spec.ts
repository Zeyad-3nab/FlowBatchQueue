/**
 * AD-4: the job timeout bounds ACTIVE remote time; it is paused while polling is suspended (NEEDS_SESSION, ABUSE_BLOCK, STORAGE_FULL).
 * Fake clocks only: no wall-clock thresholds anywhere in this file.
 */
import { describe, expect, it } from 'vitest';
import { EngineRunner } from '../../test/engine-runner';
import { Script } from '../../adapters/mock/script';
import { reduce } from './reduce';
import type { EngineContext } from '../types';

const T0 = 1_700_000_000_000;
const MIN = 60_000;
const make = (script: Script, o: Partial<Parameters<typeof EngineRunner.create>[0]> = {}) =>
  EngineRunner.create({ prompts: 'a', script, scheduling: { maxConcurrent: 1, minStaggerMs: 0, jobTimeoutMs: 60_000 }, ...o });
const ctxAt = (now: number): EngineContext => ({ now, rng: () => 0.5, newId: k => `${k}_x`, adapter: { submitIsIdempotent: false, supportsAbort: true } });
const cancels = (r: EngineRunner) => r.remote.callsOf('cancel').length;

describe('AT-TMO suspension does not consume the timeout budget', () => {
  it('01 NEEDS_SESSION for 10 fake minutes with a 60 s job timeout: no timeout, no cancel; afterwards only the remaining budget is spent', async () => {
    const r = make(new Script().latency({}, 1e7).sessionLoss(T0 + 2000, T0 + 11 * MIN));
    r.start();
    await r.advance(6000);                                             // accepted at t0; the poll at 5 s hits the session loss
    expect(r.state.batch).toMatchObject({ status: 'paused_system', pauseReason: 'NEEDS_SESSION' });
    expect(r.job('p0v1')).toMatchObject({ remoteActiveMs: 5000 });
    expect(r.job('p0v1').remoteClockSince).toBeUndefined();
    const polls = r.remote.callsOf('poll').length;
    await r.advance(11 * MIN);                                         // 10+ minutes of suspension, window over
    expect(r.job('p0v1').status).toBe('running');
    expect(cancels(r)).toBe(0);
    expect(r.remote.callsOf('poll')).toHaveLength(polls);
    expect(r.job('p0v1').remoteActiveMs).toBe(5000);
    r.dispatch({ type: 'SessionRestored' });
    const restored = r.clock.now();
    expect(r.job('p0v1').remoteClockSince).toBe(restored);
    await r.advance(54_000);                                           // 5 s + 54 s = 59 s < 60 s
    expect(r.job('p0v1').status).toBe('running');
    expect(cancels(r)).toBe(0);
    await r.advance(3000);                                             // crosses 60 s of ACTIVE time
    expect(cancels(r)).toBe(1);
    expect(r.job('p0v1')).toMatchObject({ status: 'failed', lastError: { code: 'JOB_TIMEOUT' } });
  });

  it('02 ABUSE_BLOCK: same behaviour', async () => {
    const r = make(new Script().latency({}, 1e7).abuseBlock(T0 + 2000, T0 + 11 * MIN));
    r.start();
    await r.advance(6000);
    expect(r.state.batch.pauseReason).toBe('ABUSE_BLOCK');
    await r.advance(11 * MIN);
    expect(r.job('p0v1').status).toBe('running');
    expect(cancels(r)).toBe(0);
    r.dispatch({ type: 'UserResume' });
    r.dispatch({ type: 'Tick' });
    await r.advance(54_000);
    expect(r.job('p0v1').status).toBe('running');
    await r.advance(3000);
    expect(r.job('p0v1')).toMatchObject({ status: 'failed', lastError: { code: 'JOB_TIMEOUT' } });
  });

  it('03 STORAGE_FULL: same behaviour (polling is suspended by the approved state machine)', async () => {
    const r = make(new Script().latency({}, 1e7));
    r.start();
    await r.advance(1000);
    r.dispatch({ type: 'StorageFull' });
    expect(r.state.batch.pauseReason).toBe('STORAGE_FULL');
    expect(r.job('p0v1').remoteActiveMs).toBe(1000);
    await r.advance(10 * MIN);
    expect(r.job('p0v1')).toMatchObject({ status: 'running', remoteActiveMs: 1000 });
    expect(cancels(r)).toBe(0);
    expect(r.remote.callsOf('poll')).toHaveLength(0);                  // no poll while suspended
    r.dispatch({ type: 'UserResume' });
    r.dispatch({ type: 'Tick' });
    await r.advance(58_000);                                           // 1 s + 58 s = 59 s
    expect(r.job('p0v1').status).toBe('running');
    await r.advance(3000);
    expect(r.job('p0v1')).toMatchObject({ status: 'failed', lastError: { code: 'JOB_TIMEOUT' } });
  });

  it('04 QUOTA_EXHAUSTED does not suspend polling: the job can still time out while the batch is paused for quota', async () => {
    const script = new Script().latency({ key: 'p0v1' }, 1e7).failOn({ key: 'p1v1' }, '*', 'QUOTA_EXHAUSTED');
    const r = EngineRunner.create({ prompts: 'a\n\nb', script, scheduling: { maxConcurrent: 2, minStaggerMs: 0, jobTimeoutMs: 60_000 } });
    r.start();
    await r.advance(2000);
    expect(r.state.batch.pauseReason).toBe('QUOTA_EXHAUSTED');
    await r.advance(70_000);
    expect(r.state.batch.pauseReason).toBe('QUOTA_EXHAUSTED');
    expect(cancels(r)).toBe(1);
    expect(r.job('p0v1')).toMatchObject({ status: 'failed', lastError: { code: 'JOB_TIMEOUT' } });
  });

  it('04b NEEDS_ATTENTION does not suspend polling either (direct reduce on a crafted state)', async () => {
    const r = make(new Script().latency({}, 1e7));
    r.start();
    await r.advance(1000);
    const st = { ...r.state, batch: { ...r.state.batch, status: 'paused_system' as const, pauseReason: 'NEEDS_ATTENTION' as const } };
    const res = reduce(st, { type: 'Tick' }, ctxAt(T0 + 2 * MIN));
    expect(res.effects.some(e => e.type === 'cancelRemote')).toBe(true);   // the timeout fired: the clock was running
  });

  it('05 partial budget: 30 s active, 10 min suspended, 29 s after resume → still running; 2 s more → T14', async () => {
    const r = make(new Script().latency({}, 1e7).sessionLoss(T0 + 30_000, T0 + 30_000 + 10 * MIN));
    r.start();
    await r.advance(31_000);
    expect(r.state.batch.pauseReason).toBe('NEEDS_SESSION');
    expect(r.job('p0v1').remoteActiveMs).toBe(30_000);
    await r.advance(10 * MIN + 5000);
    r.dispatch({ type: 'SessionRestored' });
    await r.advance(29_000);
    expect(r.job('p0v1').status).toBe('running');
    await r.advance(2000);
    expect(r.job('p0v1')).toMatchObject({ status: 'failed', lastError: { code: 'JOB_TIMEOUT' } });
  });

  it('06 Stop during suspension re-enables polling and restarts the clock; the remote cancel is issued', async () => {
    const r = make(new Script().latency({}, 1e7));
    r.start();
    await r.advance(1000);
    r.dispatch({ type: 'StorageFull' });
    await r.advance(5 * MIN);
    const res = r.dispatch({ type: 'UserStop' });
    expect(res.effects.some(e => e.type === 'cancelRemote')).toBe(true);
    expect(r.job('p0v1').remoteClockSince).toBe(r.clock.now());
    await r.advance(100);
    expect(r.job('p0v1')).toMatchObject({ status: 'cancelled', cancelProof: 'remote_cancelled' });
  });

  it('07 a hung poll whose lease expires DURING suspension is only cleared: no failure counted, no T14, no cancel', async () => {
    const r = make(new Script().latency({}, 1e7).hang({ key: 'p0v1' }, 'poll').cancelSupported(true), { scheduling: { maxConcurrent: 1, minStaggerMs: 0, jobTimeoutMs: 60_000, maxPollFailures: 0 } });
    r.start();
    await r.advance(6000);                                             // the first poll is hanging (lease held)
    expect(r.job('p0v1').lease?.step).toBe('poll');
    r.dispatch({ type: 'StorageFull' });
    await r.advance(200_000);                                          // lease TTL 90 s elapsed while suspended
    expect(r.job('p0v1')).toMatchObject({ status: 'running', pollFailures: 0, orphanRecoveries: 0 });
    expect(r.job('p0v1').lease).toBeUndefined();
    expect(cancels(r)).toBe(0);
  });

  it('07b a poll lease that EXPIRES (worker lost) during suspension is cleared without a counted failure and without T14', async () => {
    const r = make(new Script().latency({}, 1e7).hang({ key: 'p0v1' }, 'poll'), { scheduling: { maxConcurrent: 1, minStaggerMs: 0, jobTimeoutMs: 60_000, maxPollFailures: 0 } });
    r.start();
    await r.advance(6000);
    expect(r.job('p0v1').lease?.step).toBe('poll');
    r.dispatch({ type: 'StorageFull' });
    r.kill();                                                          // the hung call never reports back: only the lease TTL can end it
    await r.world.clock.advance(120_000);
    r.dispatch({ type: 'Tick' });
    expect(r.job('p0v1')).toMatchObject({ status: 'running', pollFailures: 0 });
    expect(r.job('p0v1').lease).toBeUndefined();
    expect(cancels(r)).toBe(0);
    // once polling resumes the normal rules apply again: the next expired poll lease is a counted failure (maxPollFailures=0 ⇒ T14)
    r.dispatch({ type: 'UserResume' });
    expect(r.job('p0v1').remoteClockSince).toBeDefined();
  });

  it('acceptance always opens a fresh timeout window, whatever the job carried before (defence in depth)', () => {
    const r = make(new Script());
    r.holdLaunches = true;
    r.dispatch({ type: 'StartBatch' });
    r.dispatch({ type: 'Tick' });
    const j = r.job('p0v1');
    const st = { ...r.state, jobs: { ...r.state.jobs, [j.id]: { ...j, remoteActiveMs: 999 } } };
    const res = reduce(st, { type: 'JobAccepted', jobId: j.id, token: j.lease!.token, remoteRef: 'rr' }, ctxAt(T0 + 5));
    expect(res.state.jobs[j.id]).toMatchObject({ remoteActiveMs: 0, remoteClockSince: T0 + 5, acceptedAt: T0 + 5 });
  });

  it('08 the wake effect uses the remaining budget, not startedAt', async () => {
    const r = make(new Script().latency({}, 1e7).pollAfter({}, 300_000), { scheduling: { maxConcurrent: 1, minStaggerMs: 0, jobTimeoutMs: 7000 } });
    r.start();
    await r.advance(1);
    const accepted = r.log.filter(l => l.event.type === 'JobAccepted').at(-1)!;
    const wake = accepted.effects.find(e => e.type === 'wake') as { at: number };
    expect(wake.at).toBe(r.job('p0v1').acceptedAt! + 7000 + 1);        // earlier than nextPollAt (300 s): the timeout is the next event
  });

  it('09 the clock is folded/restarted after every cause of a suspension change', async () => {
    const r = make(new Script().latency({}, 1e7));
    r.start();
    await r.advance(2000);
    r.dispatch({ type: 'StorageFull' });
    expect(r.job('p0v1')).toMatchObject({ remoteActiveMs: 2000 });
    expect(r.job('p0v1').remoteClockSince).toBeUndefined();
    await r.advance(30_000);
    expect(r.job('p0v1').remoteActiveMs).toBe(2000);
    r.dispatch({ type: 'UserResume' });
    const t1 = r.clock.now();
    expect(r.job('p0v1').remoteClockSince).toBe(t1);
    await r.advance(1000);
    r.dispatch({ type: 'StorageFull' });                               // from running again
    expect(r.job('p0v1').remoteActiveMs).toBe(3000);
    r.dispatch({ type: 'UserStop' });                                  // stopping re-enables polling
    expect(r.job('p0v1').remoteClockSince).toBeDefined();
  });

  it('10 continuity: a serialised state mid-suspension behaves identically (the recovery data is persisted)', async () => {
    const r = make(new Script().latency({}, 1e7).sessionLoss(T0 + 2000, T0 + 11 * MIN));
    r.start();
    await r.advance(6000);
    await r.advance(11 * MIN);
    const copy = JSON.parse(JSON.stringify(r.state)) as typeof r.state;
    const now = r.clock.now();
    for (const step of [{ type: 'SessionRestored' }, { type: 'Tick' }] as const) {
      const a = reduce(r.state, step, ctxAt(now));
      const b = reduce(copy, step, ctxAt(now));
      expect(JSON.parse(JSON.stringify(b.state))).toEqual(JSON.parse(JSON.stringify(a.state)));
      expect(b.effects).toEqual(a.effects);
    }
    // and across the timeout moment
    const resumed = reduce(r.state, { type: 'SessionRestored' }, ctxAt(now)).state;
    const later = reduce(JSON.parse(JSON.stringify(resumed)) as typeof resumed, { type: 'Tick' }, ctxAt(now + 56_000));
    expect(later.effects.some(e => e.type === 'cancelRemote')).toBe(true);   // 5 s + 56 s > 60 s
    const sooner = reduce(JSON.parse(JSON.stringify(resumed)) as typeof resumed, { type: 'Tick' }, ctxAt(now + 50_000));
    expect(sooner.effects.some(e => e.type === 'cancelRemote')).toBe(false);
  });

  it('11 resume_poll opens a new timeout window; startedAt is untouched', async () => {
    const r = make(new Script().latency({}, 1e7).cancelSupported(false));
    r.start();
    await r.runToRest();                                               // → indeterminate (JOB_TIMEOUT), no cancel support
    const started = r.job('p0v1').startedAt;
    const accepted = r.job('p0v1').acceptedAt;
    r.dispatch({ type: 'ResolveIndeterminate', jobId: r.job('p0v1').id, action: 'resume_poll' });
    expect(r.job('p0v1')).toMatchObject({ startedAt: started, acceptedAt: accepted, remoteActiveMs: 0, remoteClockSince: r.clock.now(), status: 'running' });
  });

  it('12 poll-phase AUTH_EXPIRED while the batch is paused: rescheduled by minPollIntervalMs, not counted, no same-instant loop [U-6]', async () => {
    const r = make(new Script().latency({}, 1e7).sessionLoss(T0 + 2000, T0 + 10 * MIN));
    r.start();
    await r.advance(1000);
    r.dispatch({ type: 'UserPause' });                                 // a paused batch cannot enter paused_system
    await r.advance(60_000);
    expect(r.state.batch.status).toBe('paused');
    expect(r.job('p0v1').pollFailures).toBe(0);
    const polls = r.remote.callsOf('poll').map(c => c.at);
    expect(polls.length).toBeGreaterThan(1);
    for (let i = 1; i < polls.length; i++) expect(polls[i]! - polls[i - 1]!).toBeGreaterThanOrEqual(1000);
    expect(polls.length).toBeLessThanOrEqual(61);
    r.assertHealthy();
  });
});
