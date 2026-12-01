/** Engine events, effects and changes (queue-engine-spec §6). */
import type {
  Batch, DownloadTask, EpochMs, FlowError, Job, JobId, JobResult, Json, LeaseToken, QueueState,
} from '../types';

export type EngineEvent =
  | { type: 'Tick' }
  | { type: 'StartBatch' } | { type: 'UserPause' } | { type: 'UserResume' } | { type: 'UserStop' }
  | { type: 'UserRetryJob'; jobId: JobId } | { type: 'UserRetryFailed' }
  | { type: 'UserRegenerate'; jobId: JobId }
  | { type: 'ResolveIndeterminate'; jobId: JobId; action: 'retry' | 'resume_poll' | 'dismiss'; acknowledgeDuplicateRisk?: boolean }
  | { type: 'StepStarted'; jobId: JobId; token: LeaseToken; step: 'submit' | 'poll' }
  | { type: 'JobAccepted'; jobId: JobId; token: LeaseToken; remoteRef: string; pollAfterMs?: number }
  | { type: 'JobPollPending'; jobId: JobId; token: LeaseToken; progress?: Job['progress']; pollAfterMs?: number }
  | { type: 'JobSucceeded'; jobId: JobId; token: LeaseToken; result: JobResult }
  | { type: 'JobFailed'; jobId: JobId; token: LeaseToken; phase: 'submit' | 'poll' | 'finalize'; error: FlowError }
  | { type: 'JobCancelConfirmed'; jobId: JobId; token: LeaseToken; proof: 'not_accepted' | 'remote_cancelled' }
  | { type: 'SessionRestored' }
  /** Recovery R6: the session probe for a running batch failed (background-lifecycle §4). */
  | { type: 'SessionCheckFailed'; error: FlowError }
  | { type: 'StorageFull' };

export type Effect =
  | { type: 'launch'; jobId: JobId; token: LeaseToken; step: 'submit' | 'poll' }
  | { type: 'abort'; jobId: JobId; token: LeaseToken }
  | { type: 'cancelRemote'; jobId: JobId; token: LeaseToken; remoteRef: string }
  | { type: 'wake'; at: EpochMs }
  | { type: 'kickDownloads' }
  | { type: 'probeSession' };

/** `before` is absent when the job is created (UserRegenerate) — see docs/implementation/p2-interface-notes.md N4. */
export type Change =
  | { entity: 'job'; before?: Job; after: Job }
  | { entity: 'batch'; before: Batch; after: Batch }
  | { entity: 'download'; create: DownloadTask }
  | { entity: 'journal'; type: string; data: Json };

export interface ReduceResult { state: QueueState; changes: Change[]; effects: Effect[] }
