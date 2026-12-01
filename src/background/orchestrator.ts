/**
 * Orchestrator (background-lifecycle §3–§4): the single writer. Loads a batch from IndexedDB, applies the pure reducer,
 * persists the result with CAS, then runs the effects as short, persisted steps. Memory is only a cache of the database.
 *
 * Submit-step order (§3.1, mandatory): T1 commit → StepStarted commit (dispatch marker) → adapter.submit → outcome commit.
 */
import type {
  BatchId, BlobKey, EngineContext, FlowError, Job, JobId, JobOutput, JobResult, LeaseToken, OutputId, QueueState,
} from '../core/types';
import type { Change, Effect, EngineEvent } from '../core/engine/events';
import { reduce } from '../core/engine/reduce';
import { classifySubmitError, normalizePollError } from '../core/engine/classify';
import { resolveReferences } from '../core/engine/request';
import type { AdapterResult, CallContext, FlowAdapter, GenerationRequest } from '../adapters/flow/FlowAdapter';
import type { BroadcastPort, Clock, CrashPort, IdGen, LockPort, Rng, TimerPort, WakePort } from '../ports';
import { ConflictError, NON_TERMINAL_DL, type Store } from '../infra/idb/store';
import { isQuotaError, type BlobRow } from '../infra/idb/schema';

export const TICK_ALARM = 'tat:tick';
export const ORCH_LOCK = 'tat-orchestrator';
const TICK_BUDGET_MS = 180_000;
const SESSION_PROBE_EVERY_MS = 30_000;

export interface DownloadDriver {
  tick(): Promise<boolean>;
  kick(): void;
  nextDueAt(): Promise<number | undefined>;
  recover(): Promise<void>;
}

export interface OrchestratorDeps {
  store: Store;
  clock: Clock;
  rng: Rng;
  ids: IdGen;
  timers: TimerPort;
  wake: WakePort;
  locks: LockPort;
  broadcast: BroadcastPort;
  adapter: FlowAdapter;
  crash?: CrashPort;
  ownerId: string;
}

export interface ApplyResult {
  state: QueueState;
  changes: Change[];
  effects: Effect[];
  /** The reducer ignored the event (stale token or invalid in the current state). */
  ignored: boolean;
  /** Ignored because the event is not valid in the current state (commands reply INVALID_STATE). */
  invalidReason?: string;
}

/** Thrown by a CrashInjector in tests: the "worker" dies at that boundary. */
function isSimulatedCrash(e: unknown): boolean { return e instanceof Error && e.name === 'SimulatedCrash'; }

export class Orchestrator {
  downloads!: DownloadDriver;
  /** Housekeeping run at the end of each tick (retention, journal pruning); rate-limited by the callee. */
  afterTick?: () => Promise<void>;
  /** Operations in progress that are not waiting on the adapter (tests use it to detect quiescence). */
  busy = 0;
  /** Set when a simulated crash killed this instance: every continuation becomes a no-op. */
  dead = false;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly cache = new Map<BatchId, QueueState>();
  private readonly inflight = new Map<string, { ac: AbortController; abortedBy?: 'stop' | 'timeout' | 'worker' }>();
  private readonly lastProbe = new Map<BatchId, number>();
  private wakeTimer?: { at: number; id: number };

  constructor(readonly d: OrchestratorDeps) {}

  private get now(): number { return this.d.clock.now(); }
  private hit(b: string): void { this.d.crash?.hit(b); }

  async track<T>(fn: () => Promise<T>): Promise<T> {
    this.busy++;
    try { return await fn(); } finally { this.busy--; }
  }

  /** In-process mutual exclusion for load → reduce → commit (the worker is the only writer). */
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  ctx(): EngineContext {
    const caps = this.d.adapter.capabilities();
    return {
      now: this.now, rng: () => this.d.rng.next(), newId: k => this.d.ids.next(k),
      adapter: { submitIsIdempotent: caps.submitIsIdempotent, supportsAbort: caps.supportsAbort }, ownerId: this.d.ownerId,
    };
  }

  invalidate(batchId?: BatchId): void { if (batchId) this.cache.delete(batchId); else this.cache.clear(); }

  async state(batchId: BatchId): Promise<QueueState | undefined> {
    return this.cache.get(batchId) ?? this.d.store.loadQueueState(batchId);
  }

