import { describe, expect, it } from 'vitest';
import { EngineRunner } from '../../test/engine-runner';
import { Script } from '../../adapters/mock/script';

const same = { maxConcurrent: 1, minStaggerMs: 0 };
const make = (prompts: string, o: Partial<Parameters<typeof EngineRunner.create>[0]> = {}) =>
  EngineRunner.create({ prompts, scheduling: same, ...o });
const KEY = 'batch_test:p0v1:s1';
const idemRetry = { onUnknownAcceptance: 'retry_same_key' as const };
const N = (n: number) => Array.from({ length: n }, (_, i) => `prompt ${i}`).join('\n\n');

describe('AT-STOP stop and resume', () => {
  it('01 Stop with 3 waiting (cancel supported) and 10 never-launched → proofs, stopping → stopped', async () => {
    const r = make(N(13), { script: new Script().latency({}, 100_000), scheduling: { maxConcurrent: 3, minStaggerMs: 0 } });
    r.start();
    await r.advance(7000);
    expect(r.state.batch.counts.running).toBe(3);
    r.dispatch({ type: 'UserStop' });
    expect(r.state.batch.status).toBe('stopping');
    await r.advance(50);
    const jobs = Object.values(r.state.jobs);
    expect(jobs.filter(j => j.cancelProof === 'remote_cancelled')).toHaveLength(3);
    expect(jobs.filter(j => j.cancelProof === 'never_launched')).toHaveLength(10);
    expect(jobs.every(j => j.status === 'cancelled')).toBe(true);
    expect(r.state.batch.status).toBe('stopped');
    expect(r.remote.callsOf('cancel')).toHaveLength(3);
  });

  it('02 late result after Stop (cancel unsupported, acceptLateResults) → succeeded and downloads created', async () => {
    const r = make('a', { script: new Script().latency({}, 20_000).cancelSupported(false) });
    r.start();
    await r.advance(7000);
    r.dispatch({ type: 'UserStop' });
    expect(r.state.batch.status).toBe('stopping');            // still waiting: no cancel possible
    await r.advance(30_000);
    expect(r.job('p0v1').status).toBe('succeeded');
    expect(r.downloadTasks).toHaveLength(1);
    expect(r.state.batch.status).toBe('stopped');
  });

  it('02b acceptLateResults=false: the late result is kept but no automatic download is created', async () => {
    const r = make('a', { script: new Script().latency({}, 20_000).cancelSupported(false), scheduling: { ...same, acceptLateResults: false } });
    r.start();
    await r.advance(7000);
    r.dispatch({ type: 'UserStop' });
    await r.advance(30_000);
    expect(r.job('p0v1').status).toBe('succeeded');
    expect(r.downloadTasks).toHaveLength(0);
  });

  it('03 Resume restores cancelled → pending, keeps succeeded, new retry cycle (attempts=0), history kept, runId+1', async () => {
    const r = make(N(4), { script: new Script().latency({}, 3000) });
    r.start();
    await r.advance(5000);
    r.dispatch({ type: 'UserStop' });
    await r.advance(100);
    expect(r.state.batch.status).toBe('stopped');
    const done = Object.values(r.state.jobs).filter(j => j.status === 'succeeded').map(j => j.key);

    expect(done.length).toBeGreaterThanOrEqual(1);
    const runId = r.state.batch.runId;
    r.dispatch({ type: 'UserResume' });
    expect(r.state.batch).toMatchObject({ status: 'running', runId: runId + 1 });
    for (const j of Object.values(r.state.jobs)) {
      if (done.includes(j.key)) expect(j.status).toBe('succeeded');
      else expect(j).toMatchObject({ status: 'pending', attempts: 0 });
    }
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(r.state.batch.outcome).toBe('success');
  });

  it('04 Pause: running jobs finish, no new launches; Resume continues', async () => {
    const r = make(N(3), { script: new Script().latency({}, 3000) });
    r.start();
    await r.advance(1000);
    r.dispatch({ type: 'UserPause' });
    expect(r.state.batch.status).toBe('paused');
    await r.advance(60_000);
    expect(r.submitCalls).toHaveLength(1);                     // the in-flight job finished, nothing new started
    expect(r.job('p0v1').status).toBe('succeeded');
    expect(r.state.batch.status).toBe('paused');
    r.dispatch({ type: 'UserResume' });
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(r.state.batch.outcome).toBe('success');
  });

  it('05 Stop twice is idempotent: one transition, second call changes nothing', async () => {
    const r = make(N(2), { script: new Script().latency({}, 50_000) });
    r.start();
    await r.advance(7000);
    r.dispatch({ type: 'UserStop' });
    const s = r.state;
    const res = r.dispatch({ type: 'UserStop' });
    expect(r.state).toBe(s);
    expect(res.changes).toEqual([]);
    await r.advance(100);
    r.dispatch({ type: 'UserStop' });
    expect(r.state.batch.status).toBe('stopped');
  });

  it('06 Resume after a worker kill + restart gives the same outcome', async () => {
    const r = make(N(3), { script: new Script().latency({}, 8000) });
    r.start();
    await r.advance(3000);
    r.dispatch({ type: 'UserStop' });
    await r.advance(100);
    r.kill();
    r.dispatch({ type: 'UserResume' });
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(r.state.batch.outcome).toBe('success');
  });

  it('07 Stop while jobs are in backoff → cancelled (proof not_accepted); no wake is left behind', async () => {
    const r = make('a', { script: new Script().failOn({ key: 'p0v1' }, 1, 'TRANSIENT') });
    r.start();
    await r.advance(100);
    expect(r.job('p0v1').status).toBe('pending');
    const res = r.dispatch({ type: 'UserStop' });
    expect(r.job('p0v1')).toMatchObject({ status: 'cancelled', cancelProof: 'not_accepted' });
    expect(r.state.batch.status).toBe('stopped');
    expect(res.effects.some(e => e.type === 'wake')).toBe(false);
  });

  it('08 Stop with blocked jobs → cancelled; Resume recomputes the blocks', async () => {
    const script = new Script().rejectBeforeSend({ key: 'p0v1' }, 'INVALID_REQUEST').latency({ key: 'p2v1' }, 50_000);
    const r = make('a #a\n\nb @a\n\nc', { script, scheduling: { maxConcurrent: 2, minStaggerMs: 0 } });
    r.start();
    await r.advance(7000);
    expect(r.statuses()).toMatchObject({ p0v1: 'failed', p1v1: 'blocked_dependency' });
    r.dispatch({ type: 'UserStop' });
    await r.advance(100);
    expect(r.job('p1v1')).toMatchObject({ status: 'cancelled', cancelProof: 'never_launched' });
    expect(r.job('p0v1').status).toBe('failed');
    r.dispatch({ type: 'UserResume' });
    expect(r.job('p1v1')).toMatchObject({ status: 'blocked_dependency', blockedBy: [r.job('p0v1').id] });
  });

  it('09 completed(partial) + UserRetryFailed → running; only failed jobs relaunch (B14)', async () => {
    const script = new Script().failOn({ key: 'p1v1' }, 1, 'INVALID_REQUEST');
    const r = make(N(3), { script });
    r.start();
    await r.runToRest();
    expect(r.state.batch).toMatchObject({ status: 'completed', outcome: 'partial' });
    const before = r.submitCalls.length;
    r.dispatch({ type: 'UserRetryFailed' });
    expect(r.state.batch.status).toBe('running');
    expect(r.state.batch.outcome).toBeUndefined();
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(r.submitCalls.slice(before).map(c => r.state.jobs[c.jobId]!.key)).toEqual(['p1v1']);
    expect(r.state.batch).toMatchObject({ status: 'completed', outcome: 'success' });
  });

  it('10 UserRegenerate adds variant n+1 with regenOf; original and dependents untouched', async () => {
    const r = make('a #a\n\nb @a');
    r.start();
    await r.runToRest();
    const orig = r.job('p0v1');
    const depBefore = r.job('p1v1');
    r.dispatch({ type: 'UserRegenerate', jobId: orig.id });
    expect(r.job('p0v2')).toMatchObject({ regenOf: orig.id, variant: 2, status: 'pending' });
    expect(r.job('p0v1')).toBe(orig);
    expect(r.job('p1v1')).toBe(depBefore);
    expect(r.job('p1v1').deps).toEqual([orig.id]);
    expect(r.state.batch.counts.total).toBe(3);
    expect(r.state.batch.jobIds).toHaveLength(3);
  });

  it('11 ResolveIndeterminate: retry / resume_poll (needs remoteRef) / dismiss (blocks dependents)', async () => {
    const mk = () => make('a #a\n\nb @a', { script: new Script().cancelSupported(false).dropAfterAccept({ key: 'p0v1' }) });
    // resume_poll without a remoteRef is refused
    const a = mk(); a.start(); await a.runToRest();
    const s = a.state;
    a.dispatch({ type: 'ResolveIndeterminate', jobId: a.job('p0v1').id, action: 'resume_poll' });
    expect(a.state).toBe(s);
    // dismiss → failed USER_DISMISSED, dependents blocked, batch completes (partial/failed)
    a.dispatch({ type: 'ResolveIndeterminate', jobId: a.job('p0v1').id, action: 'dismiss' });
    expect(a.job('p0v1')).toMatchObject({ status: 'failed', lastError: { code: 'USER_DISMISSED' } });
    expect(a.job('p0v1').uncertain).toBeUndefined();
    expect(a.job('p1v1').status).toBe('blocked_dependency');
    expect(a.state.batch).toMatchObject({ status: 'completed', outcome: 'failed' });
    // retry resumes the batch
    const b = mk(); b.start(); await b.runToRest();
    b.dispatch({ type: 'ResolveIndeterminate', jobId: b.job('p0v1').id, action: 'retry', acknowledgeDuplicateRisk: true });
    expect(b.state.batch.status).toBe('running');
    b.dispatch({ type: 'Tick' });
    await b.runToRest();
    expect(b.state.batch.outcome).toBe('success');
    // resolving something that is not indeterminate is invalid
    const c = b.state;
    b.dispatch({ type: 'ResolveIndeterminate', jobId: b.job('p0v1').id, action: 'dismiss' });
    expect(b.state).toBe(c);
  });

  it('11b resume_poll with a remoteRef continues polling without a new submit', async () => {
    const r = make('a', { script: new Script().cancelSupported(false).latency({}, 200_000), scheduling: { ...same, jobTimeoutMs: 30_000 } });
    r.start();
    await r.runToRest();
    expect(r.job('p0v1')).toMatchObject({ status: 'indeterminate', lastError: { code: 'JOB_TIMEOUT' } });
    const started = r.job('p0v1').startedAt;
    r.dispatch({ type: 'ResolveIndeterminate', jobId: r.job('p0v1').id, action: 'resume_poll' });
    expect(r.job('p0v1').startedAt).toBe(started);                    // first launch, never reset (AD-5)
    expect(r.job('p0v1')).toMatchObject({ remoteActiveMs: 0, remoteClockSince: r.clock.now() });   // new timeout window (AD-4)
    await r.advance(25_000);
    expect(r.job('p0v1').status).toBe('running');
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(r.submitCalls).toHaveLength(1);
  });
});

