import { describe, expect, it } from 'vitest';
import { EngineRunner } from '../../test/engine-runner';
import { Script } from '../../adapters/mock/script';
import { backoffDelay, retryNotBefore, idempotencyKey } from './retry';
import { reduce } from './reduce';
import { validateConfig } from './config';
import { defaultBatchConfig } from './defaults';
import type { EngineContext } from '../types';

const make = (prompts: string, o: Partial<Parameters<typeof EngineRunner.create>[0]> = {}) =>
  EngineRunner.create({ prompts, scheduling: { maxConcurrent: 1, minStaggerMs: 0 }, ...o });
const keysFor = (r: EngineRunner, jobKey: string) => r.submitCalls.filter(c => r.state.jobs[c.jobId]!.key === jobKey).map(c => c.key);

describe('AT-RETRY retry limits', () => {
  it('01 TRANSIENT (not_accepted) twice then success: attempt 3, waits ≈2 s then ≈4 s, new key each time', async () => {
    const script = new Script().failOn({ key: 'p0v1' }, 1, 'TRANSIENT').failOn({ key: 'p0v1' }, 2, 'TRANSIENT');
    const r = make('a', { script });
    r.start();
    await r.runToRest();
    const j = r.job('p0v1');
    expect(j.status).toBe('succeeded');
    expect(j.attempts).toBe(3);
    const at = r.submitCalls.map(c => c.at);
    expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(1600); expect(at[1]! - at[0]!).toBeLessThanOrEqual(2400 + 30);
    expect(at[2]! - at[1]!).toBeGreaterThanOrEqual(3200); expect(at[2]! - at[1]!).toBeLessThanOrEqual(4800 + 30);
    expect(keysFor(r, 'p0v1')).toEqual(['batch_test:p0v1:s1', 'batch_test:p0v1:s2', 'batch_test:p0v1:s3']); // IDEM-02
  });

  it('02/16 TRANSIENT always, maxAttempts=3 total → failed after exactly 3 submits', async () => {
    const script = new Script().rejectBeforeSend({ key: 'p0v1' }, 'TRANSIENT');
    const r = make('a', { script });
    r.start();
    await r.runToRest();
    expect(r.job('p0v1')).toMatchObject({ status: 'failed', attempts: 3, lastError: { code: 'TRANSIENT' } });
    expect(r.submitCalls).toHaveLength(3);
  });

  it('15/10 UserRetryJob starts a new cycle: attempts reset, 3 more attempts, new keys, manualRetries=1', async () => {
    const script = new Script().rejectBeforeSend({ key: 'p0v1' }, 'TRANSIENT');
    const r = make('a', { script });
    r.start();
    await r.runToRest();
    r.dispatch({ type: 'UserRetryJob', jobId: r.job('p0v1').id });
    expect(r.job('p0v1')).toMatchObject({ status: 'pending', attempts: 0, manualRetries: 1 });
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(r.submitCalls).toHaveLength(6);
    expect(keysFor(r, 'p0v1')).toEqual([1, 2, 3, 4, 5, 6].map(n => `batch_test:p0v1:s${n}`));   // IDEM-03/07
    expect(r.job('p0v1').attempts).toBe(3);
  });

  it('03 CONTENT_POLICY → failed after 1 attempt, no retry', async () => {
    const r = make('a', { script: new Script().rejectBeforeSend({}, 'CONTENT_POLICY') });
    r.start();
    await r.runToRest();
    expect(r.job('p0v1')).toMatchObject({ status: 'failed', attempts: 1, lastError: { code: 'CONTENT_POLICY' } });
    expect(r.submitCalls).toHaveLength(1);
  });

  it('04 variant 1 CONTENT_POLICY → pending siblings fail SIBLING_POLICY_BLOCK without submits (B7)', async () => {
    const r = make('a', { config: { variantsPerPrompt: 4 }, script: new Script().rejectBeforeSend({ key: 'p0v1' }, 'CONTENT_POLICY') });
    r.start();
    await r.runToRest();
    expect(r.job('p0v1').lastError?.code).toBe('CONTENT_POLICY');
    for (const v of [2, 3, 4]) expect(r.job(`p0v${v}`)).toMatchObject({ status: 'failed', attempts: 0, lastError: { code: 'SIBLING_POLICY_BLOCK' } });
    expect(r.submitCalls).toHaveLength(1);
  });

  it('04b running siblings finish normally', async () => {
    const r = make('a', { config: { variantsPerPrompt: 3 }, scheduling: { maxConcurrent: 3, minStaggerMs: 0 }, script: new Script().rejectBeforeSend({ key: 'p0v1' }, 'CONTENT_POLICY') });
    r.start();
    await r.runToRest();
    expect(r.statuses()).toEqual({ p0v1: 'failed', p0v2: 'succeeded', p0v3: 'succeeded' });
  });

  it('05 ABUSE_BLOCK → paused_system(ABUSE_BLOCK), job back to pending, attempt not consumed, no auto-resume', async () => {
    const r = make('a\n\nb', { script: new Script().failOn({ key: 'p0v1' }, 1, 'ABUSE_BLOCK') });
    r.start();
    await r.advance(10 * 60_000);
    expect(r.state.batch).toMatchObject({ status: 'paused_system', pauseReason: 'ABUSE_BLOCK' });
    expect(r.job('p0v1')).toMatchObject({ status: 'pending', attempts: 0 });
    expect(r.submitCalls).toHaveLength(1);
    r.dispatch({ type: 'SessionRestored' });                       // unrelated reason: ignored
    expect(r.state.batch.status).toBe('paused_system');
    r.dispatch({ type: 'UserResume' });
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(r.state.batch.outcome).toBe('success');
  });

  it('06 QUOTA_EXHAUSTED → pause; user resume continues', async () => {
    const r = make('a', { script: new Script().failOn({ key: 'p0v1' }, 1, 'QUOTA_EXHAUSTED') });
    r.start();
    await r.advance(60_000);
    expect(r.state.batch).toMatchObject({ status: 'paused_system', pauseReason: 'QUOTA_EXHAUSTED' });
    r.dispatch({ type: 'UserResume' });
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(r.job('p0v1').status).toBe('succeeded');
  });

  it('07 AUTH_EXPIRED → NEEDS_SESSION, probeSession effect, auto-resume on SessionRestored', async () => {
    const r = make('a', { script: new Script().sessionLoss(1_700_000_000_000, 1_700_000_000_000 + 60_000) });
    r.start();
    await r.advance(1000);
    expect(r.state.batch).toMatchObject({ status: 'paused_system', pauseReason: 'NEEDS_SESSION' });
    expect(r.effectsSeen.some(e => e.type === 'probeSession')).toBe(true);
    expect(r.job('p0v1')).toMatchObject({ status: 'pending', attempts: 0, keyReuse: false });
    await r.advance(120_000);
    expect(r.state.batch.status).toBe('paused_system');             // never auto-resumes without the session event
    r.dispatch({ type: 'SessionRestored' });
    expect(r.state.batch.status).toBe('running');
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(r.job('p0v1').status).toBe('succeeded');
    expect(keysFor(r, 'p0v1')).toEqual(['batch_test:p0v1:s1', 'batch_test:p0v1:s2']); // proven rejection, clean lineage ⇒ NEW key (AD-1 Rule K)
  });

  it('08 retryAfterMs=30 000 beats the backoff', async () => {
    const r = make('a', { script: new Script().failOn({ key: 'p0v1' }, 1, 'RATE_LIMITED', { retryAfterMs: 30_000 }) });
    r.start();
    await r.advance(20_000);
    expect(r.submitCalls).toHaveLength(1);
    await r.advance(11_000);
    expect(r.submitCalls).toHaveLength(2);
    expect(r.submitCalls[1]!.at - r.submitCalls[0]!.at).toBeGreaterThanOrEqual(30_000);
  });

  it('09 jitter bounds: rng=0 → base×0.8, rng=1 → base×1.2; exponent and cap', () => {
    const b = { baseMs: 2000, factor: 2, maxMs: 60_000, jitter: 0.2 };
    expect(backoffDelay(b, 1, () => 0)).toBeCloseTo(1600);
    expect(backoffDelay(b, 1, () => 1)).toBeCloseTo(2400);
    expect(backoffDelay(b, 2, () => 0.5)).toBeCloseTo(4000);
    expect(backoffDelay(b, 3, () => 0.5)).toBeCloseTo(8000);
    expect(backoffDelay(b, 20, () => 0.5)).toBeCloseTo(60_000);
    expect(retryNotBefore(1000, b, 1, () => 0.5, 30_000)).toBe(31_000);
    expect(retryNotBefore(1000, b, 1, () => 0.5)).toBe(3000);
  });

  it('09b the reducer applies the bounds (rng stub 0 / 1)', () => {
    const r = make('a', { script: new Script().failOn({ key: 'p0v1' }, 1, 'TRANSIENT') });
    r.dispatch({ type: 'StartBatch' });
    r.dispatch({ type: 'Tick' });
    const j = r.job('p0v1');
    for (const [rng, expected] of [[0, 1600], [1, 2400]] as const) {
      const ctx: EngineContext = { now: 5000, rng: () => rng, newId: k => `${k}_x`, adapter: { submitIsIdempotent: false, supportsAbort: true } };
      const res = reduce(r.state, { type: 'JobFailed', jobId: j.id, token: j.lease!.token, phase: 'submit', error: { code: 'TRANSIENT', message: 'x', acceptance: 'not_accepted' } }, ctx);
      expect(res.state.jobs[j.id]!.notBefore).toBeCloseTo(5000 + expected);
    }
  });

  it('11 pool mode: a failed job is retried while other jobs are still running (B6)', async () => {
    const script = new Script().failOn({ key: 'p0v1' }, 1, 'TRANSIENT').latency({}, 4000);
    const r = make(Array.from({ length: 8 }, (_, i) => `p${i}`).join('\n\n'), { script, scheduling: { maxConcurrent: 2, minStaggerMs: 0 } });
    r.start();
    await r.runToRest();
    const retryAt = r.submitCalls.filter(c => r.state.jobs[c.jobId]!.key === 'p0v1')[1]!.at;
    const lastFirstLaunch = Math.max(...r.submitCalls.filter(c => r.state.jobs[c.jobId]!.key !== 'p0v1').map(c => c.at));
    expect(retryAt).toBeLessThan(lastFirstLaunch);
  });

  it('14 maxAttempts=1 → no retry', async () => {
    const r = make('a', { retry: { maxAttempts: 1 }, script: new Script().rejectBeforeSend({}, 'TRANSIENT') });
    r.start();
    await r.runToRest();
    expect(r.job('p0v1')).toMatchObject({ status: 'failed', attempts: 1 });
    expect(r.submitCalls).toHaveLength(1);
  });

  it('retryOn gates UNKNOWN: retried at most once', async () => {
    const r = make('a', { retry: { retryOn: ['UNKNOWN'], maxAttempts: 5 }, script: new Script().rejectBeforeSend({}, 'UNKNOWN') });
    r.start();
    await r.runToRest();
    expect(r.submitCalls).toHaveLength(2);
    expect(r.job('p0v1').status).toBe('failed');
  });

  it('12 reclaim of a never-dispatched submit consumes no attempt; beyond orphanRecoveryLimit → failed ORPHAN_LIMIT', async () => {
    const r = make('a', { retry: { orphanRecoveryLimit: 2 } });
    r.holdLaunches = true;            // the worker dies right after T1 every time
    r.dispatch({ type: 'StartBatch' });
    r.dispatch({ type: 'Tick' });
    expect(r.job('p0v1')).toMatchObject({ attempts: 1, submissionSeq: 1 });
    await r.advance(95_000);          // lease (90 s) expires, the tick reclaims and relaunches
    expect(r.job('p0v1')).toMatchObject({ status: 'running', attempts: 1, orphanRecoveries: 1, submissionSeq: 1, idempotencyKey: 'batch_test:p0v1:s1' });
    await r.advance(95_000);
    expect(r.job('p0v1').orphanRecoveries).toBe(2);
    await r.advance(95_000);
    expect(r.job('p0v1')).toMatchObject({ status: 'failed', lastError: { code: 'ORPHAN_LIMIT' } });
    expect(r.submitCalls).toHaveLength(0);                          // the adapter was never called
  });

  it('13 job timeout with a remoteRef → T14, never a blind resubmit', async () => {
    const script = new Script().latency({}, 10_000_000).cancelSupported(false);
    const r = make('a', { script, scheduling: { maxConcurrent: 1, minStaggerMs: 0, jobTimeoutMs: 60_000 } });
    r.start();
    await r.runToRest();
    expect(r.job('p0v1')).toMatchObject({ status: 'indeterminate', lastError: { code: 'JOB_TIMEOUT' }, uncertain: { phase: 'poll', hadRemoteRef: true } });
    expect(r.job('p0v1').remoteRef).toBeDefined();
    expect(r.submitCalls).toHaveLength(1);
    expect(r.state.batch).toMatchObject({ status: 'paused_system', pauseReason: 'NEEDS_ATTENTION' });
  });
});

