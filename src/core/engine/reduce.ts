/**
 * The pure reducer: reduce(state, event, ctx) → { state, changes, effects } (queue-engine-spec §5–§10, TD-01).
 * No I/O, no clock, no randomness: everything comes from `ctx`. Transition ids (T1…T14) refer to spec §5.2.
 */
import type {
  DownloadTask, EngineContext, FlowError, FlowErrorCode, Job, JobId, JobResult, LeaseToken, QueueState, SystemPauseReason,
  CancelProof, EngineErrorCode,
} from '../types';
import type { EngineEvent, ReduceResult } from './events';
import { Draft } from './draft';
import { backoffDelay, clamp, idempotencyKey, retryNotBefore } from './retry';
import { effectiveConcurrency, effectiveStagger, onSignal, onSuccess } from './throttle';
import { joinFolder, outputFileName } from '../naming/naming';

const BLOCKING = new Set(['failed', 'cancelled', 'blocked_dependency']);
const TRANSIENT_CODES = new Set<FlowErrorCode>(['TRANSIENT', 'TIMEOUT']);

export function reduce(state: QueueState, event: EngineEvent, ctx: EngineContext): ReduceResult {
  const d = new Draft(state, ctx);
  handle(d, event);
  if (!d.ignored) settle(d);
  return d.finish();
}

// ───────────────────────────── dispatch ─────────────────────────────

function handle(d: Draft, e: EngineEvent): void {
  switch (e.type) {
    case 'Tick': return tick(d);
    case 'StartBatch': return startBatch(d);
    case 'UserPause': return userPause(d);
    case 'UserResume': return userResume(d);
    case 'UserStop': return userStop(d);
    case 'UserRetryJob': return userRetry(d, [e.jobId]);
    case 'UserRetryFailed': return userRetry(d, d.ids('failed'));
    case 'UserRegenerate': return userRegenerate(d, e.jobId);
    case 'ResolveIndeterminate': return resolveIndeterminate(d, e.jobId, e.action, e.acknowledgeDuplicateRisk === true);
    case 'StepStarted': return stepStarted(d, e);
    case 'JobAccepted': return jobAccepted(d, e);
    case 'JobPollPending': return jobPollPending(d, e);
    case 'JobSucceeded': return jobSucceeded(d, e);
    case 'JobFailed': return jobFailed(d, e);
    case 'JobCancelConfirmed': return jobCancelConfirmed(d, e);
    case 'SessionRestored': return sessionRestored(d);
    case 'SessionCheckFailed': return sessionCheckFailed(d, e.error);
    case 'StorageFull': return storageFull(d);
  }
}

function invalid(d: Draft, why: string, e: { type: string }): void {
  d.ignored = true;
  d.note('invalid_event', { why, event: e.type });
}

function stale(d: Draft, e: { type: string; jobId: JobId; token: LeaseToken }, why = 'token_mismatch'): void {
  d.ignored = true;
  d.note('stale_event', { event: e.type, jobId: e.jobId, token: e.token, why });
}

/** The job addressed by a token-carrying event, or undefined (and the event is journaled as stale). */
function live(d: Draft, e: { type: string; jobId: JobId; token: LeaseToken }): Job | undefined {
  const j = d.jobs[e.jobId];
  if (!j || j.status !== 'running' || !j.lease || j.lease.token !== e.token) { stale(d, e); return undefined; }
  return j;
}

// ───────────────────────────── small helpers ─────────────────────────────

function newLease(d: Draft, step: 'submit' | 'poll' | 'finalize') {
  return {
    token: d.ctx.newId('lease') as LeaseToken,
    owner: d.ctx.ownerId ?? 'engine',
    step,
    expiresAt: d.now + d.cfg.scheduling.leaseTtlMs,
    heartbeatAt: d.now,
  };
}

function depsSucceeded(d: Draft, j: Job): boolean {
  for (const x of j.deps) if ((d.jobs[x] as Job).status !== 'succeeded') return false;
  return true;
}

function isWaiting(j: Job): boolean { return j.status === 'running' && !j.lease; }

/**
 * Polling is suspended (and every job's timeout clock stopped) while the batch is paused_system for these reasons (AD-4).
 * Polling into a missing session, an abuse block or a full disk would only fail again at the same instant.
 */
function pollsSuspended(d: Draft): boolean {
  const b = d.batch;
  return b.status === 'paused_system' && (b.pauseReason === 'NEEDS_SESSION' || b.pauseReason === 'STORAGE_FULL' || b.pauseReason === 'ABUSE_BLOCK');
}

function pollsAllowed(d: Draft): boolean {
  const b = d.batch;
  if (b.status === 'created' || b.status === 'completed') return false;
  return !pollsSuspended(d);
}

/** Submission lineage (AD-1/AD-2): a dispatched submit with unknown acceptance that is not conclusively resolved. */
function isUnresolved(j: Job): boolean {
  return j.uncertain !== undefined && j.uncertain.phase === 'submit' && j.remoteRef === undefined;
}

/** Active remote time of the current timeout window (AD-4). */
function activeMs(j: Job, now: number): number {
  return j.remoteActiveMs + (j.remoteClockSince !== undefined ? now - j.remoteClockSince : 0);
}

/** Folds the open active interval into remoteActiveMs and stops the clock. */
function stopClock(j: Job, now: number): void {
  if (j.remoteClockSince !== undefined) { j.remoteActiveMs += now - j.remoteClockSince; delete j.remoteClockSince; }
}

function pauseSystem(d: Draft, reason: SystemPauseReason): void {
  if (d.batch.status !== 'running') return;
  d.patchBatch(b => { b.status = 'paused_system'; b.pauseReason = reason; });
  if (reason === 'NEEDS_SESSION') d.effect({ type: 'probeSession' });
}

function lastErr(d: Draft, j: Job, code: FlowErrorCode | EngineErrorCode, message: string) {
  return { code, message, at: d.now, attempt: j.attempts };
}