describe('AT-SC stop combined with a worker crash (engine level)', () => {
  it('01 Stop during submit; worker killed after the dispatch marker, non-idempotent → indeterminate, never cancelled', async () => {
    const r = make('a', { script: new Script().timeoutAfterAccept({ key: 'p0v1' }) });
    r.start();
    await r.advance(100);
    expect(r.job('p0v1').dispatchedAt).toBeDefined();
    r.kill();
    r.dispatch({ type: 'UserStop' });
    expect(r.job('p0v1').status).toBe('running');                       // lease still live
    await r.advance(95_000);
    expect(r.job('p0v1')).toMatchObject({ status: 'indeterminate' });
    expect(r.job('p0v1').cancelProof).toBeUndefined();
    expect(r.state.batch.status).toBe('stopped');
  });

  it('02 same with an idempotent adapter → stop-held pending; Resume relaunches with the SAME key; one remote job', async () => {
    const r = make('a', { script: new Script().idempotent(true).timeoutAfterAccept({ key: 'p0v1' }), retry: idemRetry });
    r.start();
    await r.advance(100);
    r.kill();
    r.dispatch({ type: 'UserStop' });
    await r.advance(95_000);
    expect(r.job('p0v1')).toMatchObject({ status: 'pending', keyReuse: true });
    expect(r.state.batch.status).toBe('stopped');
    r.dispatch({ type: 'UserResume' });
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(r.job('p0v1').status).toBe('succeeded');
    expect(r.submitCalls.map(c => c.key)).toEqual([KEY, KEY]);
    expect(r.remote.createdWorkByKey[KEY]).toBe(1);
  });

  it('03 Stop after T1 but before the dispatch marker → cancelled(never_dispatched)', () => {
    const r = make('a');
    r.holdLaunches = true;
    r.dispatch({ type: 'StartBatch' });
    r.dispatch({ type: 'Tick' });
    expect(r.job('p0v1').dispatchedAt).toBeUndefined();
    const res = r.dispatch({ type: 'UserStop' });
    expect(r.job('p0v1')).toMatchObject({ status: 'cancelled', cancelProof: 'never_dispatched' });
    expect(res.effects.some(e => e.type === 'abort')).toBe(true);
    expect(r.state.batch.status).toBe('stopped');
  });

  it('04 waiting with remoteRef; worker killed; Stop; cancel supported and confirmed → cancelled(remote_cancelled)', async () => {
    const r = make('a', { script: new Script().latency({}, 100_000) });
    r.start();
    await r.advance(7000);
    r.kill();
    r.dispatch({ type: 'UserStop' });
    await r.advance(100);
    expect(r.job('p0v1')).toMatchObject({ status: 'cancelled', cancelProof: 'remote_cancelled' });
  });

  it('05 same, cancel unsupported, remote completes within stopGraceMs → succeeded, downloads created', async () => {
    const r = make('a', { script: new Script().latency({}, 40_000).cancelSupported(false) });
    r.start();
    await r.advance(7000);
    r.kill();
    r.dispatch({ type: 'UserStop' });
    await r.advance(60_000);
    expect(r.job('p0v1').status).toBe('succeeded');
    expect(r.downloadTasks).toHaveLength(1);
    expect(r.state.batch.status).toBe('stopped');
  });

  it('06 remote never completes within grace → indeterminate(REMOTE_STILL_RUNNING) keeping remoteRef; resume_poll works', async () => {
    const r = make('a', { script: new Script().latency({}, 150_000).cancelSupported(false) });
    r.start();
    await r.advance(7000);
    r.kill();
    r.dispatch({ type: 'UserStop' });
    await r.advance(125_000);
    expect(r.job('p0v1')).toMatchObject({ status: 'indeterminate', lastError: { code: 'REMOTE_STILL_RUNNING' } });
    expect(r.job('p0v1').remoteRef).toBeDefined();
    expect(r.state.batch.status).toBe('stopped');
    r.dispatch({ type: 'ResolveIndeterminate', jobId: r.job('p0v1').id, action: 'resume_poll' });
    r.dispatch({ type: 'Tick' });
    await r.advance(40_000);
    expect(r.job('p0v1').status).toBe('succeeded');
    expect(r.submitCalls).toHaveLength(1);
  });

  it('09 Stop sent twice across a crash is idempotent', async () => {
    const r = make(N(2), { script: new Script().latency({}, 100_000) });
    r.start();
    await r.advance(7000);
    r.dispatch({ type: 'UserStop' });
    r.kill();
    const s = r.state;
    r.dispatch({ type: 'UserStop' });
    expect(r.state).toBe(s);
    await r.advance(100);
    expect(r.state.batch.status === 'stopping' || r.state.batch.status === 'stopped').toBe(true);
  });

  it('10 Resume of a stopped batch with an indeterminate job never relaunches it; NEEDS_ATTENTION when nothing else can run', async () => {
    const r = make('a\n\nb', { script: new Script().cancelDuringSubmit({ key: 'p0v1' }, { accepted: true }) });
    r.start();
    await r.advance(100);
    r.dispatch({ type: 'UserStop' });
    await r.advance(100);
    expect(r.statuses()).toEqual({ p0v1: 'indeterminate', p1v1: 'cancelled' });
    r.dispatch({ type: 'UserResume' });
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(r.statuses()).toEqual({ p0v1: 'indeterminate', p1v1: 'succeeded' });
    expect(r.state.batch).toMatchObject({ status: 'paused_system', pauseReason: 'NEEDS_ATTENTION' });
    expect(r.submitCalls.filter(c => r.state.jobs[c.jobId]!.key === 'p0v1')).toHaveLength(1);
  });

  it('11 reclaim runs BEFORE the stop sweep: an expired submit lease is never cancelled', async () => {
    const r = make('a', { script: new Script().timeoutAfterAccept({ key: 'p0v1' }) });
    r.start();
    await r.advance(100);
    r.kill();
    await r.world.clock.advance(100_000);                                  // lease dead, no tick has run
    expect(r.job('p0v1').lease!.expiresAt).toBeLessThan(r.clock.now());
    const res = r.dispatch({ type: 'UserStop' });
    expect(r.job('p0v1')).toMatchObject({ status: 'indeterminate' });
    expect(r.job('p0v1').cancelProof).toBeUndefined();
    expect(res.effects.some(e => e.type === 'abort')).toBe(false);
    expect(res.changes.some(c => c.entity === 'journal' && c.type === 'reclaim')).toBe(true);
  });
});
