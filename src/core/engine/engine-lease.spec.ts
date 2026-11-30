import { describe, expect, it } from 'vitest';
import { EngineRunner } from '../../test/engine-runner';
import { Script } from '../../adapters/mock/script';
import type { LeaseToken } from '../types';

const same = { maxConcurrent: 1, minStaggerMs: 0 };
const make = (prompts: string, o: Partial<Parameters<typeof EngineRunner.create>[0]> = {}) =>
  EngineRunner.create({ prompts, scheduling: same, ...o });
const T0 = 1_700_000_000_000;

describe('AT-LEASE lease and poll scheduling', () => {
  it('01 pollAfterMs (300 000) > leaseTtlMs (90 000): no reclaim during the wait; first poll at nextPollAt; job completes', async () => {
    const r = make('a', { script: new Script().latency({}, 310_000).pollAfter({}, 300_000) });
    r.start();
    await r.advance(1);
    const accepted = r.job('p0v1');
    expect(accepted.nextPollAt! - r.clock.now()).toBeGreaterThanOrEqual(299_000);
    await r.advance(250_000);
    expect(r.job('p0v1')).toMatchObject({ status: 'running', orphanRecoveries: 0 });
    expect(r.job('p0v1').lease).toBeUndefined();
    expect(r.remote.callsOf('poll')).toHaveLength(0);
    await r.runToRest(2_000_000);
    expect(r.job('p0v1')).toMatchObject({ status: 'succeeded', orphanRecoveries: 0 });
    expect(r.submitCalls).toHaveLength(1);
    const firstPoll = r.remote.callsOf('poll')[0]!.at;
    expect(firstPoll - accepted.updatedAt).toBeGreaterThanOrEqual(300_000);
    expect(firstPoll - accepted.updatedAt).toBeLessThan(300_000 + 1100);
  });

  it('02 pollAfterMs above maxPollIntervalMs is clamped to 300 000', async () => {
    const r = make('a', { script: new Script().latency({}, 10_000_000).pollAfter({}, 3_600_000) });
    r.start();
    await r.advance(1);
    const j = r.job('p0v1');
    expect(j.nextPollAt! - j.updatedAt).toBe(300_000);
  });

  it('03 pollAfterMs below minPollIntervalMs is clamped to 1 000', async () => {
    const r = make('a', { script: new Script().latency({}, 10_000_000).pollAfter({}, 10) });
    r.start();
    await r.advance(1);
    const j = r.job('p0v1');
    expect(j.nextPollAt! - j.updatedAt).toBe(1000);
  });

  it('04 worker killed during a long wait and restarted: not reclaimed; polled at nextPollAt', async () => {
    const r = make('a', { script: new Script().latency({}, 200_000).pollAfter({}, 150_000) });
    r.start();
    await r.advance(10_000);
    r.kill();
    await r.world.clock.advance(400_000);                                  // browser asleep far beyond the lease TTL
    r.dispatch({ type: 'Tick' });
    expect(r.job('p0v1').orphanRecoveries).toBe(0);
    expect(r.job('p0v1').lease?.step).toBe('poll');                       // polled immediately: nextPollAt long past
    await r.runToRest(2_000_000);
    expect(r.job('p0v1')).toMatchObject({ status: 'succeeded', orphanRecoveries: 0 });
    expect(r.submitCalls).toHaveLength(1);
  });

  it('05 lease expiry during an ACTIVE poll step (hung poll) → reclaimed (T6p), poll re-issued, no resubmit, pollFailures+1', async () => {
    const r = make('a', { script: new Script().latency({}, 1000).hang({ key: 'p0v1' }, 'poll') });
    r.start();
    await r.advance(7000);
    const hung = r.job('p0v1').lease!;
    expect(hung.step).toBe('poll');
    await r.advance(95_000);                                                // TTL 90 s elapsed; the wake tick reclaims
    const j = r.job('p0v1');
    expect(j.pollFailures).toBeGreaterThanOrEqual(1);
    expect(j.orphanRecoveries).toBe(0);                                     // poll reclaims do not count as orphans
    expect(r.submitCalls).toHaveLength(1);
    expect(j.lease === undefined || j.lease.token !== hung.token).toBe(true);
  });

  it('06 every step gets a new token; an event with the previous step’s token is ignored', async () => {
    const r = make('a', { script: new Script().latency({}, 30_000) });
    r.start();
    const submitToken = r.job('p0v1').lease!.token;
    await r.advance(7000);                                                  // accepted, first poll done
    const polls = r.log.filter(l => l.effects.some(e => e.type === 'launch' && e.step === 'poll'));
    expect(polls.length).toBeGreaterThanOrEqual(1);
    const pollToken = (polls[0]!.effects.find(e => e.type === 'launch') as { token: LeaseToken }).token;
    expect(pollToken).not.toBe(submitToken);
    const before = r.state;
    const res = r.dispatch({ type: 'JobSucceeded', jobId: r.job('p0v1').id, token: submitToken, result: { outputs: [{ id: 'o' as never, kind: 'image', mime: 'image/png', mediaRef: 'mock://asset/x' }], completedAt: 0 } });
    expect(r.state).toBe(before);
    expect(res.changes).toMatchObject([{ entity: 'journal', type: 'stale_event' }]);
  });

  it('07 waiting jobs occupy slots (3 waiting ⇒ 4th not launched); poll steps do not consume stagger', async () => {
    const r = make('a\n\nb\n\nc\n\nd', { script: new Script().latency({}, 100_000), scheduling: { maxConcurrent: 3, minStaggerMs: 10_000 } });
    r.start();
    await r.advance(25_000);
    expect(r.state.batch.counts.running).toBe(3);
    expect(r.job('p3v1').status).toBe('pending');
    const launches = r.remote.launchTimes;
    expect(launches[1]! - launches[0]!).toBeGreaterThanOrEqual(10_000);
    // polls ran at 5 s cadence between the staggered launches
    const polls = r.remote.callsOf('poll').map(c => c.at);
    expect(polls.some(t => t > launches[0]! && t < launches[1]!)).toBe(true);
  });

  it('09 no stuck batch: a batch whose only activity is waiting jobs has a wake at the earliest nextPollAt', async () => {
    const r = make('a\n\nb', { script: new Script().latency({}, 100_000), scheduling: { maxConcurrent: 2, minStaggerMs: 0 } });
    r.start();
    await r.advance(1);
    const res = r.dispatch({ type: 'Tick' });
    const wake = res.effects.find(e => e.type === 'wake') as { at: number } | undefined;
    const min = Math.min(...Object.values(r.state.jobs).map(j => j.nextPollAt!));
    expect(wake?.at).toBe(min);
  });

  it('10 jobTimeoutMs enforced for a waiting job with no lease → T14 (cancel unsupported → indeterminate; supported → failed JOB_TIMEOUT)', async () => {
    const a = make('a', { script: new Script().latency({}, 10_000_000).cancelSupported(false), scheduling: { ...same, jobTimeoutMs: 40_000 } });
    a.start(); await a.runToRest();
    expect(a.job('p0v1')).toMatchObject({ status: 'indeterminate', lastError: { code: 'JOB_TIMEOUT' } });
    const b = make('a', { script: new Script().latency({}, 10_000_000).cancelSupported(true), scheduling: { ...same, jobTimeoutMs: 40_000 } });
    b.start(); await b.runUntil(s => Object.values(s.jobs).every(j => j.status === 'failed'));
    expect(b.job('p0v1')).toMatchObject({ status: 'failed', lastError: { code: 'JOB_TIMEOUT' } });
    expect(b.remote.callsOf('cancel')).toHaveLength(1);
  });

  it('11 a late result from a slow-but-alive worker whose lease expired but was NOT reclaimed is accepted', async () => {
    const r = make('a', { script: new Script().latency({}, 10_000_000) });
    r.holdLaunches = true;
    r.dispatch({ type: 'StartBatch' });
    r.dispatch({ type: 'Tick' });
    const lease = r.job('p0v1').lease!;
    r.dispatch({ type: 'StepStarted', jobId: r.job('p0v1').id, token: lease.token, step: 'submit' });
    r.kill();                                                               // no ticks will run
    await r.world.clock.advance(200_000);
    expect(lease.expiresAt).toBeLessThan(r.clock.now());
    r.dispatch({ type: 'JobSucceeded', jobId: r.job('p0v1').id, token: lease.token, result: { outputs: [{ id: 'o' as never, kind: 'image', mime: 'image/png', mediaRef: 'mock://asset/late' }], completedAt: 0 } });
    expect(r.job('p0v1')).toMatchObject({ status: 'succeeded', orphanRecoveries: 0 });
  });
});