describe('AT-IDEM keys', () => {
  it('06 keys unique across variants and batches', () => {
    expect(idempotencyKey('b1', 'p0v1', 1)).not.toBe(idempotencyKey('b1', 'p0v2', 1));
    expect(idempotencyKey('b1', 'p0v1', 1)).not.toBe(idempotencyKey('b2', 'p0v1', 1));
  });

  it('09 UserRegenerate creates a job with its own key space (…p0v2:s1)', async () => {
    const r = make('a');
    r.start();
    await r.runToRest();
    r.dispatch({ type: 'UserRegenerate', jobId: r.job('p0v1').id });
    expect(r.job('p0v2')).toMatchObject({ regenOf: r.job('p0v1').id, status: 'pending', submissionSeq: 0 });
    expect(r.state.batch.status).toBe('running');
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(r.job('p0v2').idempotencyKey).toBe('batch_test:p0v2:s1');
    expect(r.job('p0v1').status).toBe('succeeded');                  // original untouched
  });

  it('08 crash before the dispatch marker reuses the key without double-counting the attempt', async () => {
    const r = make('a');
    r.holdLaunches = true;
    r.dispatch({ type: 'StartBatch' });
    r.dispatch({ type: 'Tick' });
    await r.advance(95_000);
    expect(r.job('p0v1')).toMatchObject({ attempts: 1, submissionSeq: 1 });
    r.holdLaunches = false;
    r.dispatch({ type: 'Tick' });
    await r.runToRest(1_000_000);
    expect(r.job('p0v1')).toMatchObject({ status: 'succeeded', attempts: 1, submissionSeq: 1 });
    expect(r.remote.createdWorkByKey['batch_test:p0v1:s1']).toBe(1);
  });
});