  /** Load → reduce → CAS commit (≤ 4 tries), then run the effects. */
  async apply(batchId: BatchId, event: EngineEvent, blobs: readonly BlobRow[] = []): Promise<ApplyResult | undefined> {
    if (this.dead) return undefined;
    const res = await this.track(() => this.serialize(() => this.commit(batchId, event, blobs)));
    if (res && !this.dead) this.runEffects(batchId, res.effects);
    return res;
  }

  private async commit(batchId: BatchId, event: EngineEvent, blobs: readonly BlobRow[]): Promise<ApplyResult | undefined> {
    for (let attempt = 0; attempt < 4; attempt++) {
      if (this.dead) return undefined;
      const state = this.cache.get(batchId) ?? await this.d.store.loadQueueState(batchId);
      if (!state) return undefined;
      const r = reduce(state, event, this.ctx());
      const ignored = r.state === state;
      const invalid = r.changes.find(c => c.entity === 'journal' && c.type === 'invalid_event');
      try {
        const saved = await this.d.store.commitReduce(r.state, r.changes, this.now, ignored ? [] : blobs);
        this.cache.set(batchId, saved);
        if (!ignored) this.d.broadcast.post({ store: 'batches', ids: [batchId], rev: saved.batch.rev });
        return {
          state: saved, changes: r.changes, effects: r.effects, ignored,
          ...(invalid && invalid.entity === 'journal' ? { invalidReason: String((invalid.data as { why?: string }).why ?? 'invalid') } : {}),
        };
      } catch (e) {
        this.cache.delete(batchId);
        if (e instanceof ConflictError) continue;
        if (isQuotaError(e) && event.type !== 'StorageFull') {
          // §4: StorageFull ⇒ paused_system(STORAGE_FULL); nothing already stored is lost
          const s2 = await this.d.store.loadQueueState(batchId);
          if (!s2) return undefined;
          const r2 = reduce(s2, { type: 'StorageFull' }, this.ctx());
          const saved = await this.d.store.commitReduce(r2.state, r2.changes, this.now).catch(() => s2);
          this.cache.set(batchId, saved);
          return { state: saved, changes: r2.changes, effects: r2.effects, ignored: true };
        }
        throw e;
      }
    }
    await this.d.store.appendJournal({ at: this.now, batchId, type: 'cas_gave_up', data: { event: event.type } }).catch(() => undefined);
    return undefined;
  }

  // ───────────── effects ─────────────

  private runEffects(batchId: BatchId, effects: readonly Effect[]): void {
    for (const e of effects) {
      switch (e.type) {
        case 'launch':
          if (e.step === 'submit') void this.step(() => this.runSubmit(batchId, e.jobId, e.token));
          else void this.step(() => this.runPoll(batchId, e.jobId, e.token));
          break;
        case 'cancelRemote': void this.step(() => this.runCancel(batchId, e.jobId, e.token, e.remoteRef)); break;
        case 'abort': { const f = this.inflight.get(e.token); if (f) { f.abortedBy = 'stop'; f.ac.abort(); } break; }
        case 'wake': this.wakeAt(e.at); break;
        case 'kickDownloads': this.downloads.kick(); break;
        case 'probeSession': void this.step(() => this.probeSession(batchId, true)); break;
      }
    }
  }