/** Transient memory derived from state: did another job (or this one earlier) hit TRANSIENT/TIMEOUT within 30 s? */
function recentTransient(d: Draft): boolean {
  for (const j of d.all()) if (j.lastError && TRANSIENT_CODES.has(j.lastError.code as FlowErrorCode) && d.now - j.lastError.at <= 30_000) return true;
  return false;
}

function throttleSignal(d: Draft, code: FlowErrorCode): void {
  const next = onSignal(d.batch.throttle, d.cfg.scheduling, d.now, code, recentTransient(d));
  if (next !== d.batch.throttle) d.patchBatch(b => { b.throttle = next; });
}

// ───────────────────────────── dependency propagation (T7/T8) ─────────────────────────────

function reevaluate(d: Draft, ids: readonly JobId[]): void {
  const queue: JobId[] = [];
  for (const id of ids) { queue.push(id); for (const x of d.dependents[id] ?? []) queue.push(x); }
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i] as JobId;
    const j = d.job(id);
    if (j.status !== 'pending' && j.status !== 'blocked_dependency') continue;
    const blockers = j.deps.filter(x => BLOCKING.has((d.jobs[x] as Job).status));
    if (j.status === 'pending') {
      if (blockers.length === 0) continue;
      d.update(id, x => { x.status = 'blocked_dependency'; x.blockedBy = blockers; });
    } else if (blockers.length === 0) {
      d.update(id, x => { x.status = 'pending'; delete x.blockedBy; });
    } else {
      const cur = j.blockedBy ?? [];
      if (cur.length === blockers.length && cur.every((v, k) => v === blockers[k])) continue;
      d.update(id, x => { x.blockedBy = blockers; });
    }
    for (const x of d.dependents[id] ?? []) queue.push(x);
  }
}

// ───────────────────────────── terminal / resting transitions ─────────────────────────────

function strip(j: Job, now: number): void {
  delete j.lease; delete j.phase; delete j.nextPollAt; delete j.remoteCancel; delete j.blockedBy;
  stopClock(j, now);
}

/**
 * `conclusive` marks failures that legitimately close a lineage (user dismissal, empty-result protocol failure after acceptance,
 * confirmed remote cancel). Any other failure of a job with an UNRESOLVED submission becomes T13 `indeterminate`: failing it would let
 * a manual retry mint a new key and duplicate remote work (AD-1/AD-2, U-8).
 */
function failJob(d: Draft, id: JobId, code: FlowErrorCode | EngineErrorCode, message: string, opts: { conclusive?: boolean } = {}): void {
  const before = d.job(id);
  if (!opts.conclusive && isUnresolved(before)) {
    makeIndeterminate(d, id, { phase: 'submit', hadRemoteRef: false, code, message });
    return;
  }
  d.update(id, j => {
    strip(j, d.now); delete j.uncertain;
    j.status = 'failed'; j.lastError = lastErr(d, before, code, message); j.finishedAt = d.now;
  });
  reevaluate(d, [id]);
  if (code === 'CONTENT_POLICY') {
    for (const s of d.all()) {
      if (s.id !== id && s.promptIndex === before.promptIndex && s.status === 'pending' && s.attempts === 0 && s.regenOf === undefined) {
        failJob(d, s.id, 'SIBLING_POLICY_BLOCK', `A variant of prompt ${before.promptIndex + 1} was blocked by content policy.`);
      }
    }
  }
}

function cancelJob(d: Draft, id: JobId, proof: CancelProof): void {
  d.update(id, j => {
    strip(j, d.now); delete j.uncertain;
    j.status = 'cancelled'; j.cancelProof = proof; j.finishedAt = d.now;
    // AD-5: cancellation never changes attempts, launchCount or dispatchCount (no refund). Resume (T11) starts a new retry cycle.
  });
  reevaluate(d, [id]);
}

function makeIndeterminate(d: Draft, id: JobId, u: { phase: 'submit' | 'poll'; hadRemoteRef: boolean; code: FlowErrorCode | EngineErrorCode; message: string }): void {
  const before = d.job(id);
  d.update(id, j => {
    delete j.lease; delete j.phase; delete j.nextPollAt; delete j.remoteCancel;
    stopClock(j, d.now);
    j.status = 'indeterminate';
    // an existing unresolved submission keeps its original record: a later rejection is not evidence about it (AD-1)
    if (!(u.phase === 'submit' && isUnresolved(j))) j.uncertain = { phase: u.phase, submissionSeq: j.submissionSeq, hadRemoteRef: u.hadRemoteRef, cause: { code: u.code, message: u.message }, at: d.now };
    j.lastError = lastErr(d, before, u.code, u.message);
  });
  reevaluate(d, [id]);
}

function createDownloads(d: Draft, j: Job, result: JobResult): void {
  const dl = d.cfg.download;
  if (!dl.enabled) return;
  const b = d.batch;
  if (!d.cfg.scheduling.acceptLateResults && (b.status === 'stopping' || b.status === 'stopped')) return;
  const prompt = b.prompts[j.promptIndex];
  let made = 0;
  result.outputs.forEach((o, idx) => {
    const source = o.blobKey ? ({ type: 'stored', blobKey: o.blobKey } as const) : o.directUrl ? ({ type: 'directUrl', url: o.directUrl } as const) : undefined;
    if (!source) return;
    const file = outputFileName({
      template: dl.namingTemplate, promptIndex: j.promptIndex, variant: j.variant, variantsPerPrompt: d.cfg.variantsPerPrompt,
      plainText: prompt?.plainText ?? '', ...(j.request.producesName !== undefined ? { producesName: prompt?.producesDisplay ?? j.request.producesName } : {}),
      outputIndex: idx, outputCount: result.outputs.length, mime: o.mime, kind: o.kind,
    });
    // AD-6: the reducer supplies the requested name; the Download Manager assigns the final unique `filename`
    const requested = joinFolder(b.folder, '', file);
    const task: DownloadTask = {
      id: d.ctx.newId('dl') as DownloadTask['id'], rev: 0, kind: 'output', batchId: b.id, jobId: j.id, outputId: o.id,
      status: 'pending', requestedFilename: requested, filename: requested, source, strategy: 'offscreen_blob',
      urlGeneration: 0, urlRecreations: 0, attempts: 0, maxAttempts: dl.maxAttempts, notBefore: 0, createdAt: d.now, updatedAt: d.now,
    };
    d.downloads.push(task);
    made++;
  });
  if (made > 0) {
    d.patchBatch(x => { x.downloads = { ...x.downloads, total: x.downloads.total + made }; });
    d.effect({ type: 'kickDownloads' });
  }
}

