/**
 * In-process engine runner (P2 test double for the orchestrator). It executes reducer effects against MockFlowAdapter /
 * MockRemote on a FakeClock, runs the real invariant checker after EVERY reduce (through World.invariants()), and applies
 * the persist-then-act order for submit steps (T1 → StepStarted/dispatch marker → adapter call).
 * No persistence, no Chrome: P3 replaces this with the real orchestrator + IndexedDB.
 */
import { World } from './world';
import { MockRemote } from '../adapters/mock/remote';
import { MockFlowAdapter } from '../adapters/mock/adapter';
import { Script } from '../adapters/mock/script';
import { analyze } from '../core/prompt/validate';
import { buildQueueState } from '../core/engine/build';
import { reduce } from '../core/engine/reduce';
import { defaultBatchConfig } from '../core/engine/defaults';
import { referenceListCap } from '../core/engine/config';
import { batchFolder } from '../core/naming/naming';
import { classifySubmitError, normalizePollError } from '../core/engine/classify';
import { resolveReferences } from '../core/engine/request';
import type { Change, Effect, EngineEvent } from '../core/engine/events';
import type {
  AssetRef, BatchConfig, BatchId, EngineContext, FlowError, Job, JobId, JobOutput, JobResult, LeaseToken, OutputId, QueueState, BlobKey,
} from '../core/types';
import type { AdapterResult, CallContext, GenerationRequest } from '../adapters/flow/FlowAdapter';

export interface RunnerOptions {
  prompts: string;
  seed?: number;
  config?: Partial<BatchConfig>;
  script?: Script;
  assets?: AssetRef[];
  startTime?: number;
  /** Apply the same config object deep-merged for scheduling/retry (shallow merge of those two sections). */
  scheduling?: Partial<BatchConfig['scheduling']>;
  retry?: Partial<BatchConfig['retry']>;
}

export interface LogEntry { at: number; event: EngineEvent; effects: Effect[]; changes: Change[] }

export class EngineRunner {
  readonly world: World;
  readonly remote: MockRemote;
  readonly script: Script;
  adapter: MockFlowAdapter;
  state: QueueState;
  readonly log: LogEntry[] = [];
  readonly errors: string[] = [];
  readonly effectsSeen: Effect[] = [];
  /** Submit calls made to the adapter: { idempotencyKey, at, dispatchCommitted } — AT-AMB-19 / invariant 11. */
  readonly submitCalls: { key: string; at: number; jobId: JobId; dispatchedAt: number | undefined; /** seq of the unresolved submission this call saw (lineage), if any */ unresolvedSeq?: number }[] = [];
  /** When true, 'launch' effects are not executed: simulates a crash right after the T1 commit. */
  holdLaunches = false;
  /** Snapshot taken at every T1 launch: running jobs, throttle level, time. */
  readonly launchSnapshots: { at: number; running: number; level: number; jobKey: string }[] = [];
  private epoch = 0;
  private readonly inflight = new Map<string, { ac: AbortController; abortedBy?: 'stop' | 'timeout' | 'worker' }>();
  private readonly wakes = new Set<number>();
  /** Downloads created by the reducer (from Change records). */
  readonly downloadTasks: Extract<Change, { entity: 'download' }>['create'][] = [];

  private constructor(world: World, remote: MockRemote, script: Script, adapter: MockFlowAdapter, state: QueueState) {
    this.world = world; this.remote = remote; this.script = script; this.adapter = adapter; this.state = state;
    world.observe(state);
  }

  static create(o: RunnerOptions): EngineRunner {
    const world = World.create({ seed: o.seed ?? 1, ...(o.startTime !== undefined ? { startTime: o.startTime } : {}) });
    const remote = new MockRemote();
    const script = o.script ?? new Script();
    const adapter = new MockFlowAdapter(remote, world.clock, script, () => world.rng.next());
    const base = defaultBatchConfig(o.config);
    const config: BatchConfig = {
      ...base,
      scheduling: { ...base.scheduling, ...(o.scheduling ?? {}) },
      retry: { ...base.retry, ...(o.retry ?? {}) },
    };
    const assets = o.assets ?? remote.library;
    const limits = adapter.capabilities().referenceLimits;
    const a = analyze(o.prompts, {
      kind: config.kind, ...(config.video ? { video: config.video } : {}), references: config.references,
      maxReferencesPerJob: referenceListCap(config, limits), imageGlobalLimits: limits.image, assets,
    });
    if (a.hasErrors) throw new Error(`prompts invalid: ${a.diagnostics.filter(d => d.severity === 'error').map(d => d.code).join(',')}`);
    const ctx: EngineContext = { now: world.clock.now(), rng: () => world.rng.next(), newId: k => world.ids.next(k), adapter: { submitIsIdempotent: adapter.capabilities().submitIsIdempotent, supportsAbort: adapter.capabilities().supportsAbort } };
    const state = buildQueueState({ batchId: 'batch_test' as BatchId, config, folder: batchFolder(config.download.folderRoot, config.kind, 'test'), prompts: a.prompts, resolved: a.resolved, assets }, ctx);
    return new EngineRunner(world, remote, script, adapter, state);
  }

