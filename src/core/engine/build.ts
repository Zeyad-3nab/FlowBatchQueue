/** buildJobs (queue-engine-spec §1): ParsedPrompt[] + resolved bindings → QueueState. Pure. */
import type {
  AssetRef, Batch, BatchConfig, BatchId, EngineContext, Job, JobId, JobStatus, ParsedPrompt, QueueState, ReferenceBinding,
} from '../types';
import type { ResolvedPrompt } from '../prompt/validate';
import { buildDependents } from '../graph/deps';
import { idempotencyKey } from './retry';

export interface BuildInput {
  batchId: BatchId;
  config: BatchConfig;
  folder: string;
  prompts: readonly ParsedPrompt[];
  resolved: readonly ResolvedPrompt[];
  assets: readonly AssetRef[];
}

export const EMPTY_BY_STATUS = (): Record<JobStatus, JobId[]> => ({
  pending: [], running: [], succeeded: [], failed: [], blocked_dependency: [], cancelled: [], indeterminate: [],
});

export function buildQueueState(input: BuildInput, ctx: EngineContext): QueueState {
  const { config, prompts, resolved } = input;
  const now = ctx.now;
  const idOf = new Map<string, JobId>(); // `${promptIndex}:${variant}` → id
  const variants = Math.max(1, config.variantsPerPrompt);
  for (const p of prompts) for (let v = 1; v <= variants; v++) idOf.set(`${p.index}:${v}`, ctx.newId('job') as JobId);

  const jobs: Record<JobId, Job> = {};
  const jobIds: JobId[] = [];
  for (const p of prompts) {
    const rp = resolved[p.index];
    for (let v = 1; v <= variants; v++) {
      const id = idOf.get(`${p.index}:${v}`) as JobId;
      const bindings: ReferenceBinding[] = [];
      const deps: JobId[] = [];
      for (const r of rp?.refs ?? []) {
        if (r.source.type === 'producer') {
          const dep = idOf.get(`${r.source.promptIndex}:1`) as JobId; // TD-08: variant 1 only
          bindings.push({ role: r.role, name: r.name, origin: r.origin, source: { type: 'job', jobId: dep } });
          if (!deps.includes(dep)) deps.push(dep);
        } else {
          bindings.push({ role: r.role, name: r.name, origin: r.origin, ...(r.slot ? { slot: r.slot } : {}), source: { type: 'asset', assetId: r.source.assetId } });
        }
      }
      const key = `p${p.index}v${v}`;
      const job: Job = {
        id, batchId: input.batchId, rev: 0, key, promptIndex: p.index, variant: v, origin: 'run',
        request: {
          segments: p.segments.map(g => ({ ...g })), references: bindings, kind: config.kind, model: config.model, aspect: config.aspect,
          ...(p.producesName !== undefined ? { producesName: p.producesName } : {}),
          ...(config.video ? { video: config.video } : {}),
        },
        deps, status: 'pending', attempts: 0, launchCount: 0, dispatchCount: 0, orphanRecoveries: 0, manualRetries: 0, submissionSeq: 0, keyReuse: false, remoteActiveMs: 0,
        idempotencyKey: idempotencyKey(input.batchId, key, 0), notBefore: 0, pollFailures: 0,
        createdAt: now, updatedAt: now,
      };
      jobs[id] = job;
      jobIds.push(id);
    }
  }
  const byStatus = EMPTY_BY_STATUS();
  byStatus.pending = [...jobIds];
  const batch: Batch = {
    id: input.batchId, rev: 0, status: 'created', config, folder: input.folder, prompts: prompts.map(p => ({ ...p, segments: p.segments.map(g => ({ ...g })), diagnostics: [...p.diagnostics] })), assets: input.assets.map(a => ({ ...a, normalizedNames: [...a.normalizedNames] })),   // the batch owns its snapshot (TD: bindings frozen)
    jobIds, counts: { total: jobIds.length, pending: jobIds.length, running: 0, succeeded: 0, failed: 0, blocked: 0, cancelled: 0, indeterminate: 0 },
    runId: 0, launch: { nextLaunchAt: 0 }, throttle: { level: 0, lastChangeAt: 0, successStreak: 0 },
    downloads: { total: 0, completed: 0, failed: 0 }, createdAt: now, updatedAt: now,
  };
  return { batch, jobs, dependents: buildDependents(jobs), byStatus };
}