function succeed(d: Draft, id: JobId, result: JobResult): void {
  const j = d.job(id);
  if (result.outputs.length === 0) { failJob(d, id, 'INTERNAL', 'adapter reported success without outputs', { conclusive: true }); return; }
  d.update(id, x => {
    strip(x, d.now); delete x.uncertain;
    x.status = 'succeeded'; x.result = result; x.finishedAt = d.now; x.pollFailures = 0;
  });
  const t = onSuccess(d.batch.throttle, d.cfg.scheduling, d.now);
  if (t !== d.batch.throttle) d.patchBatch(b => { b.throttle = t; });
  createDownloads(d, j, result);
  reevaluate(d, [id]);
}

// ───────────────────────────── remote cancel (§10, T14) ─────────────────────────────

function issueCancel(d: Draft, id: JobId, reason: 'stop' | 'timeout'): void {
  const j = d.job(id);
  if (!j.remoteRef) return;
  const lease = newLease(d, 'poll');
  d.update(id, x => {
    x.lease = lease;
    x.remoteCancel = { reason, requestedAt: x.remoteCancel?.requestedAt ?? d.now, failed: false };
  });
  d.effect({ type: 'cancelRemote', jobId: id, token: lease.token, remoteRef: j.remoteRef });
}

/** T14: poll exhausted or job timeout while a remoteRef exists. */
function exhaust(d: Draft, id: JobId, code: 'POLL_EXHAUSTED' | 'JOB_TIMEOUT'): void {
  const j = d.job(id);
  if (d.ctx.adapter.supportsAbort && j.remoteRef && j.remoteCancel?.reason !== 'timeout') {
    d.update(id, x => { delete x.lease; x.nextPollAt = x.nextPollAt ?? d.now; });
    issueCancel(d, id, 'timeout');
    return;
  }
  makeIndeterminate(d, id, { phase: 'poll', hadRemoteRef: true, code, message: code === 'JOB_TIMEOUT' ? 'job exceeded jobTimeoutMs; remote work unconfirmed' : 'too many poll failures; remote work unconfirmed' });
}

// ───────────────────────────── submit failures (§6.2, §6.3) ─────────────────────────────

/** Unknown acceptance: T4u (idempotent retry, same key) or T13 (indeterminate). */
function unknownSubmit(d: Draft, id: JobId, cause: { code: FlowErrorCode | EngineErrorCode; message: string; retryAfterMs?: number }, opts: { backoff: boolean; forceIndeterminate?: boolean }): void {
  const j = d.job(id);
  const r = d.cfg.retry;
  const canRetry = !opts.forceIndeterminate && d.ctx.adapter.submitIsIdempotent && r.onUnknownAcceptance === 'retry_same_key' && j.attempts < r.maxAttempts;
  if (!canRetry) { makeIndeterminate(d, id, { phase: 'submit', hadRemoteRef: false, code: cause.code, message: cause.message }); return; }
  const notBefore = opts.backoff ? retryNotBefore(d.now, r.backoff, j.attempts, d.ctx.rng, cause.retryAfterMs) : d.now;
  d.update(id, x => {
    delete x.lease; delete x.phase;
    x.status = 'pending'; x.keyReuse = true; x.notBefore = notBefore;
    if (!isUnresolved(x)) x.uncertain = { phase: 'submit', submissionSeq: x.submissionSeq, hadRemoteRef: false, cause: { code: cause.code, message: cause.message }, at: d.now };
    x.lastError = lastErr(d, j, cause.code, cause.message);
  });
}

function requeueAfterRejection(d: Draft, id: JobId, err: FlowError, pause: SystemPauseReason): void {
  const j = d.job(id);
  d.update(id, x => {
    delete x.lease; delete x.phase;
    // AD-1 Rule K: a proven rejection ends that submission, so the next launch mints a NEW key — unless an earlier submission is
    // still unresolved (then the key is kept). The budget is refunded; launchCount/dispatchCount keep the call (AD-5).
    x.status = 'pending'; x.attempts = Math.max(0, x.attempts - 1); x.keyReuse = isUnresolved(x);
    x.lastError = lastErr(d, j, err.code, err.message);
  });
  pauseSystem(d, pause);
}

/** The orchestrator marks engine-internal failures (e.g. a producer output missing at launch, AT-DEP-13) with detail.engineCode. */
function failCode(err: FlowError): FlowErrorCode | EngineErrorCode {
  const det = err.detail;
  if (typeof det === 'object' && det !== null && !Array.isArray(det) && det['engineCode'] === 'INTERNAL') return 'INTERNAL';
  return err.code;
}