  get clock() { return this.world.clock; }
  job(key: string): Job {
    const j = Object.values(this.state.jobs).find(x => x.key === key);
    if (!j) throw new Error(`no job ${key}`);
    return j;
  }
  statuses(): Record<string, string> { return Object.fromEntries(Object.values(this.state.jobs).map(j => [j.key, j.status])); }

  private ctx(): EngineContext {
    const caps = this.adapter.capabilities();
    return { now: this.world.clock.now(), rng: () => this.world.rng.next(), newId: k => this.world.ids.next(k), adapter: { submitIsIdempotent: caps.submitIsIdempotent, supportsAbort: caps.supportsAbort }, ownerId: `worker${this.epoch}` };
  }

  // ───────────── dispatch ─────────────
  dispatch(event: EngineEvent): { changes: Change[]; effects: Effect[] } {
    if (this.log.length > 50_000) throw new Error(`runaway: ${this.log.length} events; last=${JSON.stringify(this.log.slice(-4).map(l => [l.at, l.event.type, l.effects.map(e => e.type)]))}`);
    const prev = this.state;
    const res = reduce(prev, event, this.ctx());
    this.state = res.state;
    this.world.observe(res.state);
    const bad = this.world.invariants();
    if (bad.length) { const m = `after ${event.type}: ${bad.join(' | ')}`; this.errors.push(m); throw new Error(`invariant violation ${m}`); }
    this.checkNoStuck(res.effects);
    this.log.push({ at: this.world.clock.now(), event, effects: res.effects, changes: res.changes });
    for (const c of res.changes) if (c.entity === 'download') this.downloadTasks.push(c.create);
    for (const e of res.effects) {
      this.effectsSeen.push(e);
      if (e.type === 'launch' && e.step === 'submit') this.launchSnapshots.push({ at: this.world.clock.now(), running: this.state.batch.counts.running, level: this.state.batch.throttle.level, jobKey: (this.state.jobs[e.jobId] as Job).key });
      this.run(e);
    }
    return { changes: res.changes, effects: res.effects };
  }

  /** "No stuck batch" (spec §5.3): a running batch must have activity or a wake. */
  private checkNoStuck(effects: Effect[]): void {
    const b = this.state.batch;
    if (b.status !== 'running') return;
    const jobs = Object.values(this.state.jobs);
    const active = jobs.some(j => j.lease) || jobs.some(j => j.status === 'running') || jobs.some(j => j.status === 'pending' && j.deps.every(d => this.state.jobs[d]?.status === 'succeeded'));
    if (!active && !effects.some(e => e.type === 'wake')) this.errors.push('no-stuck: running batch without activity or wake');
  }

  private run(e: Effect): void {
    const epoch = this.epoch;
    switch (e.type) {
      case 'wake': this.scheduleWake(e.at); break;
      case 'launch': if (this.holdLaunches) break; if (e.step === 'submit') void this.runSubmit(e.jobId, e.token, epoch); else void this.runPoll(e.jobId, e.token, epoch); break;
      case 'cancelRemote': void this.runCancel(e.jobId, e.token, e.remoteRef, epoch); break;
      case 'abort': { const f = this.inflight.get(e.token); if (f) { f.abortedBy = 'stop'; f.ac.abort(); } break; }
      default: break;
    }
  }

  private scheduleWake(at: number): void {
    const epoch = this.epoch;
    const key = Math.max(at, this.world.clock.now());
    if (this.wakes.has(key)) return;
    this.wakes.add(key);
    this.world.clock.setTimeout(() => { this.wakes.delete(key); if (epoch === this.epoch) this.dispatch({ type: 'Tick' }); }, key - this.world.clock.now());
  }

  private callCtx(job: Job, token: string, timeoutMs: number): { ctx: CallContext; ac: AbortController; done: () => void } {
    const ac = new AbortController();
    const rec: { ac: AbortController; abortedBy?: 'stop' | 'timeout' | 'worker' } = { ac };
    this.inflight.set(token, rec);
    const t = this.world.clock.setTimeout(() => { rec.abortedBy = rec.abortedBy ?? 'timeout'; ac.abort(); }, timeoutMs);
    return { ctx: { signal: ac.signal, idempotencyKey: job.idempotencyKey, now: () => this.world.clock.now() }, ac, done: () => { this.world.clock.clearTimeout(t); this.inflight.delete(token); } };
  }

