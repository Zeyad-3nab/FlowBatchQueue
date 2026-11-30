import { describe, expect, it } from 'vitest';
import { EngineRunner } from '../../test/engine-runner';
import { Script } from '../../adapters/mock/script';
import { classifySubmitError } from './classify';

const same = { maxConcurrent: 1, minStaggerMs: 0 };
const make = (prompts: string, o: Partial<Parameters<typeof EngineRunner.create>[0]> = {}) =>
  EngineRunner.create({ prompts, scheduling: same, ...o });
const KEY = 'batch_test:p0v1:s1';
const idemRetry = { onUnknownAcceptance: 'retry_same_key' as const };

describe('AT-AMB ambiguous submit outcomes', () => {
  it('01 dropAfterAccept, non-idempotent → indeterminate, no retry, one submit, one remote job, NEEDS_ATTENTION', async () => {
    const r = make('a', { script: new Script().dropAfterAccept({ key: 'p0v1' }) });
    r.start();
    await r.runToRest();
    expect(r.job('p0v1')).toMatchObject({ status: 'indeterminate', uncertain: { phase: 'submit', hadRemoteRef: false } });
    expect(r.submitCalls).toHaveLength(1);
    expect(r.remote.createdWorkByKey[KEY]).toBe(1);
    expect(r.state.batch).toMatchObject({ status: 'paused_system', pauseReason: 'NEEDS_ATTENTION' });
    await r.advance(10 * 60_000);
    expect(r.submitCalls).toHaveLength(1);                                   // never retried automatically
  });

  it('02 dropAfterAccept, idempotent + retry_same_key → same key after backoff, one remote job, attempts 2', async () => {
    const r = make('a', { script: new Script().idempotent(true).dropAfterAccept({ key: 'p0v1' }), retry: idemRetry });
    r.start();
    await r.runToRest();
    expect(r.job('p0v1')).toMatchObject({ status: 'succeeded', attempts: 2, submissionSeq: 1 });
    expect(r.submitCalls.map(c => c.key)).toEqual([KEY, KEY]);
    expect(r.remote.createdWorkByKey[KEY]).toBe(1);
    expect(r.submitCalls[1]!.at - r.submitCalls[0]!.at).toBeGreaterThanOrEqual(1600);
  });

  it('03 timeoutAfterAccept (callTimeoutMs abort), non-idempotent → indeterminate, not a TIMEOUT retry', async () => {
    const r = make('a', { script: new Script().timeoutAfterAccept({ key: 'p0v1' }) });
    r.start();
    await r.runToRest();
    expect(r.job('p0v1')).toMatchObject({ status: 'indeterminate', lastError: { code: 'TIMEOUT' } });
    expect(r.submitCalls).toHaveLength(1);
    expect(r.remote.createdWorkByKey[KEY]).toBe(1);
    expect(r.clock.now() - r.submitCalls[0]!.at).toBeGreaterThanOrEqual(25_000);
  });

  it('04 timeoutAfterAccept, idempotent → same-key retry, exactly one remote job', async () => {
    const r = make('a', { script: new Script().idempotent(true).timeoutAfterAccept({ key: 'p0v1' }), retry: idemRetry });
    r.start();
    await r.runToRest();
    expect(r.job('p0v1').status).toBe('succeeded');
    expect(r.submitCalls.map(c => c.key)).toEqual([KEY, KEY]);
    expect(r.remote.createdWorkByKey[KEY]).toBe(1);
  });

  it('05 connectionLossAfterAccept: non-idempotent → indeterminate; idempotent → same-key retry, one remote job', async () => {
    const a = make('a', { script: new Script().connectionLossAfterAccept({ key: 'p0v1' }) });
    a.start(); await a.runToRest();
    expect(a.job('p0v1').status).toBe('indeterminate');
    const b = make('a', { script: new Script().idempotent(true).connectionLossAfterAccept({ key: 'p0v1' }), retry: idemRetry });
    b.start(); await b.runToRest();
    expect(b.job('p0v1').status).toBe('succeeded');
    expect(b.remote.createdWorkByKey[KEY]).toBe(1);
  });

  it('06 cancel during submit (server recorded), non-idempotent → indeterminate, not cancelled, no proof', async () => {
    const r = make('a\n\nb', { script: new Script().cancelDuringSubmit({ key: 'p0v1' }, { accepted: true }) });
    r.start();
    await r.advance(100);
    r.dispatch({ type: 'UserStop' });
    await r.advance(100);
    expect(r.job('p0v1')).toMatchObject({ status: 'indeterminate' });
    expect(r.job('p0v1').cancelProof).toBeUndefined();
    expect(r.job('p1v1')).toMatchObject({ status: 'cancelled', cancelProof: 'never_launched' });
    expect(r.state.batch.status).toBe('stopped');
    expect(r.remote.createdWorkByKey[KEY]).toBe(1);
  });

  it('07 cancel during submit, adapter PROVES non-dispatch → cancelled with proof not_accepted', async () => {
    const r = make('a', { script: new Script().cancelDuringSubmit({ key: 'p0v1' }, { accepted: false, proves: true }) });
    r.start();
    await r.advance(100);
    r.dispatch({ type: 'UserStop' });
    await r.advance(100);
    expect(r.job('p0v1')).toMatchObject({ status: 'cancelled', cancelProof: 'not_accepted' });
    expect(r.state.batch.status).toBe('stopped');
    expect(r.remote.totalCreated).toBe(0);
  });

  it('08 cancel during submit, server did not record but adapter cannot prove it → indeterminate (conservative); user retry works', async () => {
    const r = make('a', { script: new Script().cancelDuringSubmit({ key: 'p0v1' }, { accepted: false, proves: false }) });
    r.start();
    await r.advance(100);
    r.dispatch({ type: 'UserStop' });
    await r.advance(100);
    expect(r.job('p0v1').status).toBe('indeterminate');
    r.dispatch({ type: 'ResolveIndeterminate', jobId: r.job('p0v1').id, action: 'retry', acknowledgeDuplicateRisk: true });
    expect(r.job('p0v1')).toMatchObject({ status: 'pending', keyReuse: true });
    r.dispatch({ type: 'UserResume' });
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(r.job('p0v1').status).toBe('succeeded');
  });

  it('09 cancel during submit, idempotent, unknown → stop-held pending with keyReuse; Resume relaunches with the same key', async () => {
    const r = make('a', { script: new Script().idempotent(true).cancelDuringSubmit({ key: 'p0v1' }, { accepted: true }), retry: idemRetry });
    r.start();
    await r.advance(100);
    r.dispatch({ type: 'UserStop' });
    await r.advance(100);
    expect(r.job('p0v1')).toMatchObject({ status: 'pending', keyReuse: true });
    expect(r.job('p0v1').uncertain).toBeDefined();
    expect(r.state.batch.status).toBe('stopped');
    await r.advance(60_000);
    expect(r.submitCalls).toHaveLength(1);                                 // held: not launched while stopped
    r.dispatch({ type: 'UserResume' });
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(r.job('p0v1').status).toBe('succeeded');
    expect(r.submitCalls.map(c => c.key)).toEqual([KEY, KEY]);
    expect(r.remote.createdWorkByKey[KEY]).toBe(1);
  });

  it('10 poll failures with a remoteRef (n=5 < maxPollFailures) do not resubmit or consume attempts; pollFailures resets', async () => {
    const r = make('a', { script: new Script().failPollTransient({ key: 'p0v1' }, 5) });
    r.start();
    await r.runToRest();
    expect(r.job('p0v1')).toMatchObject({ status: 'succeeded', attempts: 1, pollFailures: 0 });
    expect(r.submitCalls).toHaveLength(1);
    expect(r.remote.callsOf('poll').length).toBeGreaterThanOrEqual(6);
  });

  it('11 poll failures exceed maxPollFailures, cancel unsupported → indeterminate POLL_EXHAUSTED keeping remoteRef; resume_poll completes with no new submit', async () => {
    const r = make('a', { script: new Script().cancelSupported(false).failPollTransient({ key: 'p0v1' }, 4), scheduling: { ...same, maxPollFailures: 3 } });
    r.start();
    await r.runToRest();
    const j = r.job('p0v1');
    expect(j).toMatchObject({ status: 'indeterminate', lastError: { code: 'POLL_EXHAUSTED' }, uncertain: { phase: 'poll', hadRemoteRef: true } });
    expect(j.remoteRef).toBeDefined();
    r.dispatch({ type: 'ResolveIndeterminate', jobId: j.id, action: 'resume_poll' });
    expect(r.job('p0v1')).toMatchObject({ status: 'running', phase: 'polling' });
    await r.runToRest();
    expect(r.job('p0v1').status).toBe('succeeded');
    expect(r.submitCalls).toHaveLength(1);
  });

  it('12 same, supportsAbort and the cancel confirms → failed(JOB_TIMEOUT); manual retry uses a NEW key', async () => {
    const r = make('a', { script: new Script().cancelSupported(true).failPollTransient({ key: 'p0v1' }, 4), scheduling: { ...same, maxPollFailures: 3 } });
    r.start();
    await r.runUntil(s => Object.values(s.jobs).every(j => j.status === 'failed'));
    expect(r.job('p0v1')).toMatchObject({ status: 'failed', lastError: { code: 'JOB_TIMEOUT' } });
    expect(r.remote.callsOf('cancel')).toHaveLength(1);
    r.dispatch({ type: 'UserRetryJob', jobId: r.job('p0v1').id });
    r.dispatch({ type: 'Tick' });
    await r.advance(100);
    expect(r.submitCalls.map(c => c.key)).toEqual([KEY, 'batch_test:p0v1:s2']);
  });

  it('13 definitive rejection (not_accepted) on a NON-idempotent adapter → ordinary retry, new key, never indeterminate', async () => {
    const r = make('a', { script: new Script().failOn({ key: 'p0v1' }, 1, 'TRANSIENT') });
    r.start();
    await r.runToRest();
    expect(r.job('p0v1').status).toBe('succeeded');
    expect(r.submitCalls.map(c => c.key)).toEqual([KEY, 'batch_test:p0v1:s2']);
  });

  it('14 adapter bug: error without acceptance is treated as unknown → indeterminate; journal records missing_acceptance', () => {
    const r = make('a');
    r.start();
    const j = r.job('p0v1');
    const res = r.dispatch({ type: 'JobFailed', jobId: j.id, token: j.lease!.token, phase: 'submit', error: { code: 'TRANSIENT', message: 'no acceptance field' } });
    expect(r.job('p0v1').status).toBe('indeterminate');
    expect(res.changes.some(c => c.entity === 'journal' && c.type === 'missing_acceptance')).toBe(true);
  });

  it('15 a non-FlowError exception from submit → unknown → indeterminate (end to end)', async () => {
    const r = make('a');
    r.adapter.submit = async () => { throw new TypeError('boom'); };
    r.start();
    await r.runToRest();
    expect(r.job('p0v1')).toMatchObject({ status: 'indeterminate', lastError: { code: 'UNKNOWN' } });
    expect(classifySubmitError(new TypeError('x'), { dispatched: true })).toMatchObject({ error: { code: 'UNKNOWN', acceptance: 'unknown' }, nonFlowError: true });
  });

  it('16 RATE_LIMITED: not_accepted → retry honouring retryAfterMs; unknown (non-idempotent) → indeterminate', async () => {
    const a = make('a', { script: new Script().failOn({ key: 'p0v1' }, 1, 'RATE_LIMITED', { retryAfterMs: 20_000 }) });
    a.start(); await a.runToRest();
    expect(a.job('p0v1').status).toBe('succeeded');
    expect(a.submitCalls[1]!.at - a.submitCalls[0]!.at).toBeGreaterThanOrEqual(20_000);
    const b = make('a', { script: new Script().failOn({ key: 'p0v1' }, 1, 'RATE_LIMITED', { acceptance: 'unknown' }) });
    b.start(); await b.runToRest();
    expect(b.job('p0v1').status).toBe('indeterminate');
    expect(b.submitCalls).toHaveLength(1);
  });

  it('18 producer indeterminate: dependents neither blocked nor launched; NEEDS_ATTENTION once nothing else can run', async () => {
    const r = make('a #a\n\nb @a\n\nc', { script: new Script().dropAfterAccept({ key: 'p0v1' }) });
    r.start();
    await r.runToRest();
    expect(r.statuses()).toEqual({ p0v1: 'indeterminate', p1v1: 'pending', p2v1: 'succeeded' });
    expect(r.state.batch).toMatchObject({ status: 'paused_system', pauseReason: 'NEEDS_ATTENTION' });
  });

  it('19 the dispatch marker is committed before every submit call (all scenarios above use the runner check)', async () => {
    const r = make('a\n\nb\n\nc', { script: new Script().failOn({ key: 'p1v1' }, 1, 'TRANSIENT').latency({}, 2000), scheduling: { maxConcurrent: 2, minStaggerMs: 100 } });
    r.start();
    await r.runToRest();
    expect(r.submitCalls.length).toBeGreaterThanOrEqual(4);
    for (const c of r.submitCalls) { expect(c.dispatchedAt).toBeDefined(); expect(c.dispatchedAt!).toBeLessThanOrEqual(c.at); }
    r.assertHealthy();
  });
});