function onSubmitFailure(d: Draft, j: Job, err: FlowError): void {
  if (err.acceptance === undefined) d.note('missing_acceptance', { jobId: j.id, code: err.code });
  if (err.code === 'RATE_LIMITED' || TRANSIENT_CODES.has(err.code)) throttleSignal(d, err.code);
  if (err.acceptance !== 'not_accepted') {
    unknownSubmit(d, j.id, { code: err.code, message: err.message, ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}) }, { backoff: true });
    return;
  }
  const r = d.cfg.retry;
  switch (err.code) {
    case 'CANCELLED':
      if (d.batch.status === 'stopping' && !isUnresolved(j)) cancelJob(d, j.id, 'not_accepted');
      else failJob(d, j.id, err.code, err.message);   // an unresolved lineage becomes T13 inside failJob
      return;
    case 'AUTH_EXPIRED': case 'NO_SESSION': requeueAfterRejection(d, j.id, err, 'NEEDS_SESSION'); return;
    case 'ABUSE_BLOCK': requeueAfterRejection(d, j.id, err, 'ABUSE_BLOCK'); return;
    case 'QUOTA_EXHAUSTED': requeueAfterRejection(d, j.id, err, 'QUOTA_EXHAUSTED'); return;
    case 'CONTENT_POLICY': case 'INVALID_REQUEST': case 'REFERENCE_NOT_FOUND':
      failJob(d, j.id, failCode(err), err.message); return;
    case 'TRANSIENT': case 'TIMEOUT': case 'RATE_LIMITED': case 'UNKNOWN': {
      const limit = err.code === 'UNKNOWN' ? Math.min(r.maxAttempts, 2) : r.maxAttempts;
      const retryable = r.retryOn.includes(err.code) && j.attempts < limit;
      const unresolved = isUnresolved(j);
      // T4 (clean lineage: new key) or T4r (unresolved submission: same key, only for idempotent + retry_same_key; otherwise T13)
      const sameKeyOk = d.ctx.adapter.submitIsIdempotent && r.onUnknownAcceptance === 'retry_same_key';
      if (retryable && (!unresolved || sameKeyOk)) {
        const notBefore = retryNotBefore(d.now, r.backoff, j.attempts, d.ctx.rng, err.retryAfterMs);
        d.update(j.id, x => {
          delete x.lease; delete x.phase;
          x.status = 'pending'; x.keyReuse = unresolved; x.notBefore = notBefore; x.lastError = lastErr(d, j, err.code, err.message);
        });
      } else failJob(d, j.id, err.code, err.message);   // an unresolved lineage becomes T13 inside failJob
    }
  }
}

// ───────────────────────────── poll failures (§6.4) ─────────────────────────────

function onPollFailure(d: Draft, j: Job, err: FlowError): void {
  const s = d.cfg.scheduling;
  if (j.remoteCancel && !j.remoteCancel.failed) {     // the failing step was a remote-cancel call
    if (j.remoteCancel.reason === 'timeout') {
      makeIndeterminate(d, j.id, { phase: 'poll', hadRemoteRef: true, code: 'JOB_TIMEOUT', message: 'job timed out and the remote cancel failed' });
      return;
    }
    const rc = { ...j.remoteCancel, failed: true };
    d.update(j.id, x => { delete x.lease; x.remoteCancel = rc; x.nextPollAt = d.now; });
    return;
  }
  // The remote PROVED it refused the work (e.g. Flow showed "out of credits" / "too many requests" for our generation; nothing was
  // produced): end this submission and handle it exactly like the same rejection at submit time (quota ⇒ requeue + pause,
  // rate limit ⇒ retry later with backoff). Adapters that cannot prove it leave `acceptance` unset and take the default path.
  if (err.acceptance === 'not_accepted' && (err.code === 'QUOTA_EXHAUSTED' || err.code === 'RATE_LIMITED')) {
    d.update(j.id, x => { stopClock(x, d.now); delete x.lease; delete x.remoteRef; delete x.nextPollAt; delete x.phase; });
    onSubmitFailure(d, d.job(j.id), err);
    return;
  }
  switch (err.code) {
    case 'CONTENT_POLICY': case 'INVALID_REQUEST': case 'REFERENCE_NOT_FOUND':
      failJob(d, j.id, err.code, err.message); return;
    // U-6: not a poll failure (pollFailures unchanged); rescheduled so a batch that cannot pause (paused/stopping/stopped) never re-polls at the same instant
    case 'AUTH_EXPIRED': case 'NO_SESSION':
      d.update(j.id, x => { delete x.lease; x.nextPollAt = d.now + Math.max(s.minPollIntervalMs, err.retryAfterMs ?? 0); x.lastError = lastErr(d, j, err.code, err.message); });
      pauseSystem(d, 'NEEDS_SESSION'); return;
    case 'ABUSE_BLOCK':
      d.update(j.id, x => { delete x.lease; x.nextPollAt = d.now + Math.max(s.minPollIntervalMs, err.retryAfterMs ?? 0); x.lastError = lastErr(d, j, err.code, err.message); });
      pauseSystem(d, 'ABUSE_BLOCK'); return;
    default: {
      if (err.code === 'RATE_LIMITED' || TRANSIENT_CODES.has(err.code)) throttleSignal(d, err.code);
      // AD-4: a poll step that was already in flight when polling became suspended may still fail; that is not counted and cannot
      // trigger T14 (nothing of §6.4 runs while suspended). The job is simply rescheduled.
      const suspended = pollsSuspended(d);
      const failures = suspended ? j.pollFailures : j.pollFailures + 1;
      const delay = Math.max(Math.min(s.maxPollIntervalMs, backoffDelay(d.cfg.retry.backoff, Math.max(1, failures), d.ctx.rng)), err.retryAfterMs ?? 0);
      d.update(j.id, x => {
        delete x.lease; x.phase = 'polling'; x.pollFailures = failures; x.nextPollAt = d.now + delay;
        x.lastError = lastErr(d, j, err.code, err.message);
      });
      if (!suspended && failures > s.maxPollFailures) exhaust(d, j.id, 'POLL_EXHAUSTED');
    }
  }
}

// ───────────────────────────── step events ─────────────────────────────

