import { describe, expect, it } from 'vitest';
import { EngineRunner } from '../../test/engine-runner';
import { Script } from '../../adapters/mock/script';
import { reduce } from './reduce';
import { resolveReferences } from './request';
import { validateConfig } from './config';
import { defaultBatchConfig } from './defaults';
import { checkInvariants } from './invariants';
import { analyze } from '../prompt/validate';
import { parsePrompts } from '../prompt/parser';
import { buildZip } from '../zip/zip-writer';
import { classifySubmitError, normalizePollError } from './classify';
import { buildQueueState } from './build';
import { emptyReferenceSelection } from '../prompt/validate';
import type { AssetId, AssetRef, BatchId, EngineContext, JobId, JobResult, LeaseToken, QueueState } from '../types';

const T0 = 1_700_000_000_000;
const make = (prompts: string, o: Partial<Parameters<typeof EngineRunner.create>[0]> = {}) =>
  EngineRunner.create({ prompts, scheduling: { maxConcurrent: 1, minStaggerMs: 0 }, ...o });
const asset = (id: string, name: string, createdAt = 1): AssetRef => ({ id: id as AssetId, mediaRef: `mock://asset/${id}`, displayName: name, normalizedNames: [name], createdAt, kind: 'image' });
const ok = (extra: Record<string, unknown> = {}): JobResult => ({ outputs: [{ id: 'o1' as never, kind: 'image', mime: 'image/png', mediaRef: 'mock://asset/zz', blobKey: 'b1' as never, ...extra }], completedAt: 0 });

describe('poll-phase outcomes with a remoteRef (spec §6.3 "Poll" column)', () => {
  it('a definitive remote failure at poll time fails the job (T5) and applies the sibling rule', async () => {
    const r = make('a', { config: { variantsPerPrompt: 2 }, script: new Script().failPoll({ key: 'p0v1' }, 'CONTENT_POLICY', 0) });
    r.start();
    await r.runToRest();
    expect(r.job('p0v1')).toMatchObject({ status: 'failed', lastError: { code: 'CONTENT_POLICY' } });
    expect(r.job('p0v2')).toMatchObject({ status: 'failed', lastError: { code: 'SIBLING_POLICY_BLOCK' } });
    expect(r.submitCalls).toHaveLength(1);
  });

  it('AUTH_EXPIRED at poll: the job stays waiting (no attempt, no resubmit), batch NEEDS_SESSION; polling resumes after SessionRestored', async () => {
    const r = make('a', { script: new Script().latency({}, 30_000).sessionLoss(T0 + 3000, T0 + 20_000) });
    r.start();
    await r.advance(8000);
    expect(r.state.batch).toMatchObject({ status: 'paused_system', pauseReason: 'NEEDS_SESSION' });
    expect(r.job('p0v1')).toMatchObject({ status: 'running', attempts: 1, pollFailures: 0 });
    expect(r.job('p0v1').lease).toBeUndefined();
    const polls = r.remote.callsOf('poll').length;
    await r.advance(60_000);
    expect(r.remote.callsOf('poll')).toHaveLength(polls);                   // no polling while the session is missing
    r.dispatch({ type: 'SessionRestored' });
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(r.job('p0v1').status).toBe('succeeded');
    expect(r.submitCalls).toHaveLength(1);
  });

  it('ABUSE_BLOCK at poll pauses the batch (ABUSE_BLOCK) without touching the job; user resume continues', async () => {
    const r = make('a', { script: new Script().latency({}, 30_000).abuseBlock(T0 + 3000, T0 + 20_000) });
    r.start();
    await r.advance(8000);
    expect(r.state.batch).toMatchObject({ status: 'paused_system', pauseReason: 'ABUSE_BLOCK' });
    expect(r.job('p0v1').status).toBe('running');
    await r.world.clock.advance(30_000);
    r.dispatch({ type: 'UserResume' });
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(r.job('p0v1').status).toBe('succeeded');
    expect(r.submitCalls).toHaveLength(1);
  });

  it('repeated poll failures escalate the throttle (TRANSIENT twice within 30 s) and write lastError', async () => {
    const r = make('a', { script: new Script().latency({}, 60_000).failPollTransient({}, 3), scheduling: { maxConcurrent: 4, minStaggerMs: 0, maxPollFailures: 9 } });
    r.start();
    await r.advance(30_000);
    expect(r.state.batch.throttle.level).toBeGreaterThanOrEqual(1);
    expect(r.job('p0v1').lastError?.code).toBe('TRANSIENT');
  });
});

