/**
 * MockFlowAdapter: a thin, stateless façade over MockRemote obeying the adapter rules (flow-adapter-spec §2).
 * The ONLY FlowAdapter implementation until gate G1. No network access of any kind.
 */
import type { AssetRef, FlowError, FlowErrorCode } from '../../core/types';
import type {
  AdapterCapabilities, AdapterResult, CallContext, FlowAdapter, GenerationRequest, PollOutcome, SessionInfo, SubmitOutcome,
} from '../flow/FlowAdapter';
import type { MockRemote, RemoteJob } from './remote';
import { matches, type Script } from './script';

export interface MockTimers {
  now(): number;
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(id: number): void;
}

function flowError(code: FlowErrorCode, message: string, acceptance: 'not_accepted' | 'unknown', retryAfterMs?: number): FlowError {
  return { code, message, acceptance, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
}

/** Non-FlowError thrown when a call is aborted (what fetch-like code throws). */
function abortError(): Error { const e = new Error('aborted'); e.name = 'AbortError'; return e; }

export class MockFlowAdapter implements FlowAdapter {
  constructor(private readonly remote: MockRemote, private readonly timers: MockTimers, private readonly script: Script, private readonly rng: () => number = () => 0.5) {
    if (script.library.length) remote.seedLibrary(script.library);
  }

  capabilities(): AdapterCapabilities {
    return {
      id: 'mock', kinds: ['image', 'video'], needsSession: true, submitIsIdempotent: this.script.idempotentFlag,
      supportsAbort: this.script.cancelFlag, supportsDirectUrl: false, maxReferencesPerJob: 100, referenceLimits: { image: { perSlot: 100, total: 100 }, video: { refs: 8 } }, referenceRoles: ['reference', 'start', 'end'],
      models: [{ id: 'mock-image', kind: 'image', label: 'Mock image' }, { id: 'mock-video', kind: 'video', label: 'Mock video' }],
    };
  }

  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(abortError());
      const id = this.timers.setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
      const onAbort = (): void => { this.timers.clearTimeout(id); reject(abortError()); };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private untilAborted(signal: AbortSignal): Promise<never> {
    return new Promise((_, reject) => {
      if (signal.aborted) return reject(abortError());
      signal.addEventListener('abort', () => reject(abortError()), { once: true });
    });
  }

  private hangs(phase: 'submit' | 'poll', c: { jobKey: string; prompt: string; kind: 'image' | 'video' }): boolean {
    return this.script.rules.some(r => r.type === 'hang' && r.phase === phase && matches(r.match, c));
  }

  private jobKeyOf(idempotencyKey: string): string { return idempotencyKey.split(':')[1] ?? idempotencyKey; }
  private promptOf(req: GenerationRequest): string { return req.prompt.map(s => (s.t === 'text' ? s.text : '')).join(''); }

  private window(): void {
    const now = this.timers.now();
    for (const r of this.script.rules) {
      if (r.type === 'sessionLoss' && now >= r.from && now < r.until) throw flowError('AUTH_EXPIRED', 'session lost', 'not_accepted');
      if (r.type === 'abuseBlock' && now >= r.from && now < r.until) throw flowError('ABUSE_BLOCK', 'blocked', 'not_accepted');
    }
  }

  private latencyFor(ctx: { jobKey: string; prompt: string; kind: 'image' | 'video' }): number {
    const r = this.script.find('latency', ctx);
    if (!r) return 1000;
    return Array.isArray(r.ms) ? r.ms[0] + Math.floor(this.rng() * (r.ms[1] - r.ms[0] + 1)) : r.ms;
  }

  async connect(): Promise<SessionInfo> {
    this.remote.record({ type: 'connect', at: this.timers.now() });
    this.window();
    return { sessionId: 'mock-session' };
  }

  async listAssets(): Promise<AssetRef[]> {
    this.remote.record({ type: 'list', at: this.timers.now() });
    return [...this.remote.library];
  }

  async uploadAsset(file: { name: string; mime: string; data: Blob }): Promise<AssetRef> {
    const a: AssetRef = { id: `asset_up_${this.remote.library.length + 1}` as AssetRef['id'], mediaRef: this.remote.nextAssetRef(), displayName: file.name, normalizedNames: [file.name.toLowerCase()], createdAt: this.timers.now(), kind: 'image' };
    this.remote.library.push(a);
    return a;
  }

  async submit(req: GenerationRequest, ctx: CallContext): Promise<SubmitOutcome> {
    const now = this.timers.now();
    const jobKey = this.jobKeyOf(ctx.idempotencyKey);
    const attempt = (this.remote.submitCountByJobKey[jobKey] ?? 0) + 1;
    this.remote.submitCountByJobKey[jobKey] = attempt;
    this.remote.submitCountByKey[ctx.idempotencyKey] = (this.remote.submitCountByKey[ctx.idempotencyKey] ?? 0) + 1;
    this.remote.record({ type: 'submit', at: now, idempotencyKey: ctx.idempotencyKey, jobKey });
    const c = { jobKey, prompt: this.promptOf(req), kind: req.kind, attempt };

    this.window();
    const quota = this.script.rules.find(r => r.type === 'quota');
    if (quota && quota.type === 'quota' && this.remote.totalCreated >= quota.afterCount) throw flowError('QUOTA_EXHAUSTED', 'quota exhausted', 'not_accepted');

    for (const m of req.references) {
      // references must exist on the "service": producers' media refs and library assets
      if (!m.mediaRef.startsWith('mock://asset/')) throw flowError('REFERENCE_NOT_FOUND', `unknown mediaRef ${m.mediaRef}`, 'not_accepted');
    }

    const fail = this.script.find('failOn', c);
    if (fail) throw flowError(fail.code, `scripted ${fail.code}`, fail.acceptance, fail.retryAfterMs);

    const latency = this.latencyFor(c);
    const create = (): RemoteJob => this.remote.createWork({ key: ctx.idempotencyKey, jobKey, idempotent: this.script.idempotentFlag, now: this.timers.now(), latencyMs: latency, request: req });

    if (this.hangs('submit', c)) await this.untilAborted(ctx.signal);
    const cds = this.script.find('cancelDuringSubmit', c);
    if (cds && attempt === 1) {
      if (cds.accepted) create();
      await this.untilAborted(ctx.signal).catch(() => undefined);
      throw flowError('CANCELLED', 'cancelled during submit', cds.accepted ? 'unknown' : cds.proves ? 'not_accepted' : 'unknown');
    }
    if (this.script.find('dropAfterAccept', c)) { create(); throw flowError('TRANSIENT', 'response lost', 'unknown'); }
    if (this.script.find('connectionLossAfterAccept', c)) { create(); throw flowError('TRANSIENT', 'connection reset', 'unknown'); }
    if (this.script.find('timeoutAfterAccept', c)) { create(); await this.untilAborted(ctx.signal); }

    const job = create();
    const sync = this.script.mode === 'sync' || (this.script.mode === 'mixed' && job.ref.endsWith('0'));
    if (sync) {
      await this.sleep(latency, ctx.signal);
      return { kind: 'completed', result: this.resultOf(job) };
    }
    const pa = this.script.find('pollAfter', c);
    return { kind: 'accepted', remoteRef: job.ref, ...(pa ? { pollAfterMs: pa.ms } : {}) };
  }

  private resultOf(job: RemoteJob): AdapterResult {
    return { outputs: this.remote.outputsFor(job, this.script.outputOpts) };
  }

  async poll(remoteRef: string, ctx: CallContext): Promise<PollOutcome> {
    const now = this.timers.now();
    this.remote.record({ type: 'poll', at: now, remoteRef, idempotencyKey: ctx.idempotencyKey });
    this.window();
    const job = this.remote.jobs.get(remoteRef);
    if (!job) throw flowError('REFERENCE_NOT_FOUND', 'unknown remote job', 'unknown');
    const c = { jobKey: job.jobKey, prompt: this.promptOf(job.request), kind: job.request.kind };
    job.polls += 1;
    if (this.hangs('poll', c)) await this.untilAborted(ctx.signal);
    const fp = this.script.find('failPollTransient', c);
    if (fp && job.polls <= fp.n) throw flowError('TRANSIENT', 'poll failed', 'unknown');
    const fpc = this.script.find('failPoll', c);
    if (fpc && job.polls > fpc.afterPolls) throw flowError(fpc.code, `scripted poll ${fpc.code}`, 'unknown');
    if (job.cancelled) throw flowError('REFERENCE_NOT_FOUND', 'remote job was cancelled', 'unknown');
    if (now >= job.completeAt) return { kind: 'completed', result: this.resultOf(job) };
    const pa = this.script.find('pollAfter', c);
    return { kind: 'pending', progress: { pct: Math.min(99, Math.floor(((now - job.createdAt) / Math.max(1, job.completeAt - job.createdAt)) * 100)) }, ...(pa ? { pollAfterMs: pa.ms } : {}) };
  }

  async fetchAsset(output: { mediaRef: string; directUrl?: string }): Promise<Blob> {
    this.remote.record({ type: 'fetch', at: this.timers.now(), remoteRef: output.mediaRef });
    return new Blob([output.mediaRef], { type: 'image/png' });
  }

  async cancel(remoteRef: string): Promise<void> {
    this.remote.record({ type: 'cancel', at: this.timers.now(), remoteRef });
    const job = this.remote.jobs.get(remoteRef);
    if (!job) throw flowError('REFERENCE_NOT_FOUND', 'unknown remote job', 'unknown');
    const c = { jobKey: job.jobKey, prompt: this.promptOf(job.request), kind: job.request.kind };
    if (this.script.find('cancelFails', c)) throw flowError('TRANSIENT', 'cancel failed', 'unknown');
    job.cancelled = true;
    job.completeAt = Number.POSITIVE_INFINITY;
  }
}