describe('AT-SW engine-level lease behaviour', () => {
  it('08 an unexpired lease is not reclaimed at TTL−1 ms and is reclaimed at TTL+1 ms (strict expiry)', async () => {
    const r = make('a');
    r.holdLaunches = true;
    r.dispatch({ type: 'StartBatch' });
    r.dispatch({ type: 'Tick' });
    const lease = r.job('p0v1').lease!;
    expect(lease.expiresAt).toBe(T0 + 90_000);
    r.kill();
    await r.world.clock.advance(89_999);
    r.dispatch({ type: 'Tick' });
    expect(r.job('p0v1').lease!.token).toBe(lease.token);
    await r.world.clock.advance(1);                                         // exactly at expiry: still alive
    r.dispatch({ type: 'Tick' });
    expect(r.job('p0v1').lease!.token).toBe(lease.token);
    await r.world.clock.advance(1);                                         // TTL + 1
    r.dispatch({ type: 'Tick' });
    expect(r.job('p0v1').orphanRecoveries).toBe(1);
    expect(r.job('p0v1').lease!.token).not.toBe(lease.token);
  });

  it('09 a stale worker (old token) reporting after a reclaim is ignored and journaled; the new attempt stands', async () => {
    const r = make('a', { script: new Script().timeoutAfterAccept({ key: 'p0v1' }).idempotent(true), retry: { onUnknownAcceptance: 'retry_same_key' } });
    r.start();
    await r.advance(100);
    const old = r.job('p0v1').lease!.token;
    r.kill();
    await r.world.clock.advance(100_000);
    r.dispatch({ type: 'Tick' });                                           // reclaim → T4u → relaunch (new epoch)
    await r.advance(100);
    expect(r.job('p0v1').lease?.token).not.toBe(old);
    const res = r.dispatch({ type: 'JobFailed', jobId: r.job('p0v1').id, token: old, phase: 'submit', error: { code: 'TRANSIENT', message: 'late', acceptance: 'unknown' } });
    expect(res.changes).toMatchObject([{ entity: 'journal', type: 'stale_event' }]);
    await r.runToRest();
    expect(r.job('p0v1').status).toBe('succeeded');
  });

  it('03 kill after JobAccepted committed: after restart the next tick polls; submit count stays 1', async () => {
    const r = make('a', { script: new Script().latency({}, 20_000) });
    r.start();
    await r.advance(1);
    expect(r.job('p0v1').remoteRef).toBeDefined();
    r.kill();
    await r.world.clock.advance(30_000);
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(r.job('p0v1').status).toBe('succeeded');
    expect(r.remote.submitCountByKey['batch_test:p0v1:s1']).toBe(1);
  });

  it('01b kill after the dispatch marker, non-idempotent → after lease expiry the job is indeterminate; batch pauses NEEDS_ATTENTION', async () => {
    const r = make('a', { script: new Script().timeoutAfterAccept({ key: 'p0v1' }) });
    r.start();
    await r.advance(100);
    r.kill();
    await r.world.clock.advance(100_000);
    r.dispatch({ type: 'Tick' });
    expect(r.job('p0v1').status).toBe('indeterminate');
    expect(r.state.batch).toMatchObject({ status: 'paused_system', pauseReason: 'NEEDS_ATTENTION' });
  });

  it('02 kill after the dispatch marker, idempotent + retry_same_key → relaunched with the SAME key; one remote job', async () => {
    const r = make('a', { script: new Script().idempotent(true).timeoutAfterAccept({ key: 'p0v1' }), retry: { onUnknownAcceptance: 'retry_same_key' } });
    r.start();
    await r.advance(100);
    r.kill();
    await r.world.clock.advance(100_000);
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(r.job('p0v1').status).toBe('succeeded');
    expect(r.submitCalls.map(c => c.key)).toEqual(['batch_test:p0v1:s1', 'batch_test:p0v1:s1']);
    expect(r.remote.createdWorkByKey['batch_test:p0v1:s1']).toBe(1);
  });

  it('05 kill during backoff: the next tick relaunches after notBefore', async () => {
    const r = make('a', { script: new Script().failOn({ key: 'p0v1' }, 1, 'TRANSIENT') });
    r.start();
    await r.advance(100);
    expect(r.job('p0v1').status).toBe('pending');
    r.kill();
    r.dispatch({ type: 'Tick' });                                           // too early: notBefore in the future
    expect(r.job('p0v1').status).toBe('pending');
    await r.world.clock.advance(5000);
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(r.job('p0v1').status).toBe('succeeded');
  });

  it('12 NO_SESSION after restart → paused_system(NEEDS_SESSION); session returns → auto-resume', async () => {
    const r = make('a', { script: new Script().sessionLoss(T0, T0 + 30_000) });
    r.start();
    await r.advance(100);
    expect(r.state.batch.pauseReason).toBe('NEEDS_SESSION');
    await r.world.clock.advance(60_000);
    r.dispatch({ type: 'SessionRestored' });
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(r.state.batch.outcome).toBe('success');
  });

  it('14 storage full while finalizing an ASYNC result: remoteRef survives, polling is suspended, then the result is fetched again; submit count stays 1', async () => {
    const r = make('a', { script: new Script().latency({}, 3000) });
    r.start();
    await r.advance(1);
    expect(r.job('p0v1').remoteRef).toBeDefined();
    r.holdLaunches = true;                                      // we play the worker by hand
    await r.advance(5000);                                      // nextPollAt reached: the tick leases a poll step
    const lease = r.job('p0v1').lease!;
    expect(lease.step).toBe('poll');
    r.dispatch({ type: 'JobFailed', jobId: r.job('p0v1').id, token: lease.token, phase: 'finalize', error: { code: 'UNKNOWN', message: 'quota exceeded' } });
    r.dispatch({ type: 'StorageFull' });
    expect(r.job('p0v1')).toMatchObject({ status: 'running', phase: 'polling' });
    expect(r.job('p0v1').lease).toBeUndefined();
    expect(r.state.batch).toMatchObject({ status: 'paused_system', pauseReason: 'STORAGE_FULL' });
    const polls = r.remote.callsOf('poll').length;
    await r.advance(60_000);
    expect(r.remote.callsOf('poll')).toHaveLength(polls);       // no polling while storage is full
    r.holdLaunches = false;
    r.dispatch({ type: 'UserResume' });
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(r.job('p0v1').status).toBe('succeeded');
    expect(r.submitCalls).toHaveLength(1);
  });

  it('14b storage full while finalizing a SYNCHRONOUS result (no remoteRef): indeterminate, never failed or silently lost', () => {
    const s = make('a');
    s.start();
    const sj = s.job('p0v1');
    s.dispatch({ type: 'JobFailed', jobId: sj.id, token: sj.lease!.token, phase: 'finalize', error: { code: 'UNKNOWN', message: 'quota exceeded' } });
    expect(s.job('p0v1')).toMatchObject({ status: 'indeterminate', uncertain: { phase: 'submit', hadRemoteRef: false } });
  });
});
