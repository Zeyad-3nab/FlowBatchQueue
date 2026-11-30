/** HistoryRecord derivation (data-model §5). Pure: history rows follow authoritative state (R7), never heuristics. */
import type { DownloadTask, HistoryOutput, HistoryRecord, QueueState } from '../core/types';

export const HISTORY_SCHEMA_VERSION = 1;

export function batchTitle(s: QueueState): string {
  const first = s.batch.prompts[0]?.plainText.replace(/\s+/g, ' ').trim() ?? '';
  const short = first.length > 60 ? `${first.slice(0, 57)}…` : first;
  const more = s.batch.prompts.length - 1;
  return more > 0 ? `${short} (+${more})` : short;
}

export function historyFromState(s: QueueState, tasks: readonly DownloadTask[], prev?: HistoryRecord): HistoryRecord {
  const b = s.batch;
  const byOutput = new Map<string, DownloadTask>();
  for (const t of tasks) if (t.kind === 'output' && t.outputId) byOutput.set(t.outputId, t);
  const prevOut = new Map<string, HistoryOutput>((prev?.outputs ?? []).map(o => [o.outputId, o]));
  const outputs: HistoryOutput[] = [];
  for (const id of b.jobIds) {
    const j = s.jobs[id];
    if (!j || j.status !== 'succeeded' || !j.result) continue;
    for (const o of j.result.outputs) {
      const task = byOutput.get(o.id);
      const old = prevOut.get(o.id);
      outputs.push({
        jobId: j.id, outputId: o.id, kind: o.kind, mime: o.mime,
        filename: task?.finalPath ?? task?.filename ?? old?.filename ?? '',
        stored: old ? old.stored : o.blobKey !== undefined,
        ...(task?.bytes !== undefined ? { bytes: task.bytes } : old?.bytes !== undefined ? { bytes: old.bytes } : {}),
        downloadStatus: task?.status ?? 'none',
      });
    }
  }
  return {
    id: b.id, schemaVersion: HISTORY_SCHEMA_VERSION, kind: b.config.kind, title: prev?.title ?? batchTitle(s),
    createdAt: b.createdAt, ...(b.finishedAt !== undefined ? { finishedAt: b.finishedAt } : {}),
    status: b.status, ...(b.outcome ? { outcome: b.outcome } : {}), ...(b.pauseReason ? { pauseReason: b.pauseReason } : {}),
    counts: b.counts, config: b.config, promptsRaw: b.prompts.map(p => p.raw), outputs, downloads: b.downloads,
    exports: prev?.exports ?? [], ...(b.restoredFrom ? { restoredFrom: b.restoredFrom } : {}),
  };
}
