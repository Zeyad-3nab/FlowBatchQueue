import { describe, expect, it } from 'vitest';
import { effectiveConcurrency, effectiveStagger, escalates, onSignal, onSuccess } from './throttle';
import { classifySubmitError, normalizePollError, isFlowError } from './classify';
import { checkInvariants } from './invariants';
import { applyPreset, defaultScheduling } from './defaults';
import { EngineRunner } from '../../test/engine-runner';
import { World } from '../../test/world';
import type { Job, JobId, QueueState } from '../types';

const s = defaultScheduling();
const th0 = { level: 0, lastChangeAt: 0, successStreak: 0 };

describe('throttle (spec §7.3)', () => {
  it('effective concurrency/stagger formulas', () => {
    const c = { ...s, maxConcurrent: 4, minStaggerMs: 100 };
    expect([0, 1, 2, 3].map(l => effectiveConcurrency(c, l))).toEqual([4, 2, 1, 1]);
    expect([0, 1, 2, 3].map(l => effectiveStagger(c, l))).toEqual([100, 200, 300, 400]);
    expect(effectiveConcurrency({ ...s, maxConcurrent: 1 }, 3)).toBe(1);
  });
  it('escalation signals', () => {
    expect(escalates('RATE_LIMITED', false)).toBe(true);
    expect(escalates('TRANSIENT', false)).toBe(false);
    expect(escalates('TRANSIENT', true)).toBe(true);
    expect(escalates('TIMEOUT', true)).toBe(true);
    expect(escalates('CONTENT_POLICY', true)).toBe(false);
    expect(escalates('ABUSE_BLOCK', true)).toBe(false);   // pause triggers are not throttle levels
  });
  it('level +1 only after the cooldown, capped at maxLevel; streak resets either way', () => {
    let t = onSignal({ ...th0, successStreak: 3 }, s, 100_000, 'RATE_LIMITED', false);
    expect(t).toEqual({ level: 1, lastChangeAt: 100_000, successStreak: 0 });
    t = onSignal({ ...t, successStreak: 2 }, s, 110_000, 'RATE_LIMITED', false);   // inside cooldown
    expect(t).toEqual({ level: 1, lastChangeAt: 100_000, successStreak: 0 });
    t = onSignal(t, s, 130_000, 'RATE_LIMITED', false);
    expect(t.level).toBe(2);
    t = onSignal(t, s, 200_000, 'RATE_LIMITED', false); expect(t.level).toBe(3);
    t = onSignal(t, s, 300_000, 'RATE_LIMITED', false); expect(t.level).toBe(3);   // maxLevel
  });
  it('disabled throttle never changes', () => {
    const off = { ...s, throttle: { ...s.throttle, enabled: false } };
    expect(onSignal(th0, off, 1e6, 'RATE_LIMITED', false)).toBe(th0);
    expect(onSuccess({ level: 2, lastChangeAt: 0, successStreak: 0 }, off, 1)).toEqual({ level: 2, lastChangeAt: 0, successStreak: 0 });
  });
  it('recovery: recoveryStreak successes lower the level by one and reset the streak', () => {
    let t = { level: 2, lastChangeAt: 0, successStreak: 0 };
    for (let i = 0; i < 9; i++) t = onSuccess(t, s, i);
    expect(t).toMatchObject({ level: 2, successStreak: 9 });
    t = onSuccess(t, s, 99);
    expect(t).toEqual({ level: 1, lastChangeAt: 99, successStreak: 0 });
  });
});

describe('speed presets (spec §7.2)', () => {
  it('slow=1/2500, balanced=2/1500, fast=3/700, custom=1/user value clamped 1–60 s', () => {
    expect(applyPreset(s, 'slow')).toMatchObject({ maxConcurrent: 1, minStaggerMs: 2500 });
    expect(applyPreset(s, 'balanced')).toMatchObject({ maxConcurrent: 2, minStaggerMs: 1500 });
    expect(applyPreset(s, 'fast')).toMatchObject({ maxConcurrent: 3, minStaggerMs: 700 });
    expect(applyPreset(s, 'custom', 7000)).toMatchObject({ maxConcurrent: 1, minStaggerMs: 7000 });
    expect(applyPreset(s, 'custom', 10)).toMatchObject({ minStaggerMs: 1000 });
    expect(applyPreset(s, 'custom', 999_999)).toMatchObject({ minStaggerMs: 60_000 });
  });
});

