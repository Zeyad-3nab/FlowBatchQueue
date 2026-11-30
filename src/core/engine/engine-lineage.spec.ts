/**
 * AD-1 / AD-2 / AD-7: one key rule (Rule K), unresolved submissions, acknowledgement, Stop during submit.
 * Regression for audit finding B1 (a later rejection must never erase uncertainty about an earlier submission).
 */
import { describe, expect, it } from 'vitest';
import { EngineRunner } from '../../test/engine-runner';
import { Script } from '../../adapters/mock/script';

const same = { maxConcurrent: 1, minStaggerMs: 0 };
const idem = { onUnknownAcceptance: 'retry_same_key' as const };
const make = (prompts: string, o: Partial<Parameters<typeof EngineRunner.create>[0]> = {}) => EngineRunner.create({ prompts, scheduling: same, ...o });
const seqs = (r: EngineRunner, jobKey = 'p0v1') => r.submitCalls.filter(c => r.state.jobs[c.jobId]!.key === jobKey).map(c => c.key.split(':')[2] as string);
const KEY = 'batch_test:p0v1:s1';

describe('B1 regression and T4r (AD-1/AD-2)', () => {
  it('AT-AMB-21 idempotent: unknown call, then a definitive RATE_LIMITED for the same-key retry → the SAME key keeps being used; exactly one remote job', async () => {
    const script = new Script().idempotent(true).dropAfterAccept({ key: 'p0v1' }, [1]).failOn({ key: 'p0v1' }, 2, 'RATE_LIMITED', { acceptance: 'not_accepted' });
    const r = make('a', { script, retry: idem });
    r.start();
    await r.runToRest();
    expect(r.job('p0v1').status).toBe('succeeded');
    expect(seqs(r)).toEqual(['s1', 's1', 's1']);                       // before the fix the third call used s2 → two remote jobs
    expect(r.remote.createdWorkByKey).toEqual({ [KEY]: 1 });
    expect(r.remote.jobs.size).toBe(1);
    expect(r.lineageViolations()).toEqual([]);
    expect(r.keyReuseViolations()).toEqual([]);
  });

  it('AT-AMB-22 a non-retryable rejection while a submission is unresolved → indeterminate (never failed); uncertain retained; dismiss then manual retry mints a new key [U-8]', async () => {
    const script = new Script().idempotent(true).dropAfterAccept({ key: 'p0v1' }, [1]).failOn({ key: 'p0v1' }, 2, 'INVALID_REQUEST', { acceptance: 'not_accepted' });
    const r = make('a', { script, retry: idem });
    r.start();
    await r.runToRest();
    const j = r.job('p0v1');
    expect(j).toMatchObject({ status: 'indeterminate', lastError: { code: 'INVALID_REQUEST' }, uncertain: { phase: 'submit', submissionSeq: 1, cause: { code: 'TRANSIENT' } } });
    expect(r.submitCalls).toHaveLength(2);
    expect(r.state.batch).toMatchObject({ status: 'paused_system', pauseReason: 'NEEDS_ATTENTION' });
    r.dispatch({ type: 'ResolveIndeterminate', jobId: j.id, action: 'dismiss' });
    expect(r.job('p0v1')).toMatchObject({ status: 'failed', lastError: { code: 'USER_DISMISSED' } });
    expect(r.job('p0v1').uncertain).toBeUndefined();                   // dismissal is a conclusive resolution
    r.dispatch({ type: 'UserRetryJob', jobId: j.id });
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(seqs(r)).toEqual(['s1', 's1', 's2']);
  });

  it('AT-AMB-25 worker killed during submit: the unresolved submission survives recovery; a later definitive rejection does not mint a new key', async () => {
    const script = new Script().idempotent(true).timeoutAfterAccept({ key: 'p0v1' }, [1]).failOn({ key: 'p0v1' }, 2, 'RATE_LIMITED', { acceptance: 'not_accepted' });
    const r = make('a', { script, retry: idem });
    r.start();
    await r.advance(100);                                             // call 1 in flight, dispatch marker committed
    r.kill();
    await r.world.clock.advance(100_000);                             // lease expired, nobody ticked
    r.dispatch({ type: 'Tick' });                                     // reclaim → T4u (same key) → call 2 → RATE_LIMITED (not_accepted) → T4r
    await r.runToRest();
    expect(r.job('p0v1').status).toBe('succeeded');
    expect(seqs(r)).toEqual(['s1', 's1', 's1']);
    expect(r.remote.createdWorkByKey).toEqual({ [KEY]: 1 });
    expect(r.lineageViolations()).toEqual([]);
  });

  it('a second unknown outcome inside the same lineage keeps the ORIGINAL uncertainty record (cause, time, seq)', async () => {
    const script = new Script().idempotent(true).dropAfterAccept({ key: 'p0v1' }, [1, 2]).latency({}, 60_000);
    const r = make('a', { script, retry: idem });
    r.start();
    await r.advance(100);
    const first = r.job('p0v1').uncertain!;
    expect(first).toMatchObject({ phase: 'submit', submissionSeq: 1 });
    await r.advance(2900);                                            // call 2 (same key, after the ≈2 s backoff) is also lost → still unresolved, not re-recorded
    const second = r.job('p0v1');
    expect(second.attempts).toBeGreaterThanOrEqual(2);
    expect(second.uncertain).toEqual(first);
    expect(r.remote.createdWorkByKey).toEqual({ [KEY]: 1 });
  });

  it('AT-AMB-28 acceptance of any call in the lineage clears uncertain; the job then behaves normally', async () => {
    const script = new Script().idempotent(true).dropAfterAccept({ key: 'p0v1' }, [1]).latency({}, 60_000);
    const r = make('a', { script, retry: idem });
    r.start();
    await r.advance(8000);                                            // call 2 accepted (same key returns the same remote job)
    expect(r.job('p0v1').remoteRef).toBeDefined();
    expect(r.job('p0v1').uncertain).toBeUndefined();
    expect(r.remote.createdWorkByKey).toEqual({ [KEY]: 1 });
    await r.runToRest();
    expect(r.job('p0v1').status).toBe('succeeded');
  });
});

