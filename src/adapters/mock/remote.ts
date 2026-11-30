/**
 * MockRemote: an in-memory "service" whose lifetime is independent of the orchestrator (flow-adapter-spec §5.1).
 * A worker "crash" in tests discards the orchestrator but keeps this object, so remote work keeps progressing.
 */
import type { AssetId, AssetRef } from '../../core/types';
import type { AdapterOutput, GenerationRequest } from '../flow/FlowAdapter';

export interface RemoteJob {
  ref: string;
  idempotencyKey: string;
  jobKey: string;
  createdAt: number;
  completeAt: number;
  cancelled: boolean;
  request: GenerationRequest;
  polls: number;
}

export interface CallRecord {
  type: 'connect' | 'list' | 'submit' | 'poll' | 'fetch' | 'cancel';
  at: number;
  idempotencyKey?: string;
  remoteRef?: string;
  jobKey?: string;
}

export class MockRemote {
  readonly jobs = new Map<string, RemoteJob>();
  private readonly byKey = new Map<string, string>();
  readonly calls: CallRecord[] = [];
  readonly submitCountByKey: Record<string, number> = {};
  readonly submitCountByJobKey: Record<string, number> = {};
  /** How many remote jobs actually exist per idempotency key — ground truth for duplicate detection. */
  readonly createdWorkByKey: Record<string, number> = {};
  readonly launchTimes: number[] = [];
  peakConcurrency = 0;
  private counter = 0;
  library: AssetRef[] = [];

  record(c: CallRecord): void { this.calls.push(c); }

  callsOf(type: CallRecord['type']): CallRecord[] { return this.calls.filter(c => c.type === type); }

  nextAssetRef(): string { this.counter += 1; return `mock://asset/${this.counter}`; }

  /** Creates (or, if `idempotent`, returns the existing) remote job for this key. */
  createWork(a: { key: string; jobKey: string; idempotent: boolean; now: number; latencyMs: number; request: GenerationRequest }): RemoteJob {
    if (a.idempotent) {
      const ref = this.byKey.get(a.key);
      const existing = ref ? this.jobs.get(ref) : undefined;
      if (existing) return existing;
    }
    const ref = `mock://job/${this.jobs.size + 1}`;
    const job: RemoteJob = { ref, idempotencyKey: a.key, jobKey: a.jobKey, createdAt: a.now, completeAt: a.now + a.latencyMs, cancelled: false, request: a.request, polls: 0 };
    this.jobs.set(ref, job);
    this.byKey.set(a.key, ref);
    this.createdWorkByKey[a.key] = (this.createdWorkByKey[a.key] ?? 0) + 1;
    this.launchTimes.push(a.now);
    this.peakConcurrency = Math.max(this.peakConcurrency, this.aliveCount(a.now));
    return job;
  }

  aliveCount(now: number): number {
    let n = 0;
    for (const j of this.jobs.values()) if (!j.cancelled && j.createdAt <= now && now < j.completeAt) n++;
    return n;
  }

  get totalCreated(): number { return this.jobs.size; }

  outputsFor(job: RemoteJob, o: { bytesPerOutput: number; outputsPerJob: number }): AdapterOutput[] {
    const out: AdapterOutput[] = [];
    for (let i = 0; i < o.outputsPerJob; i++) {
      const mediaRef = this.nextAssetRef();
      const kind = job.request.kind;
      const header = `${job.idempotencyKey}#${i}`;
      const bytes = new Blob([header.padEnd(o.bytesPerOutput, '.')], { type: kind === 'video' ? 'video/mp4' : 'image/png' });
      out.push({ kind, mime: kind === 'video' ? 'video/mp4' : 'image/png', mediaRef, bytes });
    }
    return out;
  }

  seedLibrary(items: { name: string; createdAt: number; mime?: string }[]): void {
    this.library = items.map((x, i) => ({
      id: `asset_${i + 1}` as AssetId, mediaRef: this.nextAssetRef(), displayName: x.name, normalizedNames: [x.name.toLowerCase()], createdAt: x.createdAt, kind: 'image' as const,
    }));
  }
}