  /** Runs one step; a simulated crash kills this instance, anything else is journaled (leases expire and are reclaimed). */
  private async step(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      if (isSimulatedCrash(e)) { this.kill(); return; }
      await this.d.store.appendJournal({ at: this.now, type: 'step_error', data: { message: e instanceof Error ? e.message : String(e) } }).catch(() => undefined);
    }
  }

  private callCtx(job: Job, token: string): { ctx: CallContext; done: () => 'stop' | 'timeout' | 'worker' | undefined } {
    const ac = new AbortController();
    const rec: { ac: AbortController; abortedBy?: 'stop' | 'timeout' | 'worker' } = { ac };
    this.inflight.set(token, rec);
    const ms = (this.cache.get(job.batchId)?.batch.config.scheduling.callTimeoutMs) ?? 25_000;
    const t = this.d.timers.setTimeout(() => { rec.abortedBy = rec.abortedBy ?? 'timeout'; ac.abort(); }, ms);
    return {
      ctx: { signal: ac.signal, idempotencyKey: job.idempotencyKey, now: () => this.now },
      done: () => { this.d.timers.clearTimeout(t); this.inflight.delete(token); return rec.abortedBy; },
    };
  }

  /** Adapter outputs → JobResult + blob rows. Outputs without bytes or a direct URL get a blobKey to be re-acquired (§6.2). */
  materialize(batchId: BatchId, r: AdapterResult): { result: JobResult; blobs: BlobRow[] } {
    const blobs: BlobRow[] = [];
    const outputs: JobOutput[] = r.outputs.map(o => {
      const id = this.d.ids.next('output') as OutputId;
      const needsKey = o.bytes !== undefined || o.directUrl === undefined;
      const blobKey = needsKey ? (this.d.ids.next('blob') as BlobKey) : undefined;
      if (o.bytes && blobKey) {
        blobs.push({ key: blobKey, kind: 'output', blob: o.bytes, size: o.bytes.size, mime: o.mime, batchId, outputId: id, createdAt: this.now, lastAccessAt: this.now });
      }
      return {
        id, kind: o.kind, mime: o.mime, mediaRef: o.mediaRef,
        ...(o.directUrl !== undefined ? { directUrl: o.directUrl } : {}), ...(blobKey ? { blobKey } : {}),
        ...(o.width !== undefined ? { width: o.width } : {}), ...(o.height !== undefined ? { height: o.height } : {}),
        ...(o.durationSec !== undefined ? { durationSec: o.durationSec } : {}), ...(o.displayName !== undefined ? { displayName: o.displayName } : {}),
      };
    });
    return { result: { outputs, completedAt: this.now, ...(r.meta !== undefined ? { adapterMeta: r.meta } : {}) }, blobs };
  }

  private async runSubmit(batchId: BatchId, jobId: JobId, token: LeaseToken): Promise<void> {
    this.hit('afterT1');
    const st = await this.state(batchId);
    const job = st?.jobs[jobId];
    if (!st || !job || job.lease?.token !== token) return;
    const refs = resolveReferences(st, job);
    if (!refs.ok) {
      await this.apply(batchId, { type: 'JobFailed', jobId, token, phase: 'submit', error: { code: 'INVALID_REQUEST', message: refs.message, acceptance: 'not_accepted', detail: { engineCode: refs.code } } });
      return;
    }
    // persist-then-act: the dispatch marker is committed BEFORE the adapter is called (invariant 11)
    const started = await this.apply(batchId, { type: 'StepStarted', jobId, token, step: 'submit' });
    const cur = started?.state.jobs[jobId];
    if (!started || started.ignored || !cur || cur.lease?.token !== token || cur.dispatchedAt === undefined) return;
    this.hit('afterDispatchMarker');
    const { ctx, done } = this.callCtx(cur, token);
    const req: GenerationRequest = {
      kind: cur.request.kind, prompt: cur.request.segments, references: refs.references, model: cur.request.model, aspect: cur.request.aspect,
      options: { ...st.batch.config.adapterOptions, jobLabel: `prompt ${cur.promptIndex + 1}${cur.variant > 1 ? ` (variant ${cur.variant})` : ''}` },
      ...(cur.request.video ? { video: cur.request.video } : {}),
    };
    let outcome: Awaited<ReturnType<FlowAdapter['submit']>>;
    try {
      outcome = await this.d.adapter.submit(req, ctx);
    } catch (err) {
      const abortedBy = done();
      if (this.dead) return;
      const c = classifySubmitError(err, { dispatched: true, ...(abortedBy ? { abortedBy } : {}) });
      await this.apply(batchId, { type: 'JobFailed', jobId, token, phase: 'submit', error: c.error });
      return;
    }
    done();
    if (this.dead) return;
    this.hit('afterAdapterAccept');
    if (outcome.kind === 'accepted') {
      await this.apply(batchId, { type: 'JobAccepted', jobId, token, remoteRef: outcome.remoteRef, ...(outcome.pollAfterMs !== undefined ? { pollAfterMs: outcome.pollAfterMs } : {}) });
      this.hit('afterJobAccepted');
    } else {
      const { result, blobs } = this.materialize(batchId, outcome.result);
      this.hit('beforeW3');
      await this.apply(batchId, { type: 'JobSucceeded', jobId, token, result }, blobs);
      this.hit('afterW3');
    }
  }

  private async runPoll(batchId: BatchId, jobId: JobId, token: LeaseToken): Promise<void> {
    const st = await this.state(batchId);
    const job = st?.jobs[jobId];
    if (!job || job.lease?.token !== token || !job.remoteRef) return;
    const { ctx, done } = this.callCtx(job, token);
    let out: Awaited<ReturnType<FlowAdapter['poll']>>;
    try {
      out = await this.d.adapter.poll(job.remoteRef, ctx);
    } catch (err) {
      const abortedBy = done();
      if (this.dead) return;
      const error: FlowError = normalizePollError(err, abortedBy === 'stop' ? undefined : abortedBy);
      await this.apply(batchId, { type: 'JobFailed', jobId, token, phase: 'poll', error });
      return;
    }
    done();
    if (this.dead) return;
    this.hit('afterPollResultBeforeCommit');
    if (out.kind === 'pending') {
      await this.apply(batchId, { type: 'JobPollPending', jobId, token, ...(out.progress ? { progress: out.progress } : {}), ...(out.pollAfterMs !== undefined ? { pollAfterMs: out.pollAfterMs } : {}) });
    } else {
      const { result, blobs } = this.materialize(batchId, out.result);
      this.hit('beforeW3');
      await this.apply(batchId, { type: 'JobSucceeded', jobId, token, result }, blobs);
      this.hit('afterW3');
    }
  }

  private async runCancel(batchId: BatchId, jobId: JobId, token: LeaseToken, remoteRef: string): Promise<void> {
    const st = await this.state(batchId);
    const job = st?.jobs[jobId];
    if (!job || job.lease?.token !== token) return;
    const { ctx, done } = this.callCtx(job, token);
    try {
      if (!this.d.adapter.cancel) throw { code: 'INVALID_REQUEST', message: 'adapter cannot cancel' } satisfies FlowError;
      await this.d.adapter.cancel(remoteRef, ctx);
    } catch (err) {
      done();
      if (this.dead) return;
      await this.apply(batchId, { type: 'JobFailed', jobId, token, phase: 'poll', error: normalizePollError(err) });
      return;
    }
    done();
    if (this.dead) return;
    await this.apply(batchId, { type: 'JobCancelConfirmed', jobId, token, proof: 'remote_cancelled' });
  }

  /**
   * NEEDS_SESSION auto-resume (TD-17): a successful connect() resumes the batch. Rate-limited per batch.
   * `pauseOnFailure` (R6, startup): a failed probe pauses a still-running batch as NEEDS_SESSION through the reducer.
   */
  private async probeSession(batchId: BatchId, force = false, pauseOnFailure = false): Promise<void> {
    const last = this.lastProbe.get(batchId) ?? -Infinity;
    if (!force && this.now - last < SESSION_PROBE_EVERY_MS) return;
    this.lastProbe.set(batchId, this.now);
    const ac = new AbortController();
    const t = this.d.timers.setTimeout(() => ac.abort(), 25_000);
    try {
      await this.d.adapter.connect({ signal: ac.signal, idempotencyKey: `probe:${batchId}`, now: () => this.now });
      this.d.timers.clearTimeout(t);
      if (!this.dead) await this.apply(batchId, { type: 'SessionRestored' });
    } catch (e) {
      this.d.timers.clearTimeout(t);
      if (pauseOnFailure && !this.dead) {
        await this.apply(batchId, { type: 'SessionCheckFailed', error: normalizePollError(e, ac.signal.aborted ? 'timeout' : undefined) });
      }
      this.wakeAt(this.now + SESSION_PROBE_EVERY_MS);
    }
  }

  // ───────────── wakes and ticks ─────────────

  /** Keep the EARLIEST pending in-process wake; the 30 s alarm covers a stopped worker. */
  wakeAt(at: number): void {
    if (this.dead) return;
    const when = Math.max(at, this.now);
    if (this.wakeTimer && this.wakeTimer.at <= when) return;
    if (this.wakeTimer) this.d.wake.cancel(`tick@${this.wakeTimer.id}`);
    const id = (this.wakeTimer?.id ?? 0) + 1;
    this.wakeTimer = { at: when, id };
    this.d.wake.scheduleAt(`tick@${id}`, when);
  }

  /** Called by the wake port when an in-process timer fires. */
  onWake(): void {
    this.wakeTimer = undefined;
    void this.tick();
  }

  async tick(): Promise<void> {
    if (this.dead) return;
    try {
      await this.tickBody();
    } catch (e) {
      if (isSimulatedCrash(e)) { this.kill(); return; }
      await this.d.store.appendJournal({ at: this.now, type: 'tick_error', data: { message: e instanceof Error ? e.message : String(e) } }).catch(() => undefined);
      this.wakeAt(this.now + 5_000);
    }
  }

  private async tickBody(): Promise<void> {
    await this.track(async () => {
      await this.d.locks.withLock(ORCH_LOCK, { ifAvailable: true }, async () => {
        const deadline = this.now + TICK_BUDGET_MS;
        for (let round = 0; round < 8 && this.now < deadline && !this.dead; round++) {
          let progressed = false;
          for (const b of await this.d.store.activeBatches()) {
            const r = await this.apply(b.id, { type: 'Tick' });
            if (r && !r.ignored && r.changes.some(c => c.entity !== 'journal')) progressed = true;
            if (b.status === 'paused_system' && b.pauseReason === 'NEEDS_SESSION') void this.step(() => this.probeSession(b.id));
          }
          if (await this.downloads.tick()) progressed = true;
          if (!progressed) break;
        }
        if (this.dead) return;
        if (this.afterTick) await this.afterTick();
        const dl = await this.downloads.nextDueAt();
        if (dl !== undefined) this.wakeAt(dl);
        await this.ensureAlarm();
        await this.d.store.setMeta('lastTickAt', this.now);
      });
    });
  }

  /** The periodic safety-net alarm exists while any batch or download task is non-terminal (§3). */
  async ensureAlarm(): Promise<void> {
    const active = (await this.d.store.activeBatches()).length > 0;
    const tasks = active ? [] : await this.d.store.nonTerminalTasks();
    if (active || tasks.some(t => NON_TERMINAL_DL.includes(t.status))) await this.d.wake.ensurePeriodic(TICK_ALARM, 0.5);
    else await this.d.wake.clearPeriodic(TICK_ALARM);
  }

  /** Recovery R1–R8 (§4). Idempotent; runs under the orchestrator lock. */
  async recover(reason: 'installed' | 'startup' | 'wake' | 'update'): Promise<void> {
    await this.track(async () => {
      await this.d.locks.withLock(ORCH_LOCK, { ifAvailable: false }, async () => {
        this.invalidate();
        await this.ensureAlarm();                                         // R2
        for (const b of await this.d.store.activeBatches()) {             // R3 + R4: Tick reclaims expired step leases by evidence
          await this.apply(b.id, { type: 'Tick' });
        }
        await this.downloads.recover();                                   // R5
        if (reason === 'startup' || reason === 'installed') {                // R6, per job: only batches with work for a session adapter
          for (const b of await this.d.store.activeBatches()) {
            if (b.status === 'running' && await this.batchNeedsSession(b.id)) void this.step(() => this.probeSession(b.id, true, true));
          }
        }
        await this.d.store.appendJournal({ at: this.now, type: 'recovered', data: { reason } });
        this.d.broadcast.post({ store: 'meta', ids: ['recovered'] });       // R8
      });
    });
    void this.tick();
  }

  /** Does a job of `model` need a signed-in session? Asked of the adapter that owns the job (the router splits by model). */
  needsSession(model: string): boolean {
    const a = this.d.adapter;
    return a.needsSessionFor ? a.needsSessionFor(model) : a.capabilities().needsSession;
  }

  /** R6: does the batch still have work (pending or running jobs) for an adapter that needs a session? */
  private async batchNeedsSession(batchId: BatchId): Promise<boolean> {
    const st = await this.state(batchId);
    if (!st) return false;
    return Object.values(st.jobs).some(j => (j.status === 'pending' || j.status === 'running') && this.needsSession(j.request.model));
  }

  /** Simulated worker death (tests): in-flight steps vanish without emitting events; the database survives. */
  kill(): void {
    this.dead = true;
    for (const f of this.inflight.values()) { f.abortedBy = 'worker'; f.ac.abort(); }
    this.inflight.clear();
    this.cache.clear();
    if (this.wakeTimer) this.d.wake.cancel(`tick@${this.wakeTimer.id}`);
    this.wakeTimer = undefined;
  }
}
