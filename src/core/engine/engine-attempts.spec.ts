/** AD-5: actual submission history is never hidden; a separate retry-cycle budget; stable timestamp meanings. */
import { describe, expect, it } from 'vitest';
import { EngineRunner } from '../../test/engine-runner';
import { Script } from '../../adapters/mock/script';

const same = { maxConcurrent: 1, minStaggerMs: 0 };
const make = (prompts: string, o: Partial<Parameters<typeof EngineRunner.create>[0]> = {}) => EngineRunner.create({ prompts, scheduling: same, ...o });
const counters = (r: EngineRunner, k = 'p0v1') => { const j = r.job(k); return { attempts: j.attempts, launchCount: j.launchCount, dispatchCount: j.dispatchCount, submissionSeq: j.submissionSeq }; };

describe('AT-ATT counters and cycles', () => {
  it('01 cancelling a running job changes none of attempts, launchCount, dispatchCount (no refund)', async () => {
    const r = make('a', { script: new Script().latency({}, 100_000) });
    r.start();
    await r.advance(7000);
    const before = counters(r);
    expect(before).toEqual({ attempts: 1, launchCount: 1, dispatchCount: 1, submissionSeq: 1 });
    r.dispatch({ type: 'UserStop' });
    await r.advance(100);
    expect(r.job('p0v1').status).toBe('cancelled');
    expect(counters(r)).toEqual(before);
  });

  it('02 Resume (T11), manual retry (T10) and T12a each reset the budget to 0 while launch/dispatch/seq only grow', async () => {
    // T11
    const a = make('a', { script: new Script().latency({}, 100_000) });
    a.start(); await a.advance(7000); a.dispatch({ type: 'UserStop' }); await a.advance(100);
    const c0 = counters(a);
    a.dispatch({ type: 'UserResume' });
    expect(a.job('p0v1')).toMatchObject({ attempts: 0, launchCount: c0.launchCount, dispatchCount: c0.dispatchCount, submissionSeq: c0.submissionSeq });
    a.dispatch({ type: 'Tick' });
    expect(counters(a)).toMatchObject({ attempts: 1, launchCount: 2, submissionSeq: 2 });
    // T10
    const b = make('a', { retry: { maxAttempts: 1 }, script: new Script().rejectBeforeSend({ key: 'p0v1' }, 'INVALID_REQUEST', [1]) });
    b.start(); await b.runToRest();
    expect(counters(b)).toMatchObject({ attempts: 1, launchCount: 1, dispatchCount: 1 });
    b.dispatch({ type: 'UserRetryJob', jobId: b.job('p0v1').id });
    expect(b.job('p0v1')).toMatchObject({ attempts: 0, launchCount: 1, dispatchCount: 1, manualRetries: 1 });
    // T12a
    const c = make('a', { script: new Script().dropAfterAccept({ key: 'p0v1' }, [1]) });
    c.start(); await c.runToRest();
    c.dispatch({ type: 'ResolveIndeterminate', jobId: c.job('p0v1').id, action: 'retry', acknowledgeDuplicateRisk: true });
    expect(c.job('p0v1')).toMatchObject({ attempts: 0, launchCount: 1, dispatchCount: 1, submissionSeq: 1 });
  });

  it('03 a launch that never dispatched: launchCount +1, dispatchCount unchanged, budget refunded; the difference is observable', async () => {
    const r = make('a');
    r.holdLaunches = true;                                             // the worker dies right after T1 every time
    r.dispatch({ type: 'StartBatch' });
    r.dispatch({ type: 'Tick' });
    expect(counters(r)).toMatchObject({ attempts: 1, launchCount: 1, dispatchCount: 0 });
    await r.advance(95_000);                                           // reclaim (T6a) and relaunch in the same Tick
    expect(counters(r)).toMatchObject({ attempts: 1, launchCount: 2, dispatchCount: 0, submissionSeq: 1 });
    r.holdLaunches = false;
    r.dispatch({ type: 'Tick' });
    await r.advance(95_000);
    r.world.clock.advance(0);
    await r.runToRest(1_000_000);
    expect(r.job('p0v1')).toMatchObject({ status: 'succeeded', dispatchCount: 1 });
    expect(r.job('p0v1').launchCount - r.job('p0v1').dispatchCount).toBeGreaterThanOrEqual(2);   // two launches never dispatched
  });

  it('04 timestamps keep one meaning: startedAt is set once; attemptStartedAt follows each launch; acceptedAt set/cleared; lastDispatchedAt is never cleared', async () => {
    const r = make('a', { retry: { maxAttempts: 1 }, script: new Script().latency({}, 20_000).failOn({ key: 'p0v1' }, 2, 'INVALID_REQUEST') });
    r.start();
    await r.advance(7000);
    const j1 = r.job('p0v1');
    expect(j1).toMatchObject({ startedAt: T(0), attemptStartedAt: T(0), acceptedAt: T(0), lastDispatchedAt: T(0) });
    await r.runToRest();                                               // succeeds at 20 s
    expect(r.job('p0v1').startedAt).toBe(T(0));
    // a second run for the same job: regenerate is a new job, so use a failed job + manual retry instead
    const f = make('a', { retry: { maxAttempts: 1 }, script: new Script().rejectBeforeSend({ key: 'p0v1' }, 'INVALID_REQUEST', [1]) });
    f.start(); await f.runToRest();
    const first = f.job('p0v1');
    expect(first.startedAt).toBeDefined();
    await f.advance(30_000);
    f.dispatch({ type: 'UserRetryJob', jobId: first.id });
    f.holdLaunches = true;
    f.dispatch({ type: 'Tick' });                                      // relaunch, marker not yet written
    const second = f.job('p0v1');
    expect(second.startedAt).toBe(first.startedAt);                    // first launch, never reset
    expect(second.attemptStartedAt).toBeGreaterThan(first.attemptStartedAt!);
    expect(second.dispatchedAt).toBeUndefined();                       // cleared at T1 (recovery depends on it)
    expect(second.lastDispatchedAt).toBe(first.lastDispatchedAt);      // never cleared
    expect(second.acceptedAt).toBeUndefined();                         // cleared when new remote work starts
  });

  it('09 pause requeue after a proven rejection refunds the BUDGET only: the call stays in the history', async () => {
    const r = make('a', { script: new Script().failOn({ key: 'p0v1' }, 1, 'QUOTA_EXHAUSTED') });
    r.start();
    await r.advance(100);
    expect(counters(r)).toMatchObject({ attempts: 0, launchCount: 1, dispatchCount: 1 });
  });

  it('STOP-13 (AT-STOP-13) regression: a job cancelled at attempts == maxAttempts can be resumed and run again within the budget', async () => {
    const r = make('a', { retry: { maxAttempts: 1 }, script: new Script().latency({}, 100_000) });
    r.start();
    await r.advance(7000);
    expect(r.job('p0v1').attempts).toBe(1);
    r.dispatch({ type: 'UserStop' });
    await r.advance(100);
    r.dispatch({ type: 'UserResume' });
    r.dispatch({ type: 'Tick' });                                      // used to violate invariant 6 (attempts 2 > 1)
    expect(counters(r)).toEqual({ attempts: 1, launchCount: 2, dispatchCount: 2, submissionSeq: 2 });
    r.assertHealthy();
    expect(r.world.invariants()).toEqual([]);
  });
});

/** t0 + ms of the default fake clock. */
function T(ms: number): number { return 1_700_000_000_000 + ms; }