function stepStarted(d: Draft, e: Extract<EngineEvent, { type: 'StepStarted' }>): void {
  const j = live(d, e);
  if (!j) return;
  if (j.lease?.step !== e.step) { stale(d, e, 'step_mismatch'); return; }
  if (e.step === 'submit' && j.dispatchedAt === undefined) d.update(j.id, x => { x.dispatchedAt = d.now; x.lastDispatchedAt = d.now; x.dispatchCount += 1; });   // T1b
  else d.ignored = true; // poll steps and repeats need no state change
}

function jobAccepted(d: Draft, e: Extract<EngineEvent, { type: 'JobAccepted' }>): void {
  const j = live(d, e);
  if (!j) return;
  if (j.lease?.step !== 'submit') { stale(d, e, 'step_mismatch'); return; }
  const s = d.cfg.scheduling;
  const next = d.now + clamp(e.pollAfterMs ?? s.pollIntervalMs, s.minPollIntervalMs, s.maxPollIntervalMs);
  d.update(j.id, x => {
    delete x.lease; delete x.uncertain;
    x.remoteRef = e.remoteRef; x.phase = 'polling'; x.nextPollAt = next; x.pollFailures = 0;
    x.acceptedAt = d.now;                                   // latest acceptance (AD-5); startedAt is never touched
    x.remoteActiveMs = 0;                                   // a new timeout window starts (AD-4)
    if (pollsSuspended(d)) delete x.remoteClockSince; else x.remoteClockSince = d.now;
    if (x.dispatchedAt === undefined) x.dispatchedAt = d.now;
  });
}

function jobPollPending(d: Draft, e: Extract<EngineEvent, { type: 'JobPollPending' }>): void {
  const j = live(d, e);
  if (!j) return;
  if (j.lease?.step !== 'poll' || (j.remoteCancel && !j.remoteCancel.failed)) { stale(d, e, 'step_mismatch'); return; }
  const s = d.cfg.scheduling;
  const next = d.now + clamp(e.pollAfterMs ?? s.pollIntervalMs, s.minPollIntervalMs, s.maxPollIntervalMs);
  d.update(j.id, x => {
    delete x.lease;
    x.phase = 'polling'; x.nextPollAt = next; x.pollFailures = 0;
    if (e.progress) x.progress = e.progress;
  });
}

function jobSucceeded(d: Draft, e: Extract<EngineEvent, { type: 'JobSucceeded' }>): void {
  const j = live(d, e);
  if (!j) return;
  succeed(d, j.id, e.result);
}

function jobFailed(d: Draft, e: Extract<EngineEvent, { type: 'JobFailed' }>): void {
  const j = live(d, e);
  if (!j) return;
  const step = j.lease?.step;
  if (e.phase !== 'finalize' && step !== e.phase) { stale(d, e, 'phase_mismatch'); return; }
  if (e.phase === 'submit') { onSubmitFailure(d, j, e.error); return; }
  if (e.phase === 'poll') { onPollFailure(d, j, e.error); return; }
  // finalize: the result could not be stored (e.g. quota). With a remoteRef it can be re-fetched by polling again.
  if (j.remoteRef) {
    d.update(j.id, x => { delete x.lease; x.phase = 'polling'; x.nextPollAt = d.now; x.lastError = lastErr(d, j, e.error.code, e.error.message); });
  } else {
    makeIndeterminate(d, j.id, { phase: 'submit', hadRemoteRef: false, code: 'SUBMIT_UNCERTAIN', message: 'a synchronous result could not be stored and cannot be re-fetched' });
  }
}

function jobCancelConfirmed(d: Draft, e: Extract<EngineEvent, { type: 'JobCancelConfirmed' }>): void {
  const j = live(d, e);
  if (!j) return;
  if (j.remoteCancel?.reason === 'timeout' && e.proof === 'remote_cancelled') {
    failJob(d, j.id, 'JOB_TIMEOUT', 'job exceeded jobTimeoutMs; the remote job was cancelled');
    return;
  }
  cancelJob(d, j.id, e.proof);
}

// ───────────────────────────── reclaim (T6, §8) ─────────────────────────────

function reclaimAll(d: Draft): void {
  for (const j of d.all()) {
    if (j.status === 'running' && j.lease && j.lease.expiresAt < d.now) reclaim(d, j.id);
  }
}

function reclaim(d: Draft, id: JobId): void {
  const j = d.job(id);
  const lease = j.lease;
  if (!lease) return;
  const r = d.cfg.retry;
  d.note('reclaim', { jobId: id, step: lease.step });
  if (j.remoteRef) {
    // poll step, remote-cancel step, or finalize with a persisted remoteRef: all idempotent → poll again (T6p).
    const cancelling = j.remoteCancel !== undefined && !j.remoteCancel.failed;
    // While polling is suspended an expired poll lease is only cleared: no failure counted, T14 not evaluated (AD-4).
    const suspended = pollsSuspended(d);
    const failures = lease.step === 'poll' && !cancelling && !suspended ? j.pollFailures + 1 : j.pollFailures;
    d.update(id, x => {
      delete x.lease; x.phase = 'polling'; x.nextPollAt = d.now; x.pollFailures = failures;
      if (lease.step !== 'poll') x.orphanRecoveries += 1;
    });
    if (!suspended && failures > d.cfg.scheduling.maxPollFailures) exhaust(d, id, 'POLL_EXHAUSTED');
    return;
  }
  const orphan = j.orphanRecoveries + 1;
  if (lease.step === 'submit' && j.dispatchedAt === undefined) {
    // T6a: the call never started; relaunch with the same key, attempt not consumed.
    if (orphan > r.orphanRecoveryLimit) { d.update(id, x => { x.orphanRecoveries = orphan; }); failJob(d, id, 'ORPHAN_LIMIT', 'the worker was lost too many times before submitting'); return; }
    d.update(id, x => {
      delete x.lease; delete x.phase;
      x.status = 'pending'; x.attempts = Math.max(0, x.attempts - 1); x.keyReuse = true; x.orphanRecoveries = orphan;
    });
    return;
  }
  // dispatched (or finalize without remoteRef): acceptance unknown.
  d.update(id, x => { x.orphanRecoveries = orphan; });
  unknownSubmit(d, id, { code: 'SUBMIT_UNCERTAIN', message: 'the worker was lost while a submit was in flight' }, { backoff: false, forceIndeterminate: orphan > r.orphanRecoveryLimit });
}