describe('classifySubmitError (spec §6.2)', () => {
  const fe = (acceptance?: 'not_accepted' | 'unknown') => ({ code: 'TRANSIENT' as const, message: 'x', ...(acceptance ? { acceptance } : {}) });
  it('keeps proven not_accepted', () => {
    expect(classifySubmitError(fe('not_accepted'), { dispatched: true })).toMatchObject({ error: { acceptance: 'not_accepted' }, missingAcceptance: false });
  });
  it('missing acceptance ⇒ unknown, flagged', () => {
    expect(classifySubmitError(fe(), { dispatched: true })).toMatchObject({ error: { acceptance: 'unknown' }, missingAcceptance: true });
  });
  it('non-FlowError ⇒ unknown', () => {
    for (const thrown of [new Error('x'), 'str', 42, null, undefined, { code: 'NOPE', message: 'm' }]) {
      expect(classifySubmitError(thrown, { dispatched: true })).toMatchObject({ error: { acceptance: 'unknown' }, nonFlowError: true });
    }
  });
  it('own timeout abort / stop abort are unknown even when the adapter claims unknown or nothing', () => {
    expect(classifySubmitError(new Error('aborted'), { dispatched: true, abortedBy: 'timeout' })).toMatchObject({ error: { code: 'TIMEOUT', acceptance: 'unknown' } });
    expect(classifySubmitError(new Error('aborted'), { dispatched: true, abortedBy: 'stop' })).toMatchObject({ error: { code: 'CANCELLED', acceptance: 'unknown' } });
    expect(classifySubmitError(fe('unknown'), { dispatched: true, abortedBy: 'worker' })).toMatchObject({ error: { acceptance: 'unknown' } });
  });
  it('the orchestrator may assert not_accepted only when the call was never dispatched', () => {
    expect(classifySubmitError(new Error('x'), { dispatched: false })).toMatchObject({ error: { acceptance: 'not_accepted' } });
  });
  it('an adapter that proved not_accepted before an abort keeps the proof (AT-AMB-07)', () => {
    expect(classifySubmitError({ code: 'CANCELLED', message: 'c', acceptance: 'not_accepted' }, { dispatched: true, abortedBy: 'stop' })).toMatchObject({ error: { acceptance: 'not_accepted' } });
  });
  it('poll errors normalise to FlowErrors; isFlowError guards shapes', () => {
    expect(normalizePollError(new Error('x'))).toMatchObject({ code: 'TRANSIENT' });
    expect(normalizePollError(new Error('x'), 'timeout')).toMatchObject({ code: 'TIMEOUT' });
    expect(normalizePollError({ code: 'RATE_LIMITED', message: 'm' })).toMatchObject({ code: 'RATE_LIMITED' });
    expect(isFlowError({ code: 'TRANSIENT' })).toBe(false);
  });
});