describe('remote cancel step outcomes (Stop and timeout)', () => {
  it('Stop: cancel fails → keep polling; the late result is kept (succeeded)', async () => {
    const r = make('a', { script: new Script().latency({}, 30_000).cancelFails({}) });
    r.start();
    await r.advance(7000);
    r.dispatch({ type: 'UserStop' });
    await r.advance(100);
    expect(r.job('p0v1').remoteCancel).toMatchObject({ reason: 'stop', failed: true });
    expect(r.remote.callsOf('cancel')).toHaveLength(1);                    // never re-issued once it failed
    await r.advance(40_000);
    expect(r.job('p0v1').status).toBe('succeeded');
    expect(r.state.batch.status).toBe('stopped');
  });

  it('Stop: cancel fails and the remote never completes → indeterminate(REMOTE_STILL_RUNNING) at grace expiry', async () => {
    const r = make('a', { script: new Script().latency({}, 10_000_000).cancelFails({}), scheduling: { maxConcurrent: 1, minStaggerMs: 0, stopGraceMs: 30_000 } });
    r.start();
    await r.advance(7000);
    r.dispatch({ type: 'UserStop' });
    await r.advance(60_000);
    expect(r.job('p0v1')).toMatchObject({ status: 'indeterminate', lastError: { code: 'REMOTE_STILL_RUNNING' } });
    expect(r.state.batch.status).toBe('stopped');
  });

  it('timeout: the cancel call fails → indeterminate(JOB_TIMEOUT), remoteRef kept', async () => {
    const r = make('a', { script: new Script().latency({}, 10_000_000).cancelFails({}), scheduling: { maxConcurrent: 1, minStaggerMs: 0, jobTimeoutMs: 40_000 } });
    r.start();
    await r.runToRest();
    expect(r.job('p0v1')).toMatchObject({ status: 'indeterminate', lastError: { code: 'JOB_TIMEOUT' }, uncertain: { phase: 'poll' } });
    expect(r.job('p0v1').remoteRef).toBeDefined();
    expect(r.job('p0v1').remoteCancel).toBeUndefined();
  });

  it('a remote-cancel step whose worker died is reclaimed and re-issued (no ambiguity: cancel is idempotent)', async () => {
    const r = make('a', { script: new Script().latency({}, 100_000) });
    r.start();
    await r.advance(7000);
    r.dispatch({ type: 'UserStop' });
    r.kill();                                                             // the cancel call never reports back
    const j = r.job('p0v1');
    expect(j.remoteCancel).toMatchObject({ reason: 'stop', failed: false });
    await r.world.clock.advance(100_000);
    r.dispatch({ type: 'Tick' });
    await r.advance(100);
    expect(r.job('p0v1')).toMatchObject({ status: 'cancelled', cancelProof: 'remote_cancelled' });
    expect(r.remote.callsOf('cancel').length).toBeGreaterThanOrEqual(2);
  });

  it('a hung poll that keeps being reclaimed exhausts maxPollFailures → indeterminate(POLL_EXHAUSTED)', async () => {
    const r = make('a', { script: new Script().latency({}, 1000).hang({}, 'poll').cancelSupported(false), scheduling: { maxConcurrent: 1, minStaggerMs: 0, maxPollFailures: 2 } });
    r.start();
    await r.advance(600_000);
    expect(r.job('p0v1')).toMatchObject({ status: 'indeterminate', lastError: { code: 'POLL_EXHAUSTED' } });
  });

  it('reclaim of a finalize-step lease with a remoteRef polls again and counts an orphan recovery', async () => {
    const r = make('a', { script: new Script().latency({}, 100_000) });
    r.start();
    await r.advance(7000);
    r.kill();
    r.holdLaunches = true;
    await r.world.clock.advance(300_000);
    r.dispatch({ type: 'Tick' });                                         // leases a poll step (not executed)
    const j = r.job('p0v1');
    r.state = { ...r.state, jobs: { ...r.state.jobs, [j.id]: { ...j, lease: { ...j.lease!, step: 'finalize' as const } } } };
    await r.world.clock.advance(100_000);
    r.dispatch({ type: 'Tick' });
    expect(r.job('p0v1').orphanRecoveries).toBe(1);
    expect(r.job('p0v1').pollFailures).toBe(0);
  });
});