// ───────────────────────────── tick ─────────────────────────────

function tick(d: Draft): void {
  const b = d.batch;
  if (b.status === 'created' || b.status === 'completed') { d.ignored = true; return; }
  reclaimAll(d);
  const s = d.cfg.scheduling;

  // T14: the active-remote-time timeout window and exhausted poll failures; never while polling is suspended (AD-4)
  if (!pollsSuspended(d)) {
    for (const j of d.all()) {
      if (!isWaiting(j) || !j.remoteRef || j.remoteCancel) continue;
      if (activeMs(j, d.now) > s.jobTimeoutMs) exhaust(d, j.id, 'JOB_TIMEOUT');
      else if (j.pollFailures > s.maxPollFailures) exhaust(d, j.id, 'POLL_EXHAUSTED');
    }
  }

  if (d.batch.status === 'stopping') {
    stopSweep(d, false);
    const at = d.batch.stopRequestedAt ?? d.now;
    if (d.now >= at + s.stopGraceMs) {
      for (const j of d.all()) {
        if (isWaiting(j) && j.remoteRef && (!d.ctx.adapter.supportsAbort || j.remoteCancel?.failed)) {
          makeIndeterminate(d, j.id, { phase: 'poll', hadRemoteRef: true, code: 'REMOTE_STILL_RUNNING', message: 'the remote job was still running when the stop grace period ended' });
        }
      }
    }
  }

  // T2p
  if (pollsAllowed(d)) {
    for (const j of d.all()) {
      if (!isWaiting(j) || !j.remoteRef || j.nextPollAt === undefined || j.nextPollAt > d.now) continue;
      if (j.remoteCancel && !j.remoteCancel.failed) issueCancel(d, j.id, j.remoteCancel.reason);
      else if (d.batch.status === 'stopping' && d.ctx.adapter.supportsAbort && !j.remoteCancel) issueCancel(d, j.id, 'stop');
      else {
        const lease = newLease(d, 'poll');
        d.update(j.id, x => { x.lease = lease; });
        d.effect({ type: 'launch', jobId: j.id, token: lease.token, step: 'poll' });
      }
    }
  }

  if (d.batch.status === 'running') launchEligible(d);
}

// ───────────────────────────── scheduler (§7.1) ─────────────────────────────

function launchOrder(a: Job, b: Job): number {
  const ra = a.regenOf === undefined ? 0 : 1, rb = b.regenOf === undefined ? 0 : 1;
  return ra - rb || a.promptIndex - b.promptIndex || a.variant - b.variant;
}

function launchEligible(d: Draft): void {
  const s = d.cfg.scheduling;
  const level = d.batch.throttle.level;
  const conc = effectiveConcurrency(s, level);
  const stagger = effectiveStagger(s, level);
  let free = conc - d.all().filter(j => j.status === 'running').length;
  if (free <= 0) return;
  const cands = d.all().filter(j => j.status === 'pending' && j.notBefore <= d.now && depsSucceeded(d, j)).sort(launchOrder);
  for (const c of cands) {
    if (free <= 0 || d.batch.launch.nextLaunchAt > d.now) break;
    launch(d, c.id);
    free -= 1;
    d.patchBatch(b => { b.launch = { nextLaunchAt: d.now + stagger }; });
  }
}

/** T1. */
function launch(d: Draft, id: JobId): void {
  const j = d.job(id);
  const seq = j.submissionSeq + (j.keyReuse ? 0 : 1);
  const lease = newLease(d, 'submit');
  d.update(id, x => {
    x.status = 'running'; x.phase = 'submitting'; x.attempts += 1; x.launchCount += 1; x.submissionSeq = seq; x.keyReuse = false;
    x.idempotencyKey = idempotencyKey(x.batchId, x.key, seq);
    delete x.dispatchedAt; delete x.remoteRef; delete x.nextPollAt; delete x.remoteClockSince;
    x.lease = lease;
    x.attemptStartedAt = d.now;
    if (x.startedAt === undefined) x.startedAt = d.now;   // FIRST launch only (AD-5)
  });
  d.effect({ type: 'launch', jobId: id, token: lease.token, step: 'submit' });
}

// ───────────────────────────── stop (§10.1) ─────────────────────────────

function pendingProof(j: Job): CancelProof {
  if (j.keyReuse && !j.uncertain) return 'never_dispatched';   // only T6a produces this combination now
  if (j.dispatchCount > 0) return 'not_accepted';              // the last dispatched call was conclusively rejected
  return 'never_launched';
}

function stopSweep(d: Draft, first: boolean): void {
  for (const j of d.all()) {
    switch (j.status) {
      case 'pending':
        if (j.uncertain) break;               // stop-hold: cancelling would assert non-acceptance we cannot prove
        cancelJob(d, j.id, pendingProof(j));
        break;
      case 'blocked_dependency':
        cancelJob(d, j.id, 'never_launched');
        break;
      case 'running': {
        const lease = j.lease;
        if (lease && lease.step === 'submit') {
          if (j.dispatchedAt === undefined) {
            cancelJob(d, j.id, 'never_dispatched');
            d.effect({ type: 'abort', jobId: j.id, token: lease.token });
          } else if (first) d.effect({ type: 'abort', jobId: j.id, token: lease.token });
        } else if (!lease && j.remoteRef && d.ctx.adapter.supportsAbort && !j.remoteCancel) {
          issueCancel(d, j.id, 'stop');
        }
        break;
      }
      default: break;
    }
  }
}