describe('configuration validation (AT-LEASE-08, AT-AMB-17)', () => {
  const traits = (idem: boolean) => ({ submitIsIdempotent: idem, supportsAbort: true });
  it('LEASE-08 leaseTtlMs < 2×callTimeoutMs+5000 rejected', () => {
    const c = defaultBatchConfig();
    expect(validateConfig(c, traits(false))).toEqual([]);
    const bad = { ...c, scheduling: { ...c.scheduling, callTimeoutMs: 25_000, leaseTtlMs: 54_999 } };
    expect(validateConfig(bad, traits(false))).toMatchObject([{ code: 'INVALID_CONFIG', field: 'scheduling.leaseTtlMs' }]);
    expect(validateConfig({ ...c, scheduling: { ...c.scheduling, leaseTtlMs: 55_000 } }, traits(false))).toEqual([]);
  });
  it('AMB-17 retry_same_key with a non-idempotent adapter rejected', () => {
    const c = defaultBatchConfig({ retry: { ...defaultBatchConfig().retry, onUnknownAcceptance: 'retry_same_key' } });
    expect(validateConfig(c, traits(false))).toMatchObject([{ code: 'INVALID_CONFIG', field: 'retry.onUnknownAcceptance' }]);
    expect(validateConfig(c, traits(true))).toEqual([]);
  });
  it('other ranges', () => {
    const c = defaultBatchConfig();
    expect(validateConfig({ ...c, retry: { ...c.retry, maxAttempts: 0 } }, traits(false)).map(i => i.field)).toContain('retry.maxAttempts');
    expect(validateConfig({ ...c, scheduling: { ...c.scheduling, maxConcurrent: 0 } }, traits(false)).map(i => i.field)).toContain('scheduling.maxConcurrent');
    expect(validateConfig({ ...c, variantsPerPrompt: 0 }, traits(false)).map(i => i.field)).toContain('variantsPerPrompt');
  });
});