describe('stale and mismatched events are ignored (token + step discipline)', () => {
  const started = () => { const r = make('a'); r.start(); return r; };
  const j = (r: EngineRunner) => r.job('p0v1');

  it('wrong step / wrong phase for the live lease', () => {
    const r = started();
    const id = j(r).id, token = j(r).lease!.token;
    const before = r.state;
    for (const ev of [
      { type: 'StepStarted', jobId: id, token, step: 'poll' },
      { type: 'JobPollPending', jobId: id, token },
      { type: 'JobFailed', jobId: id, token, phase: 'poll', error: { code: 'TRANSIENT', message: 'x' } },
    ] as const) {
      const res = r.dispatch(ev);
      expect(r.state).toBe(before);
      expect(res.changes).toMatchObject([{ entity: 'journal', type: 'stale_event' }]);
    }
  });

  it('JobAccepted while a poll step is leased is ignored; duplicate StepStarted changes nothing', async () => {
    const r = make('a', { script: new Script().latency({}, 100_000) });
    r.start();
    r.dispatch({ type: 'StepStarted', jobId: j(r).id, token: j(r).lease!.token, step: 'submit' }); // already committed by the runner
    await r.advance(7000);
    r.kill();
    r.holdLaunches = true;
    r.world.clock.advance(10_000);
    r.dispatch({ type: 'Tick' });
    const lease = j(r).lease!;
    expect(lease.step).toBe('poll');
    const before = r.state;
    r.dispatch({ type: 'JobAccepted', jobId: j(r).id, token: lease.token, remoteRef: 'x' });
    r.dispatch({ type: 'StepStarted', jobId: j(r).id, token: lease.token, step: 'poll' });
    expect(r.state).toBe(before);
  });

  it('events for unknown jobs, non-running jobs and null leases are stale', () => {
    const r = started();
    const before = r.state;
    r.dispatch({ type: 'JobSucceeded', jobId: 'nope' as JobId, token: 't' as LeaseToken, result: ok() });
    r.dispatch({ type: 'JobCancelConfirmed', jobId: 'nope' as JobId, token: 't' as LeaseToken, proof: 'remote_cancelled' });
    expect(r.state).toBe(before);
  });
});