describe('AT-IDEM resolution and recovery keys', () => {
  it('04 ResolveIndeterminate(retry): idempotent adapter → same key, one remote job', async () => {
    const r = make('a', { script: new Script().idempotent(true).dropAfterAccept({ key: 'p0v1' }) });   // policy 'indeterminate'
    r.start();
    await r.runToRest();
    expect(r.job('p0v1').status).toBe('indeterminate');
    r.dispatch({ type: 'ResolveIndeterminate', jobId: r.job('p0v1').id, action: 'retry' });
    expect(r.job('p0v1')).toMatchObject({ status: 'pending', keyReuse: true, attempts: 0 });
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(r.job('p0v1').status).toBe('succeeded');
    expect(r.submitCalls.map(c => c.key)).toEqual([KEY, KEY]);
    expect(r.remote.createdWorkByKey[KEY]).toBe(1);
  });

  it('04b ResolveIndeterminate(retry): non-idempotent adapter → the SAME key is sent (a duplicate remote job is possible and was explicitly accepted)', async () => {
    const r = make('a', { script: new Script().dropAfterAccept({ key: 'p0v1' }) });
    r.start();
    await r.runToRest();
    r.dispatch({ type: 'ResolveIndeterminate', jobId: r.job('p0v1').id, action: 'retry', acknowledgeDuplicateRisk: true });
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(r.submitCalls.map(c => c.key)).toEqual([KEY, KEY]);
    expect(r.remote.createdWorkByKey[KEY]).toBe(2);
  });

  it('01 crash while waiting: key and submissionSeq unchanged, submit count stays 1', async () => {
    const r = make('a', { script: new Script().latency({}, 30_000) });
    r.start();
    await r.advance(7000);
    expect(r.job('p0v1').remoteRef).toBeDefined();
    r.kill();
    r.dispatch({ type: 'Tick' });                                   // restart: the next tick resumes polling
    await r.runToRest();
    expect(r.job('p0v1')).toMatchObject({ status: 'succeeded', submissionSeq: 1, idempotencyKey: KEY, orphanRecoveries: 0 });
    expect(r.submitCalls).toHaveLength(1);
  });

  it('01b crash during an active poll step: reclaimed after the lease TTL (pollFailures+1), no resubmit', async () => {
    const r = make('a', { script: new Script().latency({}, 1000).hang({ key: 'p0v1' }, 'poll') });
    r.start();
    await r.advance(7000);                                            // first poll is hanging
    const lease = r.job('p0v1').lease!;
    expect(lease.step).toBe('poll');
    r.kill();
    await r.advance(0);
    r.dispatch({ type: 'Tick' });                                   // lease not expired yet
    expect(r.job('p0v1').lease!.token).toBe(lease.token);
    r.world.clock.advance(100_000);
    await r.advance(0);
    r.dispatch({ type: 'Tick' });
    expect(r.job('p0v1').pollFailures).toBeGreaterThanOrEqual(1);
    expect(r.job('p0v1').idempotencyKey).toBe(KEY);
    expect(r.submitCalls).toHaveLength(1);
  });
});