describe('invariants checker detects every violation it claims to (data-model §6)', () => {
  const base = (): QueueState => {
    const r = EngineRunner.create({ prompts: 'a #a\n\nb @a\n\nc' });
    r.dispatch({ type: 'StartBatch' });
    r.dispatch({ type: 'Tick' });
    return r.state;
  };
  const patchJob = (st: QueueState, key: string, p: Partial<Job>): QueueState => {
    const j = Object.values(st.jobs).find(x => x.key === key)!;
    return { ...st, jobs: { ...st.jobs, [j.id]: { ...j, ...p } } };
  };
  const has = (v: string[], prefix: string) => v.some(x => x.startsWith(prefix));

  it('a healthy state is clean', () => { expect(checkInvariants(base())).toEqual([]); });
  it('1: lease on a non-running job; running without lease must be a well-formed waiting job', () => {
    const st = base();
    const lease = Object.values(st.jobs).find(j => j.lease)!.lease!;
    expect(has(checkInvariants(patchJob(st, 'p2v1', { lease })), '1:')).toBe(true);
    expect(has(checkInvariants(patchJob(st, 'p0v1', { lease: undefined as never })), '1:')).toBe(true);
  });
  it('2: blockedBy ⇔ blocked_dependency', () => {
    const st = base();
    expect(has(checkInvariants(patchJob(st, 'p2v1', { blockedBy: ['x' as JobId] })), '2:')).toBe(true);
    expect(has(checkInvariants(patchJob(st, 'p1v1', { status: 'blocked_dependency' })), '2:')).toBe(true);
  });
  it('3: succeeded without outputs', () => { expect(has(checkInvariants(patchJob(base(), 'p2v1', { status: 'succeeded' })), '3:')).toBe(true); });
  it('4: unknown dep and cycles', () => {
    const st = base();
    expect(has(checkInvariants(patchJob(st, 'p2v1', { deps: ['ghost' as JobId] })), '4:')).toBe(true);
    const a = st.jobs[Object.values(st.jobs).find(j => j.key === 'p0v1')!.id]!;
    const b = Object.values(st.jobs).find(j => j.key === 'p1v1')!;
    const cyc = patchJob(st, 'p0v1', { deps: [b.id] });
    expect(has(checkInvariants(cyc), '4:')).toBe(true);
    void a;
  });
  it('5: counts do not sum', () => {
    const st = base();
    expect(has(checkInvariants({ ...st, batch: { ...st.batch, counts: { ...st.batch.counts, pending: 99 } } }), '5:')).toBe(true);
  });
  it('6: attempts bounds', () => {
    const st = base();
    expect(has(checkInvariants(patchJob(st, 'p2v1', { attempts: 99 })), '6:')).toBe(true);
    expect(has(checkInvariants(patchJob(st, 'p0v1', { attempts: 0 })), '6:')).toBe(true);
  });
  it('7: completed with unfinished jobs', () => {
    const st = base();
    expect(has(checkInvariants({ ...st, batch: { ...st.batch, status: 'completed' } }), '7:')).toBe(true);
  });
  it('8: key format, shared running key, monotonic submissionSeq', () => {
    const st = base();
    expect(has(checkInvariants(patchJob(st, 'p0v1', { idempotencyKey: 'wrong' })), '8:')).toBe(true);
    expect(has(checkInvariants(patchJob(st, 'p0v1', { submissionSeq: 0 }), { prev: st }), '8:')).toBe(true);
    const bad = patchJob(st, 'p0v1', { submissionSeq: 5, idempotencyKey: 'batch_test:p0v1:s5' });
    expect(has(checkInvariants(patchJob(bad, 'p0v1', { submissionSeq: 1 }), { prev: bad }), '8:')).toBe(true);
  });
  it('10: indeterminate without uncertain; cancelled without proof', () => {
    const st = base();
    expect(has(checkInvariants(patchJob(st, 'p2v1', { status: 'indeterminate' })), '10:')).toBe(true);
    expect(has(checkInvariants(patchJob(st, 'p2v1', { status: 'cancelled' })), '10:')).toBe(true);
  });
  it('safety: a running job with an unsatisfied dependency', () => {
    const st = base();
    const j = Object.values(st.jobs).find(x => x.key === 'p1v1')!;
    expect(has(checkInvariants(patchJob(st, 'p1v1', { status: 'running', attempts: 1, lease: { token: 'l' as never, owner: 'o', step: 'submit', expiresAt: 1, heartbeatAt: 1 }, idempotencyKey: j.idempotencyKey })), 'safety:')).toBe(true);
  });
  it('index consistency', () => {
    const st = base();
    expect(has(checkInvariants({ ...st, byStatus: { ...st.byStatus, pending: [] } }), 'index:')).toBe(true);
  });
});

describe('World.invariants() is wired to the real checker (P1 stub replaced)', () => {
  it('is empty before observing, reflects the observed state afterwards', () => {
    const w = World.create();
    expect(w.invariants()).toEqual([]);
    const r = EngineRunner.create({ prompts: 'a' });
    w.observe(r.state);
    expect(w.invariants()).toEqual([]);
    const j = Object.values(r.state.jobs)[0]!;
    w.observe({ ...r.state, jobs: { ...r.state.jobs, [j.id]: { ...j, status: 'cancelled' } } });
    expect(w.invariants().some(x => x.startsWith('10:'))).toBe(true);
  });
});