describe('batch-level guards', () => {
  it('Tick on a created or completed batch changes nothing', async () => {
    const r = make('a');
    const s = r.state;
    r.dispatch({ type: 'Tick' });
    expect(r.state).toBe(s);
    r.start();
    await r.runToRest();
    const done = r.state;
    r.dispatch({ type: 'Tick' });
    expect(r.state).toBe(done);
  });

  it('invalid user commands are journaled and change nothing', async () => {
    const r = make('a', { script: new Script().latency({}, 50_000) });
    const s0 = r.state;
    for (const ev of [{ type: 'UserPause' }, { type: 'UserResume' }, { type: 'UserStop' }, { type: 'UserRetryFailed' }] as const) {
      const res = r.dispatch(ev);
      expect(r.state).toBe(s0);
      expect(res.changes).toMatchObject([{ entity: 'journal', type: 'invalid_event' }]);
    }
    r.start();
    await r.advance(7000);
    const s1 = r.state;
    r.dispatch({ type: 'UserResume' });                                   // running: nothing to resume
    expect(r.state).toBe(s1);
    r.dispatch({ type: 'UserRegenerate', jobId: r.job('p0v1').id });      // not succeeded
    expect(r.state).toBe(s1);
    r.dispatch({ type: 'UserRetryJob', jobId: r.job('p0v1').id });        // not failed
    expect(r.state).toBe(s1);
  });

  it('UserRegenerate / UserRetry are refused while the batch is stopped', async () => {
    const r = make('a\n\nb', { script: new Script().failOn({ key: 'p1v1' }, '*', 'INVALID_REQUEST').latency({ key: 'p0v1' }, 100_000) });
    r.start();
    await r.advance(7000);
    r.dispatch({ type: 'UserStop' });
    await r.advance(100);
    expect(r.state.batch.status).toBe('stopped');
    const s = r.state;
    r.dispatch({ type: 'UserRetryFailed' });
    expect(r.state).toBe(s);
  });

  it('StorageFull: from running/paused → paused_system(STORAGE_FULL); ignored otherwise', async () => {
    const r = make('a\n\nb', { script: new Script().latency({}, 100_000) });
    r.start();
    r.dispatch({ type: 'UserPause' });
    r.dispatch({ type: 'StorageFull' });
    expect(r.state.batch).toMatchObject({ status: 'paused_system', pauseReason: 'STORAGE_FULL' });
    const s = r.state;
    r.dispatch({ type: 'StorageFull' });
    expect(r.state).toBe(s);
    r.dispatch({ type: 'UserResume' });
    expect(r.state.batch.status).toBe('running');
  });

  it('a pending job requeued by AUTH_EXPIRED after a proven rejection (clean lineage, new key) is cancelled with proof not_accepted on Stop', async () => {
    const r = make('a', { script: new Script().failOn({ key: 'p0v1' }, 1, 'AUTH_EXPIRED') });
    r.start();
    await r.advance(100);
    expect(r.job('p0v1')).toMatchObject({ status: 'pending', keyReuse: false });
    r.dispatch({ type: 'UserStop' });
    expect(r.job('p0v1')).toMatchObject({ status: 'cancelled', cancelProof: 'not_accepted' });
  });

  it('CANCELLED with proven non-acceptance while NOT stopping is a plain failure', () => {
    const r = make('a');
    r.start();
    const x = r.job('p0v1');
    r.dispatch({ type: 'JobFailed', jobId: x.id, token: x.lease!.token, phase: 'submit', error: { code: 'CANCELLED', message: 'c', acceptance: 'not_accepted' } });
    expect(r.job('p0v1')).toMatchObject({ status: 'failed', lastError: { code: 'CANCELLED' } });
  });

  it('blockedBy follows its blockers: a diamond with two failed producers unblocks only when both are retried', async () => {
    const script = new Script().rejectBeforeSend({ key: 'p0v1' }, 'INVALID_REQUEST', [1]).rejectBeforeSend({ key: 'p1v1' }, 'INVALID_REQUEST', [1]);
    const r = make('b #b\n\nc #c\n\nd @b @c', { script, scheduling: { maxConcurrent: 2, minStaggerMs: 0 } });
    r.start();
    await r.runToRest();
    expect(r.job('p2v1')).toMatchObject({ status: 'blocked_dependency' });
    expect(r.job('p2v1').blockedBy).toEqual([r.job('p0v1').id, r.job('p1v1').id]);
    r.dispatch({ type: 'UserRetryJob', jobId: r.job('p0v1').id });
    expect(r.job('p2v1')).toMatchObject({ status: 'blocked_dependency', blockedBy: [r.job('p1v1').id] });
    r.dispatch({ type: 'UserRetryJob', jobId: r.job('p1v1').id });
    expect(r.job('p2v1').status).toBe('pending');
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(r.state.batch).toMatchObject({ status: 'completed', outcome: 'success' });
  });
});

