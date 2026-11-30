/**
 * Invariant checker (data-model §6). Returns human-readable violations; empty = healthy.
 * Covers invariants 1–10 plus index/consistency checks. Invariant 11 (dispatch marker precedes submit) is asserted by the
 * engine test runner at call time; invariant 12 (blob protection) needs the blob store and belongs to P3.
 */
import type { JobId, JobStatus, QueueState } from '../types';
import { findCycle } from '../graph/deps';
import { idempotencyKey } from './retry';

export interface InvariantOptions {
  /** Previous state: enables the monotonicity check (invariant 8). */
  prev?: QueueState;
}

export function checkInvariants(state: QueueState, opts: InvariantOptions = {}): string[] {
  const v: string[] = [];
  const { batch, jobs } = state;
  const max = batch.config.retry.maxAttempts;
  const all = batch.jobIds.map(id => jobs[id]);

  // 5. counts
  const cnt = { pending: 0, running: 0, succeeded: 0, failed: 0, blocked: 0, cancelled: 0, indeterminate: 0 };
  for (const id of batch.jobIds) if (!jobs[id]) v.push(`5: jobIds contains unknown job ${id}`);
  for (const j of all) {
    if (!j) continue;
    switch (j.status) {
      case 'pending': cnt.pending++; break; case 'running': cnt.running++; break; case 'succeeded': cnt.succeeded++; break;
      case 'failed': cnt.failed++; break; case 'blocked_dependency': cnt.blocked++; break; case 'cancelled': cnt.cancelled++; break;
      case 'indeterminate': cnt.indeterminate++; break;
    }
  }
  const sum = cnt.pending + cnt.running + cnt.succeeded + cnt.failed + cnt.blocked + cnt.cancelled + cnt.indeterminate;
  const c = batch.counts;
  if (sum !== c.total || c.total !== batch.jobIds.length) v.push(`5: counts do not sum (sum=${sum} total=${c.total} jobIds=${batch.jobIds.length})`);
  for (const k of Object.keys(cnt) as (keyof typeof cnt)[]) if (c[k] !== cnt[k]) v.push(`5: counts.${k}=${c[k]} but actual ${cnt[k]}`);
  if (Object.keys(jobs).length !== batch.jobIds.length) v.push('5: jobs record and jobIds differ in size');

  const runningKeys = new Map<string, JobId>();
  const suspended = batch.status === 'paused_system' && (batch.pauseReason === 'NEEDS_SESSION' || batch.pauseReason === 'STORAGE_FULL' || batch.pauseReason === 'ABUSE_BLOCK');
  for (const j of all) {
    if (!j) continue;
    const at = `job ${j.key}`;
    // 1. lease ⇒ running; waiting jobs are well-formed
    if (j.lease && j.status !== 'running') v.push(`1: ${at} has a lease but is ${j.status}`);
    if (j.status === 'running' && !j.lease) {
      if (j.phase !== 'polling' || j.remoteRef === undefined || j.nextPollAt === undefined) v.push(`1: ${at} is running without a lease and is not a well-formed waiting job`);
    }
    // 2. blockedBy ⇔ blocked
    if ((j.blockedBy !== undefined) !== (j.status === 'blocked_dependency')) v.push(`2: ${at} blockedBy/status mismatch (${j.status})`);
    if (j.blockedBy) {
      if (j.blockedBy.length === 0) v.push(`2: ${at} has empty blockedBy`);
      for (const b of j.blockedBy) {
        const bs = jobs[b]?.status;
        if (!bs || !['failed', 'cancelled', 'blocked_dependency'].includes(bs)) v.push(`2: ${at} blocked by ${b} which is ${bs}`);
      }
    }
    // 3. succeeded ⇒ outputs
    if (j.status === 'succeeded' && !(j.result && j.result.outputs.length >= 1)) v.push(`3: ${at} succeeded without outputs`);
    // 4. deps exist
    for (const dep of j.deps) if (!jobs[dep]) v.push(`4: ${at} depends on unknown job ${dep}`);
    // safety: a job past 'pending' needs satisfied deps (carried/regenerated jobs excepted: they copy deps of a succeeded job)
    if (j.status === 'running' || j.status === 'succeeded') {
      for (const dep of j.deps) if (jobs[dep]?.status !== 'succeeded') v.push(`safety: ${at} is ${j.status} but dependency ${dep} is ${jobs[dep]?.status}`);
    }
    // 6. attempts
    if (j.status === 'running' && j.attempts < 1) v.push(`6: ${at} running with attempts=${j.attempts}`);
    if (j.attempts > max) v.push(`6: ${at} attempts ${j.attempts} > maxAttempts ${max}`);
    if (j.dispatchCount > j.launchCount) v.push(`6: ${at} dispatchCount ${j.dispatchCount} > launchCount ${j.launchCount}`);
    if (j.attempts > j.launchCount) v.push(`6: ${at} attempts ${j.attempts} > launchCount ${j.launchCount}`);
    // 13. lineage (AD-1/AD-2): while a submission is unresolved every launch/relaunch uses its sequence number
    if (j.uncertain?.phase === 'submit' && j.remoteRef === undefined) {
      if (['failed', 'cancelled', 'succeeded'].includes(j.status)) v.push(`13: ${at} is ${j.status} with an unresolved submission`);
      if ((j.status === 'running' || j.status === 'pending') && j.submissionSeq !== j.uncertain.submissionSeq) v.push(`13: ${at} uses seq ${j.submissionSeq} while seq ${j.uncertain.submissionSeq} is unresolved`);
      if (j.status === 'pending' && !j.keyReuse) v.push(`13: ${at} is pending with an unresolved submission but keyReuse=false (would mint a new key)`);
    }
    // 15. timeout clock (AD-4)
    if (j.remoteActiveMs < 0) v.push(`15: ${at} remoteActiveMs is negative`);
    if (j.remoteClockSince !== undefined) {
      if (j.status !== 'running' || j.remoteRef === undefined) v.push(`15: ${at} has a running timeout clock but is ${j.status}${j.remoteRef === undefined ? ' without remoteRef' : ''}`);
      if (suspended) v.push(`15: ${at} has a running timeout clock while polling is suspended`);
    }
    // 16. bindings (AD-3)
    {
      const seen = new Set<string>();
      for (const b of j.request.references) {
        const k = `${b.role}|${b.source.type === 'asset' ? 'a:' + b.source.assetId : 'j:' + b.source.jobId}`;
        if (seen.has(k)) v.push(`16: ${at} has a duplicate ${b.role} binding`);
        seen.add(k);
        if (b.origin !== 'tag' && b.source.type !== 'asset') v.push(`16: ${at} has a non-tag binding to a job`);
      }
      const has = (r: string): boolean => j.request.references.some(b => b.role === r);
      if (j.request.kind === 'video' && j.request.video) {
        const m = j.request.video.mode;
        if ((m === 'start' || m === 'start_end') && !has('start')) v.push(`16: ${at} (${m}) lacks a start binding`);
        if (m === 'start_end' && !has('end')) v.push(`16: ${at} (start_end) lacks an end binding`);
        if (m === 'reference' && !has('reference')) v.push(`16: ${at} (reference) lacks a reference binding`);
      }
    }
    // 8. key format
    if (j.idempotencyKey !== idempotencyKey(batch.id, j.key, j.submissionSeq)) v.push(`8: ${at} idempotencyKey ${j.idempotencyKey} ≠ format for seq ${j.submissionSeq}`);
    if (j.status === 'running') {
      const other = runningKeys.get(j.idempotencyKey);
      if (other) v.push(`8: ${at} and ${other} are running with the same key`);
      runningKeys.set(j.idempotencyKey, j.id);
    }
    // 10. proofs
    if (j.status === 'indeterminate' && !j.uncertain) v.push(`10: ${at} indeterminate without uncertain`);
    if (j.status === 'cancelled' && !j.cancelProof) v.push(`10: ${at} cancelled without cancelProof`);
    if (j.status !== 'cancelled' && j.cancelProof && j.status !== 'pending') v.push(`10: ${at} has cancelProof but is ${j.status}`);
  }

  // 4. acyclic (job level)
  const idx = new Map<JobId, number>(batch.jobIds.map((id, i) => [id, i]));
  const deps = all.map(j => (j ? j.deps.map(d => idx.get(d) ?? -1).filter(i => i >= 0) : []));
  const cyc = findCycle(all.length, deps);
  if (cyc) v.push(`4: dependency cycle among jobs ${cyc.join(' → ')}`);

  // 7. completed ⇒ no pending/running/indeterminate
  if (batch.status === 'completed' && (cnt.pending || cnt.running || cnt.indeterminate)) v.push('7: completed batch has pending/running/indeterminate jobs');
  // lifecycle sanity
  if (batch.status === 'running' && batch.pauseReason) v.push('batch running but pauseReason set');

  // index consistency
  for (const s of Object.keys(state.byStatus) as JobStatus[]) {
    for (const id of state.byStatus[s]) if (jobs[id]?.status !== s) v.push(`index: byStatus.${s} lists ${id} which is ${jobs[id]?.status}`);
  }
  const indexed = Object.values(state.byStatus).reduce((n, a) => n + a.length, 0);
  if (indexed !== batch.jobIds.length) v.push(`index: byStatus has ${indexed} entries for ${batch.jobIds.length} jobs`);
  for (const j of all) if (j) for (const d of j.deps) if (!(state.dependents[d] ?? []).includes(j.id)) v.push(`index: dependents[${d}] lacks ${j.id}`);

  // 8. monotonic submissionSeq
  if (opts.prev) {
    for (const j of all) {
      const p = j ? opts.prev.jobs[j.id] : undefined;
      if (j && p && j.submissionSeq < p.submissionSeq) v.push(`8: ${j.key} submissionSeq decreased ${p.submissionSeq} → ${j.submissionSeq}`);
      // 14. history (AD-5)
      if (j && p) {
        for (const f of ['launchCount', 'dispatchCount', 'manualRetries'] as const) if (j[f] < p[f]) v.push(`14: ${j.key} ${f} decreased ${p[f]} → ${j[f]}`);
        if (p.startedAt !== undefined && j.startedAt !== p.startedAt) v.push(`14: ${j.key} startedAt changed ${p.startedAt} → ${j.startedAt}`);
        if (p.status === 'running' && j.status === 'cancelled') {
          // cancellation changes no counter; the only legal difference is the budget unit that a same-reduce T6a reclaim gives back for a
          // launch that never dispatched (attempts −1, history untouched)
          const t6a = p.lease?.step === 'submit' && p.dispatchedAt === undefined && j.attempts === p.attempts - 1;
          if ((j.attempts !== p.attempts && !t6a) || j.launchCount !== p.launchCount || j.dispatchCount !== p.dispatchCount) v.push(`14: ${j.key} cancellation changed a counter`);
        }
      }
    }
  }
  // static concurrency bound
  if (cnt.running > batch.config.scheduling.maxConcurrent) v.push(`5: ${cnt.running} running exceeds maxConcurrent ${batch.config.scheduling.maxConcurrent}`);
  return v;
}