  private toResult(r: AdapterResult): JobResult {
    const outputs: JobOutput[] = r.outputs.map(o => ({
      id: this.world.ids.next('output') as OutputId, kind: o.kind, mime: o.mime, mediaRef: o.mediaRef, blobKey: this.world.ids.next('blob') as BlobKey,
    }));
    return { outputs, completedAt: this.world.clock.now() };
  }

  private async runSubmit(jobId: JobId, token: LeaseToken, epoch: number): Promise<void> {
    const job = this.state.jobs[jobId] as Job;
    const refs = resolveReferences(this.state, job);
    if (!refs.ok) {
      this.dispatch({ type: 'JobFailed', jobId, token, phase: 'submit', error: { code: 'INVALID_REQUEST', message: refs.message, acceptance: 'not_accepted', detail: { engineCode: refs.code } } });
      return;
    }
    // persist-then-act: the dispatch marker is committed before the adapter is called
    this.dispatch({ type: 'StepStarted', jobId, token, step: 'submit' });
    const cur = this.state.jobs[jobId] as Job;
    if (cur.lease?.token !== token) return; // stale: the call must not be made
    const timeoutMs = this.state.batch.config.scheduling.callTimeoutMs;
    const { ctx, done } = this.callCtx(cur, token, timeoutMs);
    const req: GenerationRequest = { kind: cur.request.kind, prompt: cur.request.segments, references: refs.references, model: cur.request.model, aspect: cur.request.aspect, options: {}, ...(cur.request.video ? { video: cur.request.video } : {}) };
    const unresolvedSeq = cur.uncertain && cur.uncertain.phase === 'submit' && cur.remoteRef === undefined ? cur.uncertain.submissionSeq : undefined;
    this.submitCalls.push({ key: cur.idempotencyKey, at: this.world.clock.now(), jobId, dispatchedAt: cur.dispatchedAt, ...(unresolvedSeq !== undefined ? { unresolvedSeq } : {}) });
    if (cur.dispatchedAt === undefined) this.errors.push(`invariant 11: submit called for ${cur.key} without a committed dispatch marker`);
    try {
      const out = await this.adapter.submit(req, ctx);
      if (epoch !== this.epoch) return;
      done();
      if (out.kind === 'accepted') this.dispatch({ type: 'JobAccepted', jobId, token, remoteRef: out.remoteRef, ...(out.pollAfterMs !== undefined ? { pollAfterMs: out.pollAfterMs } : {}) });
      else this.dispatch({ type: 'JobSucceeded', jobId, token, result: this.toResult(out.result) });
    } catch (err) {
      const rec = this.inflight.get(token);
      const abortedBy = rec?.abortedBy;
      done();
      if (epoch !== this.epoch) return;
      const c = classifySubmitError(err, { dispatched: true, ...(abortedBy ? { abortedBy } : {}) });
      this.dispatch({ type: 'JobFailed', jobId, token, phase: 'submit', error: c.error });
    }
  }

  private async runPoll(jobId: JobId, token: LeaseToken, epoch: number): Promise<void> {
    const job = this.state.jobs[jobId] as Job;
    const { ctx, done } = this.callCtx(job, token, this.state.batch.config.scheduling.callTimeoutMs);
    try {
      const out = await this.adapter.poll(job.remoteRef as string, ctx);
      if (epoch !== this.epoch) return;
      done();
      if (out.kind === 'pending') this.dispatch({ type: 'JobPollPending', jobId, token, ...(out.progress ? { progress: out.progress } : {}), ...(out.pollAfterMs !== undefined ? { pollAfterMs: out.pollAfterMs } : {}) });
      else this.dispatch({ type: 'JobSucceeded', jobId, token, result: this.toResult(out.result) });
    } catch (err) {
      const abortedBy = this.inflight.get(token)?.abortedBy;
      done();
      if (epoch !== this.epoch) return;
      const error: FlowError = normalizePollError(err, abortedBy);
      this.dispatch({ type: 'JobFailed', jobId, token, phase: 'poll', error });
    }
  }

  private async runCancel(jobId: JobId, token: LeaseToken, remoteRef: string, epoch: number): Promise<void> {
    const job = this.state.jobs[jobId] as Job;
    const { done } = this.callCtx(job, token, this.state.batch.config.scheduling.callTimeoutMs);
    try {
      await this.adapter.cancel(remoteRef);
      if (epoch !== this.epoch) return;
      done();
      this.dispatch({ type: 'JobCancelConfirmed', jobId, token, proof: 'remote_cancelled' });
    } catch (err) {
      done();
      if (epoch !== this.epoch) return;
      this.dispatch({ type: 'JobFailed', jobId, token, phase: 'poll', error: normalizePollError(err) });
    }
  }