// ───────────────────────────── user commands ─────────────────────────────

function startBatch(d: Draft): void {
  if (d.batch.status !== 'created') return invalid(d, 'not_startable', { type: 'StartBatch' });
  d.patchBatch(b => { b.status = 'running'; b.runId = 1; b.startedAt = d.now; });
}

function userPause(d: Draft): void {
  if (d.batch.status !== 'running') return invalid(d, 'not_running', { type: 'UserPause' });
  d.patchBatch(b => { b.status = 'paused'; });
}

function userResume(d: Draft): void {
  const st = d.batch.status;
  if (st === 'paused' || st === 'paused_system') {
    d.patchBatch(b => { b.status = 'running'; delete b.pauseReason; });
    return;
  }
  if (st === 'stopped') {
    const resumed: JobId[] = [];
    for (const j of d.all()) {
      if (j.status === 'cancelled') {
        // T11: a new retry cycle (attempts=0) with a new key; launchCount/dispatchCount keep the history (AD-5)
        d.update(j.id, x => { x.status = 'pending'; x.attempts = 0; x.keyReuse = false; delete x.cancelProof; delete x.finishedAt; resumed.push(x.id); });
      }
    }
    d.patchBatch(b => { b.status = 'running'; b.runId += 1; delete b.stopRequestedAt; delete b.pauseReason; });
    reevaluate(d, resumed);
    return;
  }
  invalid(d, 'not_resumable', { type: 'UserResume' });
}

function userStop(d: Draft): void {
  const st = d.batch.status;
  if (st === 'stopping' || st === 'stopped') { d.ignored = true; return; } // idempotent
  if (st === 'created' || st === 'completed') return invalid(d, 'not_stoppable', { type: 'UserStop' });
  d.patchBatch(b => { b.status = 'stopping'; b.stopRequestedAt = d.now; delete b.pauseReason; });
  reclaimAll(d);                       // reclaim BEFORE the sweep (AT-SC-11)
  stopSweep(d, true);
}

function retryable(d: Draft): boolean {
  const st = d.batch.status;
  return st === 'running' || st === 'paused' || st === 'paused_system' || st === 'completed';
}

function reopen(d: Draft): void {
  if (d.batch.status === 'completed') d.patchBatch(b => { b.status = 'running'; delete b.outcome; delete b.finishedAt; });
}

/** T10 for each id (new retry cycle, new key). */
function userRetry(d: Draft, ids: readonly JobId[]): void {
  if (!retryable(d)) return invalid(d, 'batch_state', { type: 'UserRetryFailed' });
  const targets = ids.filter(id => d.jobs[id]?.status === 'failed');
  if (targets.length === 0) return invalid(d, 'no_failed_jobs', { type: 'UserRetryFailed' });
  for (const id of targets) {
    d.update(id, x => {
      x.status = 'pending'; x.attempts = 0; x.orphanRecoveries = 0; x.manualRetries += 1; x.keyReuse = false; x.notBefore = 0; x.pollFailures = 0;
      delete x.lastError; delete x.remoteRef; delete x.uncertain; delete x.cancelProof; delete x.acceptedAt; delete x.remoteClockSince; x.remoteActiveMs = 0; delete x.finishedAt;   // startedAt is kept (AD-5)
      delete x.dispatchedAt; delete x.progress; delete x.lease; delete x.phase; delete x.nextPollAt; delete x.remoteCancel; delete x.blockedBy;
    });
  }
  reopen(d);
  reevaluate(d, targets);
}

function userRegenerate(d: Draft, jobId: JobId): void {
  const j = d.jobs[jobId];
  if (!j || j.status !== 'succeeded') return invalid(d, 'not_succeeded', { type: 'UserRegenerate' });
  if (!retryable(d)) return invalid(d, 'batch_state', { type: 'UserRegenerate' });
  const variant = Math.max(...d.all().filter(x => x.promptIndex === j.promptIndex).map(x => x.variant)) + 1;
  const id = d.ctx.newId('job') as JobId;
  const key = `p${j.promptIndex}v${variant}`;
  d.addJob({
    id, batchId: j.batchId, rev: 0, key, promptIndex: j.promptIndex, variant, regenOf: j.id, origin: 'run',
    request: j.request, deps: [...j.deps], status: 'pending', attempts: 0, launchCount: 0, dispatchCount: 0, orphanRecoveries: 0, manualRetries: 0,
    submissionSeq: 0, keyReuse: false, idempotencyKey: idempotencyKey(j.batchId, key, 0), notBefore: 0, pollFailures: 0, remoteActiveMs: 0,
    createdAt: d.now, updatedAt: d.now,
  });
  d.patchBatch(b => { b.jobIds = [...b.jobIds, id]; });
  reopen(d);
  reevaluate(d, [id]);
}