describe('acknowledged resolution of indeterminate jobs (AD-2, U-7)', () => {
  it('AT-AMB-23 non-idempotent: retry needs the acknowledgement; same key; a rejection after it gives indeterminate again; dismiss closes; retry then uses a new key', async () => {
    const script = new Script().dropAfterAccept({ key: 'p0v1' }, [1]).failOn({ key: 'p0v1' }, 2, 'TRANSIENT', { acceptance: 'not_accepted' });
    const r = make('a', { script });
    r.start();
    await r.runToRest();
    const id = r.job('p0v1').id;
    expect(r.job('p0v1').status).toBe('indeterminate');
    // without the acknowledgement nothing happens (journaled)
    const before = r.state;
    const res = r.dispatch({ type: 'ResolveIndeterminate', jobId: id, action: 'retry' });
    expect(r.state).toBe(before);
    expect(res.changes).toMatchObject([{ entity: 'journal', type: 'invalid_event', data: { why: 'ack_required' } }]);
    expect(r.submitCalls).toHaveLength(1);
    // with it: new retry cycle, SAME key, uncertainty retained
    r.dispatch({ type: 'ResolveIndeterminate', jobId: id, action: 'retry', acknowledgeDuplicateRisk: true });
    expect(r.job('p0v1')).toMatchObject({ status: 'pending', attempts: 0, keyReuse: true, uncertain: { submissionSeq: 1 } });
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(seqs(r)).toEqual(['s1', 's1']);
    expect(r.job('p0v1').status).toBe('indeterminate');               // the definitive rejection of the resend did not erase the first call's uncertainty
    expect(r.job('p0v1').uncertain).toMatchObject({ submissionSeq: 1 });
    r.dispatch({ type: 'ResolveIndeterminate', jobId: id, action: 'dismiss' });
    r.dispatch({ type: 'UserRetryJob', jobId: id });
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(seqs(r)).toEqual(['s1', 's1', 's2']);
    expect(r.job('p0v1').status).toBe('succeeded');
  });

  it('AT-AMB-24 poll-phase indeterminate: retry needs the acknowledgement and mints a NEW key; resume_poll needs none and submits nothing', async () => {
    const mk = () => make('a', { script: new Script().latency({}, 10_000_000).cancelSupported(false), scheduling: { ...same, jobTimeoutMs: 30_000 } });
    const a = mk(); a.start(); await a.runToRest();
    expect(a.job('p0v1')).toMatchObject({ status: 'indeterminate', uncertain: { phase: 'poll', hadRemoteRef: true } });
    const s = a.state;
    a.dispatch({ type: 'ResolveIndeterminate', jobId: a.job('p0v1').id, action: 'retry' });
    expect(a.state).toBe(s);                                          // ack required even for idempotent adapters: a second remote job is created
    a.dispatch({ type: 'ResolveIndeterminate', jobId: a.job('p0v1').id, action: 'retry', acknowledgeDuplicateRisk: true });
    expect(a.job('p0v1')).toMatchObject({ status: 'pending', attempts: 0, keyReuse: false });
    expect(a.job('p0v1').uncertain).toBeUndefined();
    expect(a.job('p0v1').acceptedAt).toBeUndefined();
    a.dispatch({ type: 'Tick' });
    await a.advance(100);
    expect(seqs(a)).toEqual(['s1', 's2']);
    const b = mk(); b.start(); await b.runToRest();
    b.dispatch({ type: 'ResolveIndeterminate', jobId: b.job('p0v1').id, action: 'resume_poll' });   // no acknowledgement needed
    expect(b.job('p0v1').status).toBe('running');
    expect(b.submitCalls).toHaveLength(1);
  });

  it('idempotent adapter, submit-phase uncertainty: retry needs no acknowledgement and keeps the key', async () => {
    const r = make('a', { script: new Script().idempotent(true).dropAfterAccept({ key: 'p0v1' }, [1]) });   // default policy → indeterminate
    r.start();
    await r.runToRest();
    r.dispatch({ type: 'ResolveIndeterminate', jobId: r.job('p0v1').id, action: 'retry' });
    expect(r.job('p0v1')).toMatchObject({ status: 'pending', keyReuse: true, attempts: 0 });
  });
});