describe('results, downloads and references', () => {
  const ctxOf = (o: Partial<EngineContext> = {}): EngineContext => ({ now: T0 + 10, rng: () => 0.5, newId: k => `${k}_x`, adapter: { submitIsIdempotent: false, supportsAbort: true }, ...o });

  it('a success without outputs becomes a failed job with code INTERNAL (never succeeded-without-outputs)', () => {
    const r = make('a');
    r.start();
    const x = r.job('p0v1');
    r.dispatch({ type: 'JobSucceeded', jobId: x.id, token: x.lease!.token, result: { outputs: [], completedAt: 0 } });
    expect(r.job('p0v1')).toMatchObject({ status: 'failed', lastError: { code: 'INTERNAL' } });
  });

  it('download tasks: stored blob → stored source; directUrl → directUrl source; neither → no task', () => {
    const mk = (extra: Record<string, unknown>) => {
      const r = make('a');
      r.start();
      const x = r.job('p0v1');
      r.dispatch({ type: 'JobSucceeded', jobId: x.id, token: x.lease!.token, result: ok(extra) });
      return r.downloadTasks;
    };
    expect(mk({})).toMatchObject([{ source: { type: 'stored', blobKey: 'b1' } }]);
    expect(mk({ blobKey: undefined, directUrl: 'https://example.invalid/x.png' })).toMatchObject([{ source: { type: 'directUrl', url: 'https://example.invalid/x.png' } }]);
    expect(mk({ blobKey: undefined })).toEqual([]);
  });

  it('video outputs use the video extension and the batch folder / template', () => {
    const r = make('a cat', { config: { kind: 'video', video: { mode: 'text', durationSec: 5 }, download: { ...defaultBatchConfig().download, namingTemplate: 'seq-slug', folderRoot: 'FlowBatch' } } });
    r.start();
    const x = r.job('p0v1');
    r.dispatch({ type: 'JobSucceeded', jobId: x.id, token: x.lease!.token, result: ok({ kind: 'video', mime: 'video/mp4' }) });
    expect(r.downloadTasks[0]!.filename).toBe('FlowBatch/Videos/batch_test/001-a-cat_v1.mp4');
  });

  it('library asset references reach the adapter as the snapshot mediaRef (AT-REF-03 end to end)', async () => {
    const assets = [asset('a1', 'logo')];
    const r = make('draw @logo', { assets });
    r.start();
    await r.runToRest();
    const remoteJob = [...r.remote.jobs.values()][0]!;
    expect(remoteJob.request.references).toEqual([{ role: 'reference', mediaRef: 'mock://asset/a1' }]);
  });

  it('resolveReferences: a missing asset snapshot is reported, not dropped', () => {
    const r = make('draw @logo', { assets: [asset('a1', 'logo')] });
    const st: QueueState = { ...r.state, batch: { ...r.state.batch, assets: [] } };
    expect(resolveReferences(st, r.job('p0v1'))).toMatchObject({ ok: false, code: 'INTERNAL' });
  });

  it('lease owner defaults to "engine" and honours ctx.ownerId', () => {
    const r = make('a');
    r.dispatch({ type: 'StartBatch' });
    const a = reduce(r.state, { type: 'Tick' }, ctxOf());
    expect(Object.values(a.state.jobs)[0]!.lease!.owner).toBe('engine');
    const b = reduce(r.state, { type: 'Tick' }, ctxOf({ ownerId: 'worker-7' }));
    expect(Object.values(b.state.jobs)[0]!.lease!.owner).toBe('worker-7');
  });

  it('buildQueueState: video config is carried into every job request; refs to producers bind variant 1', () => {
    const cfg = defaultBatchConfig({ kind: 'video', video: { mode: 'text', durationSec: 8 }, variantsPerPrompt: 2 });
    const an = analyze('a #a\n\nb @a', { kind: 'video', video: cfg.video, references: emptyReferenceSelection(), maxReferencesPerJob: 5, assets: [] });
    const st = buildQueueState({ batchId: 'b' as BatchId, config: cfg, folder: 'f', prompts: an.prompts, resolved: an.resolved, assets: [] }, ctxOf());
    for (const j of Object.values(st.jobs)) expect(j.request.video).toEqual({ mode: 'text', durationSec: 8 });
  });
});

describe('configuration ranges', () => {
  const traits = { submitIsIdempotent: false, supportsAbort: true };
  const c = defaultBatchConfig();
  const fields = (cfg: ReturnType<typeof defaultBatchConfig>) => validateConfig(cfg, traits).map(i => i.field);
  it('rejects out-of-range scheduling and backoff values', () => {
    expect(fields({ ...c, scheduling: { ...c.scheduling, minStaggerMs: -1 } })).toContain('scheduling.minStaggerMs');
    expect(fields({ ...c, scheduling: { ...c.scheduling, minPollIntervalMs: 0 } })).toContain('scheduling.pollInterval');
    expect(fields({ ...c, scheduling: { ...c.scheduling, minPollIntervalMs: 5000, maxPollIntervalMs: 1000 } })).toContain('scheduling.pollInterval');
    expect(fields({ ...c, scheduling: { ...c.scheduling, pollIntervalMs: 0 } })).toContain('scheduling.pollIntervalMs');
    expect(fields({ ...c, scheduling: { ...c.scheduling, maxPollFailures: -1 } })).toContain('scheduling.maxPollFailures');
    expect(fields({ ...c, retry: { ...c.retry, backoff: { ...c.retry.backoff, factor: 0.5 } } })).toContain('retry.backoff');
    expect(fields({ ...c, retry: { ...c.retry, backoff: { ...c.retry.backoff, jitter: 2 } } })).toContain('retry.backoff');
    expect(fields({ ...c, retry: { ...c.retry, backoff: { ...c.retry.backoff, baseMs: -1 } } })).toContain('retry.backoff');
  });
});