function resolveIndeterminate(d: Draft, jobId: JobId, action: 'retry' | 'resume_poll' | 'dismiss', ack: boolean): void {
  const j = d.jobs[jobId];
  const ev = { type: 'ResolveIndeterminate' } as const;
  if (!j || j.status !== 'indeterminate') return invalid(d, 'not_indeterminate', ev);
  if (action === 'retry') {                                         // T12a
    // Submit-phase uncertainty: SAME key (resending does not resolve the unresolved submission). Poll-phase (a remoteRef was known):
    // the earlier submission is resolved as accepted and the retry is a deliberate NEW remote job (new key).
    const pollPhase = j.uncertain?.phase === 'poll' || j.uncertain?.hadRemoteRef === true;
    const needsAck = pollPhase || !d.ctx.adapter.submitIsIdempotent;    // a second remote job is possible (U-7)
    if (needsAck && !ack) return invalid(d, 'ack_required', ev);
    d.update(jobId, x => {
      x.status = 'pending'; x.attempts = 0; x.keyReuse = !pollPhase; x.notBefore = 0; x.pollFailures = 0;   // new retry cycle (AD-5)
      delete x.remoteRef; delete x.lease; delete x.phase; delete x.nextPollAt; delete x.remoteCancel; delete x.remoteClockSince;
      x.remoteActiveMs = 0;
      if (pollPhase) { delete x.uncertain; delete x.acceptedAt; }
    });
    reevaluate(d, [jobId]);
  } else if (action === 'resume_poll') {                            // T12c
    if (!j.remoteRef) return invalid(d, 'no_remote_ref', ev);
    d.update(jobId, x => {
      x.status = 'running'; x.phase = 'polling'; x.nextPollAt = d.now; x.pollFailures = 0;
      x.remoteActiveMs = 0;                                          // a new timeout window; startedAt is untouched (AD-4/AD-5)
      if (pollsSuspended(d)) delete x.remoteClockSince; else x.remoteClockSince = d.now;
      delete x.uncertain; delete x.lease; delete x.remoteCancel;
    });
  } else {                                                          // T12b: the user closes the lineage
    failJob(d, jobId, 'USER_DISMISSED', 'dismissed by the user', { conclusive: true });
  }
}

function sessionRestored(d: Draft): void {
  const b = d.batch;
  if (b.status === 'paused_system' && b.pauseReason === 'NEEDS_SESSION') d.patchBatch(x => { x.status = 'running'; delete x.pauseReason; });
  else d.ignored = true;
}

/**
 * R6: a running batch whose session probe failed pauses as NEEDS_SESSION. Nothing else changes: jobs keep their state, leases
 * and keys, and settle stops their timeout clocks. There is no probe effect: the orchestrator has just probed, and its tick
 * re-probes paused batches (rate-limited) until SessionRestored. Any other status ignores it (the user paused or stopped).
 */
function sessionCheckFailed(d: Draft, error: FlowError): void {
  if (d.batch.status !== 'running') { d.ignored = true; return; }
  d.patchBatch(x => { x.status = 'paused_system'; x.pauseReason = 'NEEDS_SESSION'; });
  d.note('session_check_failed', { code: error.code, message: error.message });
}

function storageFull(d: Draft): void {
  const b = d.batch;
  if (b.status === 'running' || b.status === 'paused') d.patchBatch(x => { x.status = 'paused_system'; x.pauseReason = 'STORAGE_FULL'; });
  else d.ignored = true;
}

// ───────────────────────────── settle: batch machine, no-stuck rule, wake ─────────────────────────────

function settle(d: Draft): void {
  if (d.batch.status === 'stopping') {
    stopSweep(d, false);
    if (!d.all().some(j => j.status === 'running')) d.patchBatch(b => { b.status = 'stopped'; });
  }

  const b = d.batch;
  const attention = b.status === 'paused_system' && b.pauseReason === 'NEEDS_ATTENTION';
  if (b.status === 'running' || attention) {
    const jobs = d.all();
    const progress = jobs.some(j => j.status === 'running' || (j.status === 'pending' && depsSucceeded(d, j)));
    if (progress) {
      if (attention) d.patchBatch(x => { x.status = 'running'; delete x.pauseReason; });
    } else {
      const needsUser = jobs.some(j => j.status === 'indeterminate' || j.status === 'pending');
      if (needsUser) {
        if (!attention) d.patchBatch(x => { x.status = 'paused_system'; x.pauseReason = 'NEEDS_ATTENTION'; });
      } else {
        const ok = jobs.filter(j => j.status === 'succeeded').length;
        const outcome = ok === jobs.length ? 'success' : ok === 0 ? 'failed' : 'partial';
        d.patchBatch(x => { x.status = 'completed'; x.outcome = outcome; x.finishedAt = d.now; delete x.pauseReason; });
      }
    }
  }
  syncClocks(d);
  computeWake(d);
}

/** Keeps every job's timeout clock in step with the suspension state, whatever caused the transition (AD-4). */
function syncClocks(d: Draft): void {
  const suspended = pollsSuspended(d);
  for (const j of d.all()) {
    if (j.status !== 'running' || j.remoteRef === undefined) continue;
    if (suspended && j.remoteClockSince !== undefined) d.update(j.id, x => { stopClock(x, d.now); });
    else if (!suspended && j.remoteClockSince === undefined) d.update(j.id, x => { x.remoteClockSince = d.now; });
  }
}

function computeWake(d: Draft): void {
  const b = d.batch;
  if (b.status === 'created' || b.status === 'completed') return;
  const s = d.cfg.scheduling;
  let at = Infinity;
  const jobs = d.all();
  const allowPolls = pollsAllowed(d);
  let running = 0;
  for (const j of jobs) if (j.status === 'running') running++;
  const free = effectiveConcurrency(s, b.throttle.level) - running;
  for (const j of jobs) {
    if (j.lease) at = Math.min(at, j.lease.expiresAt + 1); // expiry is strict (expiresAt < now)
    if (allowPolls && isWaiting(j) && j.nextPollAt !== undefined) at = Math.min(at, j.nextPollAt);
    if (isWaiting(j) && j.remoteRef && j.remoteClockSince !== undefined && !j.remoteCancel) at = Math.min(at, Math.max(d.now, d.now + (s.jobTimeoutMs - activeMs(j, d.now)) + 1));
    if (b.status === 'running' && j.status === 'pending' && depsSucceeded(d, j)) {
      if (j.notBefore > d.now) at = Math.min(at, j.notBefore);
      else if (free > 0) at = Math.min(at, Math.max(d.now, b.launch.nextLaunchAt));
    }
  }
  if (b.status === 'stopping' && b.stopRequestedAt !== undefined) {
    if (jobs.some(j => isWaiting(j) && j.remoteRef)) at = Math.min(at, b.stopRequestedAt + s.stopGraceMs);
  }
  if (at !== Infinity) d.effect({ type: 'wake', at: Math.max(at, d.now) });
}