describe('pause requeue and Rule K (AD-1)', () => {
  it('AT-AMB-26 / AT-IDEM-11 AUTH_EXPIRED requeue: clean lineage → NEW key and budget refunded; history keeps the call', async () => {
    const r = make('a', { script: new Script().failOn({ key: 'p0v1' }, 1, 'AUTH_EXPIRED') });
    r.start();
    await r.advance(100);
    expect(r.job('p0v1')).toMatchObject({ status: 'pending', attempts: 0, keyReuse: false, launchCount: 1, dispatchCount: 1 });
    r.dispatch({ type: 'SessionRestored' });
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(seqs(r)).toEqual(['s1', 's2']);
    expect(r.job('p0v1')).toMatchObject({ launchCount: 2, dispatchCount: 2, attempts: 1 });
  });

  it('AT-AMB-26 AUTH_EXPIRED requeue with an UNRESOLVED submission keeps the key', async () => {
    const script = new Script().idempotent(true).dropAfterAccept({ key: 'p0v1' }, [1]).failOn({ key: 'p0v1' }, 2, 'AUTH_EXPIRED');
    const r = make('a', { script, retry: idem });
    r.start();
    await r.advance(10_000);
    expect(r.job('p0v1')).toMatchObject({ status: 'pending', keyReuse: true, uncertain: { submissionSeq: 1 } });
    expect(r.state.batch.pauseReason).toBe('NEEDS_SESSION');
    r.dispatch({ type: 'SessionRestored' });
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(seqs(r)).toEqual(['s1', 's1', 's1']);
    expect(r.remote.createdWorkByKey).toEqual({ [KEY]: 1 });
  });
});

describe('AT-AMB-20 Stop during a dispatched submit with unknown acceptance (AD-7)', () => {
  const stopDuringSubmit = async (script: Script, retry: NonNullable<Parameters<typeof EngineRunner.create>[0]['retry']> | undefined) => {
    const r = make('a', { script, ...(retry ? { retry } : {}) });
    r.start();
    await r.advance(100);
    r.dispatch({ type: 'UserStop' });
    await r.advance(100);
    return r;
  };
  it('idempotent + retry_same_key → stop-held pending, same key on Resume', async () => {
    const r = await stopDuringSubmit(new Script().idempotent(true).cancelDuringSubmit({ key: 'p0v1' }, { accepted: true }), idem);
    expect(r.job('p0v1')).toMatchObject({ status: 'pending', keyReuse: true });
    expect(r.state.batch.status).toBe('stopped');
  });
  it('idempotent adapter with the DEFAULT policy (indeterminate) → indeterminate; the policy is not changed silently', async () => {
    const r = await stopDuringSubmit(new Script().idempotent(true).cancelDuringSubmit({ key: 'p0v1' }, { accepted: true }), undefined);
    expect(r.job('p0v1').status).toBe('indeterminate');
    expect(r.state.batch.config.retry.onUnknownAcceptance).toBe('indeterminate');
  });
  it('non-idempotent → indeterminate, no cancelProof', async () => {
    const r = await stopDuringSubmit(new Script().cancelDuringSubmit({ key: 'p0v1' }, { accepted: true }), undefined);
    expect(r.job('p0v1')).toMatchObject({ status: 'indeterminate' });
    expect(r.job('p0v1').cancelProof).toBeUndefined();
  });
  it('idempotent + retry_same_key but the budget is exhausted → indeterminate', async () => {
    const r = await stopDuringSubmit(new Script().idempotent(true).cancelDuringSubmit({ key: 'p0v1' }, { accepted: true }), { ...idem, maxAttempts: 1 });
    expect(r.job('p0v1').status).toBe('indeterminate');
  });
});

