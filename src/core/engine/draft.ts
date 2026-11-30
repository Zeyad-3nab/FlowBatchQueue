/** Copy-on-write working set for one reduce() call. Internal to the engine. */
import type {
  Batch, DownloadTask, EngineContext, Job, JobCounts, JobId, JobStatus, Json, QueueState,
} from '../types';
import type { Change, Effect, ReduceResult } from './events';
import { EMPTY_BY_STATUS } from './build';

export class Draft {
  batch: Batch;
  readonly jobs: Record<JobId, Job>;
  dependents: Record<JobId, JobId[]>;
  readonly effects: Effect[] = [];
  readonly journal: Change[] = [];
  readonly downloads: DownloadTask[] = [];
  private readonly before = new Map<JobId, Job | undefined>();
  private readonly orig: QueueState;
  private batchTouched = false;
  /** true when the event was ignored (stale / invalid): finish() then returns the original state. */
  ignored = false;

  constructor(state: QueueState, readonly ctx: EngineContext) {
    this.orig = state;
    this.batch = state.batch;
    this.jobs = { ...state.jobs };
    this.dependents = state.dependents as Record<JobId, JobId[]>;
  }

  get now(): number { return this.ctx.now; }
  get cfg(): Batch['config'] { return this.batch.config; }

  job(id: JobId): Job {
    const j = this.jobs[id];
    if (!j) throw new Error(`unknown job ${id}`);
    return j;
  }

  /** Replace a job with a modified shallow clone. `fn` may assign or delete fields; nested objects must be replaced, not mutated. */
  update(id: JobId, fn: (j: Job) => void): Job {
    const old = this.job(id);
    if (!this.before.has(id)) this.before.set(id, old);
    const next: Job = { ...old };
    fn(next);
    next.updatedAt = this.now;
    this.jobs[id] = next;
    this.cache = null;
    return next;
  }

  addJob(job: Job): void {
    this.before.set(job.id, undefined);
    this.jobs[job.id] = job;
    this.cache = null;
    this.dependents = { ...this.dependents, [job.id]: [] };
    for (const dep of job.deps) this.dependents[dep] = [...(this.dependents[dep] ?? []), job.id];
  }

  patchBatch(fn: (b: Batch) => void): void {
    const next: Batch = { ...this.batch };
    fn(next);
    this.batch = next;
    this.cache = null;
    this.batchTouched = true;
  }

  effect(e: Effect): void { this.effects.push(e); }
  note(type: string, data: Json): void { this.journal.push({ entity: 'journal', type, data }); }

  ids(status: JobStatus): JobId[] {
    const out: JobId[] = [];
    for (const id of this.batch.jobIds) if ((this.jobs[id] as Job).status === status) out.push(id);
    return out;
  }

  private cache: Job[] | null = null;
  /** Jobs in batch order; cached until the next update/addJob (hot path: several passes per Tick). */
  all(): Job[] {
    if (this.cache) return this.cache;
    const out = new Array<Job>(this.batch.jobIds.length);
    for (let i = 0; i < out.length; i++) out[i] = this.jobs[this.batch.jobIds[i] as JobId] as Job;
    return (this.cache = out);
  }

  static count(jobs: readonly Job[]): JobCounts {
    const c: JobCounts = { total: jobs.length, pending: 0, running: 0, succeeded: 0, failed: 0, blocked: 0, cancelled: 0, indeterminate: 0 };
    for (const j of jobs) {
      switch (j.status) {
        case 'pending': c.pending++; break;
        case 'running': c.running++; break;
        case 'succeeded': c.succeeded++; break;
        case 'failed': c.failed++; break;
        case 'blocked_dependency': c.blocked++; break;
        case 'cancelled': c.cancelled++; break;
        case 'indeterminate': c.indeterminate++; break;
      }
    }
    return c;
  }

  finish(): ReduceResult {
    if (this.ignored) {
      return { state: this.orig, changes: [...this.journal], effects: [] };
    }
    const all = this.all();
    const counts = Draft.count(all);
    const old = this.batch.counts;
    if (this.before.size > 0 && JSON.stringify(old) !== JSON.stringify(counts)) {
      this.patchBatch(b => { b.counts = counts; });
    }
    const changes: Change[] = [];
    for (const [id, b] of this.before) {
      const after = this.jobs[id] as Job;
      changes.push(b ? { entity: 'job', before: b, after } : { entity: 'job', after });
    }
    if (this.batchTouched) {
      const b = { ...this.batch, updatedAt: this.now };
      this.batch = b;
      changes.push({ entity: 'batch', before: this.orig.batch, after: b });
    }
    for (const t of this.downloads) changes.push({ entity: 'download', create: t });
    changes.push(...this.journal);

    const byStatus = EMPTY_BY_STATUS();
    for (const j of all) byStatus[j.status].push(j.id);
    const state: QueueState = { batch: this.batch, jobs: this.jobs, dependents: this.dependents, byStatus };
    return { state, changes, effects: this.effects };
  }
}