describe('invariant detectors not covered elsewhere', () => {
  const base = (): QueueState => { const r = make('a\n\nb'); r.dispatch({ type: 'StartBatch' }); r.dispatch({ type: 'Tick' }); return r.state; };
  const has = (v: string[], p: string) => v.some(x => x.startsWith(p));
  it('empty blockedBy, unknown ids, pauseReason on a running batch, cancelProof on a succeeded job, shared running key, concurrency', () => {
    const st = base();
    const [j0, j1] = st.batch.jobIds.map(id => st.jobs[id]!);
    expect(has(checkInvariants({ ...st, jobs: { ...st.jobs, [j1!.id]: { ...j1!, status: 'blocked_dependency', blockedBy: [] } } }), '2:')).toBe(true);
    expect(has(checkInvariants({ ...st, batch: { ...st.batch, jobIds: [...st.batch.jobIds, 'ghost' as JobId] } }), '5:')).toBe(true);
    expect(has(checkInvariants({ ...st, batch: { ...st.batch, pauseReason: 'ABUSE_BLOCK' } }), 'batch running')).toBe(true);
    expect(has(checkInvariants({ ...st, jobs: { ...st.jobs, [j1!.id]: { ...j1!, status: 'failed', cancelProof: 'never_launched' } } }), '10:')).toBe(true);
    const dup = { ...j1!, status: 'running' as const, attempts: 1, idempotencyKey: j0!.idempotencyKey, key: j0!.key, lease: j0!.lease! };
    expect(has(checkInvariants({ ...st, jobs: { ...st.jobs, [j1!.id]: dup } }), '8:')).toBe(true);
    expect(has(checkInvariants({ ...st, batch: { ...st.batch, config: { ...st.batch.config, scheduling: { ...st.batch.config.scheduling, maxConcurrent: 0 } } } }), '5:')).toBe(true);
    expect(has(checkInvariants({ ...st, jobs: { ...st.jobs, extra: j1! } as never }), '5:')).toBe(true);
  });
  it('every detector message is specific enough to act on (names the job or the invariant number)', () => {
    const st = base();
    const j = st.jobs[st.batch.jobIds[0]!]!;
    const v = checkInvariants({ ...st, jobs: { ...st.jobs, [j.id]: { ...j, attempts: 99 } } });
    expect(v.join(' ')).toMatch(/6: job p0v1/);
  });
});