describe('AT-IDEM-10 every row of the Rule K table', () => {
  const T = (r: EngineRunner) => r.runToRest();
  const cases: [string, () => Promise<string[]>, string[]][] = [
    ['T4 proven rejection, clean lineage → new key', async () => { const r = make('a', { script: new Script().failOn({ key: 'p0v1' }, 1, 'TRANSIENT') }); r.start(); await T(r); return seqs(r); }, ['s1', 's2']],
    ['T4u unknown, idempotent → same key', async () => { const r = make('a', { script: new Script().idempotent(true).dropAfterAccept({ key: 'p0v1' }, [1]), retry: idem }); r.start(); await T(r); return seqs(r); }, ['s1', 's1']],
    ['T4r rejection while unresolved → same key', async () => { const r = make('a', { script: new Script().idempotent(true).dropAfterAccept({ key: 'p0v1' }, [1]).failOn({ key: 'p0v1' }, 2, 'TRANSIENT', { acceptance: 'not_accepted' }), retry: idem }); r.start(); await T(r); return seqs(r); }, ['s1', 's1', 's1']],
    ['pause requeue, clean → new key', async () => { const r = make('a', { script: new Script().failOn({ key: 'p0v1' }, 1, 'ABUSE_BLOCK') }); r.start(); await r.advance(100); r.dispatch({ type: 'UserResume' }); r.dispatch({ type: 'Tick' }); await T(r); return seqs(r); }, ['s1', 's2']],
    ['T10 manual retry → new key', async () => { const r = make('a', { retry: { maxAttempts: 1 }, script: new Script().rejectBeforeSend({ key: 'p0v1' }, 'INVALID_REQUEST', [1]) }); r.start(); await T(r); r.dispatch({ type: 'UserRetryJob', jobId: r.job('p0v1').id }); r.dispatch({ type: 'Tick' }); await T(r); return seqs(r); }, ['s1', 's2']],
    ['T11 resume of a cancelled job → new key', async () => { const r = make('a', { script: new Script().latency({}, 100_000) }); r.start(); await r.advance(7000); r.dispatch({ type: 'UserStop' }); await r.advance(100); r.dispatch({ type: 'UserResume' }); r.dispatch({ type: 'Tick' }); await r.advance(100); return seqs(r); }, ['s1', 's2']],
    ['T12a submit-phase, acknowledged → same key', async () => { const r = make('a', { script: new Script().dropAfterAccept({ key: 'p0v1' }, [1]) }); r.start(); await T(r); r.dispatch({ type: 'ResolveIndeterminate', jobId: r.job('p0v1').id, action: 'retry', acknowledgeDuplicateRisk: true }); r.dispatch({ type: 'Tick' }); await T(r); return seqs(r); }, ['s1', 's1']],
    ['T12a poll-phase, acknowledged → new key', async () => { const r = make('a', { script: new Script().latency({}, 10_000_000).cancelSupported(false), scheduling: { ...same, jobTimeoutMs: 30_000 } }); r.start(); await T(r); r.dispatch({ type: 'ResolveIndeterminate', jobId: r.job('p0v1').id, action: 'retry', acknowledgeDuplicateRisk: true }); r.dispatch({ type: 'Tick' }); await r.advance(100); return seqs(r); }, ['s1', 's2']],
    ['T6a launch that never dispatched → same key (no call was made before)', async () => { const r = make('a'); r.holdLaunches = true; r.dispatch({ type: 'StartBatch' }); r.dispatch({ type: 'Tick' }); await r.advance(95_000); r.holdLaunches = false; r.dispatch({ type: 'Tick' }); await T(r); return seqs(r); }, ['s1']],
    ['UserRegenerate → own key space', async () => { const r = make('a'); r.start(); await T(r); r.dispatch({ type: 'UserRegenerate', jobId: r.job('p0v1').id }); r.dispatch({ type: 'Tick' }); await T(r); return seqs(r, 'p0v2'); }, ['s1']],
  ];
  for (const [name, run, expected] of cases) it(name, async () => { expect(await run()).toEqual(expected); });
});