  // ───────────── driving time ─────────────
  private async flush(): Promise<void> { for (let i = 0; i < 3; i++) await new Promise<void>(r => setImmediate(r)); }

  async advance(ms: number): Promise<void> {
    const target = this.world.clock.now() + ms;
    for (let guard = 0; guard < 200_000; guard++) {
      await this.flush();
      const n = this.world.clock.nextTimerAt();
      if (n === undefined || n > target) break;
      await this.world.clock.advance(Math.max(0, n - this.world.clock.now()));
    }
    await this.world.clock.advance(target - this.world.clock.now());
    await this.flush();
    this.assertHealthy();
  }

  /** Advance until the batch is in one of `until` statuses (or `maxMs` of fake time passes). */
  async runUntil(until: (s: QueueState) => boolean, maxMs = 3_600_000, step = 500): Promise<void> {
    let spent = 0;
    while (!until(this.state) && spent < maxMs) { await this.advance(step); spent += step; }
    this.assertHealthy();
  }

  async runToRest(maxMs = 3_600_000): Promise<void> {
    await this.runUntil(s => ['completed', 'stopped'].includes(s.batch.status) || (s.batch.status === 'paused_system') || s.batch.status === 'paused', maxMs);
  }

  start(): void { this.dispatch({ type: 'StartBatch' }); this.dispatch({ type: 'Tick' }); }

  /** Simulated worker death: in-flight steps vanish without emitting events; remote state and reducer state survive. */
  kill(): void {
    this.epoch += 1;
    this.inflight.clear();
    this.wakes.clear();
  }

  /**
   * AT-IDEM-05 / spec §9.1 Rule K, checked from what each submit call saw: the SAME key may be used again only while a submission
   * is unresolved (an unknown outcome not yet resolved by acceptance or dismissal), and a NEW key may not be minted while one is.
   * (A launch that never dispatched makes no call, so T6a is invisible here by design: it cannot reuse a key that was called.)
   */
  keyReuseViolations(): string[] {
    const v: string[] = [];
    const last = new Map<JobId, { key: string }>();
    for (const c of this.submitCalls) {
      const prev = last.get(c.jobId);
      const seq = Number(/:s(\d+)$/.exec(c.key)?.[1]);
      if (c.unresolvedSeq !== undefined && seq !== c.unresolvedSeq) v.push(`${c.key}: a new key was minted while submission s${c.unresolvedSeq} was unresolved`);
      if (prev && prev.key === c.key && c.unresolvedSeq !== seq) v.push(`${c.key}: key reused without an unresolved submission`);
      last.set(c.jobId, { key: c.key });
    }
    return v;
  }
  /**
   * AT-AMB-27: `uncertain` (an unresolved submission) is cleared ONLY by acceptance (JobAccepted/JobSucceeded), the user's dismiss, or a
   * confirmed remote cancel. A later definitive rejection never clears it. Scans every job change in the log.
   */
  lineageViolations(): string[] {
    const v: string[] = [];
    for (const l of this.log) {
      for (const c of l.changes) {
        if (c.entity !== 'job' || !c.before) continue;
        const was = c.before.uncertain?.phase === 'submit' && c.before.remoteRef === undefined;
        if (!was || c.after.uncertain !== undefined) continue;
        const e = l.event;
        const ok = e.type === 'JobAccepted' || e.type === 'JobSucceeded' || e.type === 'JobCancelConfirmed' || (e.type === 'ResolveIndeterminate' && (e.action === 'dismiss' || e.action === 'resume_poll'));
        if (!ok) v.push(`${c.after.key}: unresolved submission s${c.before.uncertain?.submissionSeq} cleared by ${e.type}`);
      }
    }
    return v;
  }

  /** Compact transition history of one job (debugging aid for property-test failures). */
  history(jobId: JobId): string[] {
    const out: string[] = [];
    for (const l of this.log) for (const c of l.changes) {
      if (c.entity !== 'job' || c.after.id !== jobId) continue;
      const ev = l.event as { type: string; phase?: string; action?: string; error?: { code: string; acceptance?: string } };
      out.push(`t+${l.at - 1_700_000_000_000} ${ev.type}${ev.phase ? '/' + ev.phase : ''}${ev.action ? '/' + ev.action : ''}${ev.error ? ' ' + ev.error.code + ':' + ev.error.acceptance : ''}  ${c.before?.status ?? 'new'}->${c.after.status}  keyReuse ${c.before?.keyReuse}->${c.after.keyReuse} seq ${c.before?.submissionSeq}->${c.after.submissionSeq} att ${c.before?.attempts}->${c.after.attempts}`);
    }
    return out;
  }

  assertHealthy(): void {
    if (this.errors.length) throw new Error(`runner errors:\n${this.errors.join('\n')}`);
  }
}