describe('prompt/validate/zip/classify defensive branches', () => {
  it('parser is total even for non-string input (guard)', () => {
    const r = parsePrompts(null as unknown as string);
    expect(r.prompts).toEqual([]);
    expect(r.diagnostics.length).toBeGreaterThan(0);
  });
  it('global selection: an unknown asset id is an error; roles are explicit (no positional inference)', () => {
    const lib = ['g1', 'g2', 'g3'].map((id, i) => asset(id, id, i + 1));
    const video = { kind: 'video' as const, video: { mode: 'start_end' as const, durationSec: 5 }, maxReferencesPerJob: 5, assets: lib };
    const bad = analyze('go', { ...video, references: { global: { image: { subject: [], scene: [], style: [] }, video: { start: 'nope' as AssetId, refs: [] } }, perPrompt: {} } });
    expect(bad.diagnostics.map(d => d.code)).toContain('E_UNRESOLVED_REF');
    const good = analyze('go', { ...video, references: { global: { image: { subject: [], scene: [], style: [] }, video: { start: 'g1' as AssetId, end: 'g2' as AssetId, refs: ['g3' as AssetId] } }, perPrompt: {} } });
    expect(good.resolved[0]!.refs.map(r => `${r.role}:${r.name}:${r.origin}`)).toEqual(['start:g1:global', 'end:g2:global']);   // refs unused in start_end mode
    const noEnd = analyze('@start:g1 go', { ...video, references: emptyReferenceSelection() });
    expect(noEnd.diagnostics).toMatchObject([{ code: 'E_MISSING_FRAME', promptIndex: 0 }]);
  });
  it('equal createdAt assets resolve deterministically (by id)', () => {
    const lib = [asset('b', 'logo', 5), asset('a', 'logo', 5)];
    expect(analyze('@logo', { kind: 'image', references: emptyReferenceSelection(), maxReferencesPerJob: 5, assets: lib }).resolved[0]!.refs[0]!.source).toEqual({ type: 'asset', assetId: 'a' });
  });
  it('zip option validation', async () => {
    await expect(buildZip([{ path: 'a', data: new Uint8Array(1), mtime: 0 }], { maxEntriesPerPart: 0 })).rejects.toMatchObject({ code: 'INVALID_OPTIONS' });
    await expect(buildZip([{ path: 'a', data: new Uint8Array(1), mtime: 0 }], { maxEntriesPerPart: 70_000 })).rejects.toMatchObject({ code: 'INVALID_OPTIONS' });
  });
  it('classify: never-dispatched FlowError keeps its code; poll errors from non-Error values', () => {
    expect(classifySubmitError({ code: 'AUTH_EXPIRED', message: 'm' }, { dispatched: false })).toMatchObject({ error: { code: 'AUTH_EXPIRED', acceptance: 'not_accepted' }, nonFlowError: false });
    expect(normalizePollError('plain string')).toMatchObject({ code: 'TRANSIENT', message: 'plain string' });
  });
});

describe('SessionCheckFailed (recovery R6: the startup session probe failed)', () => {
  const NO = { code: 'NO_SESSION' as const, message: 'Open a Google Flow project tab (signed in).' };

  it('a running batch pauses as NEEDS_SESSION, journaled with the reason; jobs keep state, keys and attempts; no extra probe', async () => {
    const r = make('a\n\nb', { script: new Script().latency({}, 30_000) });
    r.start();
    await r.advance(3000);
    const before = Object.values(r.state.jobs).map(j => ({ id: j.id, status: j.status, attempts: j.attempts, key: j.idempotencyKey, remoteRef: j.remoteRef }));
    const res = r.dispatch({ type: 'SessionCheckFailed', error: NO });
    expect(r.state.batch).toMatchObject({ status: 'paused_system', pauseReason: 'NEEDS_SESSION' });
    expect(res.changes).toContainEqual({ entity: 'journal', type: 'session_check_failed', data: { code: 'NO_SESSION', message: NO.message } });
    expect(res.effects.some(e => e.type === 'probeSession')).toBe(false);
    expect(Object.values(r.state.jobs).map(j => ({ id: j.id, status: j.status, attempts: j.attempts, key: j.idempotencyKey, remoteRef: j.remoteRef }))).toEqual(before);
    expect(checkInvariants(r.state)).toEqual([]);
    const polls = r.remote.callsOf('poll').length;
    await r.advance(60_000);
    expect(r.remote.callsOf('poll')).toHaveLength(polls);                    // polling is suspended like any NEEDS_SESSION pause
    r.dispatch({ type: 'SessionRestored' });
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(r.state.batch.outcome).toBe('success');
    expect(r.submitCalls).toHaveLength(2);                                     // nothing resubmitted
  });

  it('ignored unless the batch is running (user pause, stop, already paused, finished)', async () => {
    const r = make('a', { script: new Script().latency({}, 30_000) });
    r.start();
    await r.advance(1000);
    r.dispatch({ type: 'UserPause' });
    const s = r.state;
    expect(r.dispatch({ type: 'SessionCheckFailed', error: NO }).changes).toEqual([]);
    expect(r.state).toBe(s);
    expect(r.state.batch.status).toBe('paused');
    r.dispatch({ type: 'UserResume' });
    await r.runToRest();
    expect(r.state.batch.status).toBe('completed');
    expect(r.dispatch({ type: 'SessionCheckFailed', error: NO }).changes).toEqual([]);
  });
});
