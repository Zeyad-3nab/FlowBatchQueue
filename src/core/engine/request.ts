/** Builds the adapter-facing references for a job at launch time (AT-DEP-12, AT-DEP-13). Pure. */
import type { Job, QueueState } from '../types';

export type ReferenceResolution =
  | { ok: true; references: { role: 'reference' | 'start' | 'end'; mediaRef: string }[] }
  | { ok: false; code: 'INTERNAL'; message: string };

export function resolveReferences(state: QueueState, job: Job): ReferenceResolution {
  const references: { role: 'reference' | 'start' | 'end'; mediaRef: string }[] = [];
  for (const b of job.request.references) {
    if (b.source.type === 'asset') {
      const a = state.batch.assets.find(x => x.id === (b.source as { assetId: string }).assetId);
      if (!a) return { ok: false, code: 'INTERNAL', message: `asset snapshot missing for reference "${b.name}"` };
      references.push({ role: b.role, mediaRef: a.mediaRef });
    } else {
      const p = state.jobs[b.source.jobId];
      const ref = p?.result?.outputs[0]?.mediaRef;
      if (!p || p.status !== 'succeeded' || !ref) return { ok: false, code: 'INTERNAL', message: `producer output missing for reference "${b.name}"` };
      references.push({ role: b.role, mediaRef: ref });
    }
  }
  return { ok: true, references };
}
