/** Panel ⇄ worker messaging contract (architecture §6). Shared by both sides; types only plus constants. */
import type { BatchConfig, BatchId, Diagnostic, DownloadTaskId, JobId } from '../core/types';
import type { SpeedPreset } from '../core/engine/defaults';

export const CMD_MESSAGE = 'fbq-cmd';
export const OFFSCREEN_TARGET = 'fbq-offscreen';
export const CHANGES_CHANNEL = 'tat-changes';

export type ConfigOverrides = Partial<Omit<BatchConfig, 'scheduling' | 'retry' | 'download'>> & {
  speed?: SpeedPreset;
  scheduling?: Partial<BatchConfig['scheduling']>;
  retry?: Partial<BatchConfig['retry']>;
  download?: Partial<BatchConfig['download']>;
};

export interface CommandArgs {
  createBatch: { text: string; config?: ConfigOverrides; start?: boolean };
  startBatch: { batchId: BatchId };
  pauseBatch: { batchId: BatchId };
  resumeBatch: { batchId: BatchId };
  stopBatch: { batchId: BatchId };
  retryJob: { batchId: BatchId; jobId: JobId };
  retryFailed: { batchId: BatchId };
  regenerateJob: { batchId: BatchId; jobId: JobId };
  resolveIndeterminate: { batchId: BatchId; jobId: JobId; action: 'retry' | 'resume_poll' | 'dismiss'; acknowledgeDuplicateRisk?: boolean };
  retryDownloads: { batchId: BatchId };
  markSaved: { taskId: DownloadTaskId; filename: string; bytes: number };
  exportZip: { batchId: BatchId };
  restoreFromHistory: { batchId: BatchId };
  deleteHistory: { batchId: BatchId };
  updateSettings: { settings: unknown };
  ping: Record<string, never>;
  /** Is a Google Flow project tab open, signed in and free? */
  flowStatus: Record<string, never>;
  /** Which of these @names have an image of that name in the open Flow project? (`checked: false` = no Flow tab to ask) */
  flowReferences: { names: string[] };
  /** Upload an image into the open Flow project as `<name>.<ext>`, so `@name` finds it. */
  uploadReference: { name: string; mime: string; base64: string; replace?: boolean };
}

export type CommandName = keyof CommandArgs;

export interface CommandMessage<N extends CommandName = CommandName> {
  type: typeof CMD_MESSAGE;
  name: N;
  commandId: string;
  args: CommandArgs[N];
}

export type ErrorCode = 'INVALID_STATE' | 'VALIDATION_FAILED' | 'INVALID_CONFIG' | 'NOT_FOUND' | 'BAD_REQUEST' | 'INTERNAL' | 'READ_ONLY';

export type Reply =
  | { ok: true; data: unknown }
  | { ok: false; error: { code: ErrorCode; message: string; diagnostics?: Diagnostic[]; fields?: { field: string; message: string }[] } };

export interface Health { lastTickAt?: number; alarm: boolean; now: number; readOnly: boolean; adapter: string }
