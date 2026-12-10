/**
 * Shared, serialisable domain types. Frozen from docs/implementation/data-model.md (G0-approved).
 * Pure: no functions, no Date, no Map, nothing browser-specific.
 */

export type Id<T extends string> = string & { readonly __kind: T };
export type BatchId = Id<'batch'>;
export type JobId = Id<'job'>;
export type OutputId = Id<'output'>;
export type DownloadTaskId = Id<'dl'>;
export type AssetId = Id<'asset'>;
export type CommandId = Id<'cmd'>;
export type LeaseToken = Id<'lease'>;
export type BlobKey = Id<'blob'>;

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type EpochMs = number;

// ───────────────────────── errors ─────────────────────────

export type FlowErrorCode =
  | 'AUTH_EXPIRED' | 'NO_SESSION' | 'RATE_LIMITED' | 'QUOTA_EXHAUSTED' | 'ABUSE_BLOCK'
  | 'CONTENT_POLICY' | 'TRANSIENT' | 'TIMEOUT' | 'INVALID_REQUEST' | 'REFERENCE_NOT_FOUND'
  | 'CANCELLED' | 'UNKNOWN';

export type EngineErrorCode =
  | 'SIBLING_POLICY_BLOCK' | 'ORPHAN_LIMIT' | 'JOB_TIMEOUT' | 'POLL_EXHAUSTED'
  | 'REMOTE_STILL_RUNNING' | 'SUBMIT_UNCERTAIN' | 'USER_DISMISSED' | 'INTERNAL';

/**
 * Acceptance of a `submit` call. REQUIRED on every FlowError thrown from `submit`.
 *  - 'not_accepted': positive evidence the service created no work.
 *  - 'unknown':      the request may have reached the service. Missing value is treated as 'unknown'.
 */
export type SubmitAcceptance = 'not_accepted' | 'unknown';

export interface FlowError {
  code: FlowErrorCode;
  message: string;
  retryAfterMs?: number;
  detail?: Json;
  acceptance?: SubmitAcceptance;
}

// ───────────────────────── configuration ─────────────────────────

export interface RetryPolicy {
  maxAttempts: number; // TOTAL attempts per retry cycle, including the first (OD-4, default 3)
  backoff: { baseMs: number; factor: number; maxMs: number; jitter: number };
  retryOn: FlowErrorCode[];
  orphanRecoveryLimit: number;
  onUnknownAcceptance: 'indeterminate' | 'retry_same_key';
}

export interface SchedulingPolicy {
  maxConcurrent: number;
  minStaggerMs: number;
  pollIntervalMs: number;
  minPollIntervalMs: number;
  maxPollIntervalMs: number;
  maxPollFailures: number;
  callTimeoutMs: number;
  jobTimeoutMs: number;
  leaseTtlMs: number; // ONE step only; must be >= 2*callTimeoutMs + 5000
  stopGraceMs: number;
  acceptLateResults: boolean;
  throttle: { enabled: boolean; maxLevel: number; cooldownMs: number; recoveryStreak: number };
}

export interface DownloadConfig {
  enabled: boolean;
  /**
   * false: every file goes straight into the Downloads folder. true: into `folderRoot/Images|Videos/batch_<stamp>/`.
   * Saved settings from before this option get the default (false), as the user asked on 2026-12-03.
   */
  subfolders: boolean;
  folderRoot: string;
  namingTemplate: 'seq' | 'seq-slug' | 'name-first';
  maxAttempts: number;
  backoff: RetryPolicy['backoff'];
  maxUrlRecreations: number;
  stallTimeoutMs: number;
  urlFailureThreshold: number;
  dataUrlMaxBytes: number;
}

export type VideoMode = 'text' | 'start' | 'start_end' | 'reference';

// ── Reference selection (AD-3; queue-engine-spec §3) ──
/** Organisational only: every image slot is sent to the adapter as role 'reference'. */
export type ImageSlot = 'subject' | 'scene' | 'style';

/** Lowest-priority source (third): tag > per-prompt mapping > global. */
export interface GlobalReferences {
  image: { subject: AssetId[]; scene: AssetId[]; style: AssetId[] };
  video: { start?: AssetId; end?: AssetId; refs: AssetId[] };
}

/** Middle-priority source; library assets only. Data shape only until the Phase B UI. */
export interface PromptReferenceMapping { start?: AssetId; end?: AssetId; refs?: AssetId[] }

export interface ReferenceSelection {
  global: GlobalReferences;
  perPrompt: { [promptIndex: number]: PromptReferenceMapping };
}

/** Adapter-declared reference limits (U-1): effective list cap = min(config.maxReferencesPerJob, the limit for the batch kind). */
export interface ReferenceLimits { image: { perSlot: number; total: number }; video: { refs: number } }

export interface BatchConfig {
  kind: 'image' | 'video';
  adapterId: string;
  model: string;
  aspect: string;
  variantsPerPrompt: number;
  video?: { mode: VideoMode; durationSec: number };
  references: ReferenceSelection;
  /** Cap for the resolved `reference` list of one job (default 100). Effective cap = min(this, adapter capability). */
  maxReferencesPerJob: number;
  scheduling: SchedulingPolicy;
  retry: RetryPolicy;
  download: DownloadConfig;
  adapterOptions: { [k: string]: Json };
}

export interface Settings {
  schemaVersion: number;
  defaults: Omit<BatchConfig, 'adapterId'> & { speed: 'slow' | 'balanced' | 'fast' | 'custom' };
  history: { maxBatchesPerKind: number; maxStoredBytes: number };
}

// ───────────────────────── prompts and assets ─────────────────────────

export type RefRole = 'reference' | 'start' | 'end';

export type PromptSegment =
  | { t: 'text'; text: string }
  | { t: 'ref'; role: RefRole; name: string; raw: string };

export type DiagnosticCode =
  | 'E_NO_PROMPTS' | 'E_TOO_MANY_PROMPTS' | 'E_FILE_TOO_LARGE' | 'E_CONTROL_CHARS' | 'E_EMPTY_PROMPT'
  | 'E_EMPTY_NAME'
  | 'E_MULTI_NAME' | 'E_DUP_NAME' | 'E_SELF_REF' | 'E_CYCLE' | 'E_UNRESOLVED_REF'
  | 'E_FRAME_TAG_IN_IMAGE_MODE' | 'E_MISSING_FRAME' | 'E_MISSING_REFERENCE' | 'E_TOO_MANY_REFS'
  | 'W_FORWARD_REF' | 'W_SHADOWS_ASSET' | 'W_AMBIGUOUS_ASSET' | 'W_UNUSED_NAME'
  | 'W_TAG_IGNORED_IN_MODE';

export interface Diagnostic {
  severity: 'error' | 'warning';
  code: DiagnosticCode;
  promptIndex?: number;
  message: string;
  related?: number[];
}

export interface ParsedPrompt {
  index: number;
  raw: string;
  plainText: string;
  segments: PromptSegment[];
  producesName?: string;
  producesDisplay?: string;
  diagnostics: Diagnostic[];
}

export interface AssetRef {
  id: AssetId;
  mediaRef: string;
  displayName: string;
  normalizedNames: string[];
  createdAt: EpochMs;
  kind: 'image' | 'video';
}

// ───────────────────────── batch and jobs ─────────────────────────

export type BatchStatus = 'created' | 'running' | 'paused' | 'paused_system' | 'stopping' | 'stopped' | 'completed';
export type SystemPauseReason = 'ABUSE_BLOCK' | 'QUOTA_EXHAUSTED' | 'NEEDS_SESSION' | 'NEEDS_ATTENTION' | 'STORAGE_FULL';
export type BatchOutcome = 'success' | 'partial' | 'failed';

export interface JobCounts {
  total: number; pending: number; running: number; succeeded: number; failed: number;
  blocked: number; cancelled: number; indeterminate: number;
}

export interface Batch {
  id: BatchId;
  rev: number;
  status: BatchStatus;
  pauseReason?: SystemPauseReason;
  outcome?: BatchOutcome;
  config: BatchConfig;
  folder: string;
  prompts: ParsedPrompt[];
  assets: AssetRef[];
  jobIds: JobId[];
  counts: JobCounts;
  runId: number;
  launch: { nextLaunchAt: EpochMs };
  throttle: { level: number; lastChangeAt: EpochMs; successStreak: number };
  downloads: { total: number; completed: number; failed: number };
  restoredFrom?: BatchId;
  /** P2 note N2: when Stop was requested (stopGraceMs is measured from here). */
  stopRequestedAt?: EpochMs;
  createdAt: EpochMs; startedAt?: EpochMs; finishedAt?: EpochMs; updatedAt: EpochMs;
}

export type JobStatus =
  | 'pending' | 'running' | 'succeeded' | 'failed'
  | 'blocked_dependency' | 'cancelled' | 'indeterminate';

export type JobPhase = 'submitting' | 'polling' | 'finalizing';

/** A lease protects ONE executing adapter step. It is absent while a job waits for nextPollAt. */
export interface Lease {
  token: LeaseToken;
  owner: string;
  step: 'submit' | 'poll' | 'finalize';
  expiresAt: EpochMs;
  heartbeatAt: EpochMs;
}

export type CancelProof = 'never_launched' | 'never_dispatched' | 'not_accepted' | 'remote_cancelled';

export interface Uncertainty {
  phase: 'submit' | 'poll';
  submissionSeq: number;
  hadRemoteRef: boolean;
  cause: { code: FlowErrorCode | EngineErrorCode; message: string };
  at: EpochMs;
}

export interface ReferenceBinding {
  role: RefRole;
  /** Normalised token (origin 'tag') or the asset display name (mapping/global). */
  name: string;
  /** Which source resolved the role (priority tag > mapping > global). */
  origin: 'tag' | 'mapping' | 'global';
  /** Only for origin 'global' in image batches; organisational. */
  slot?: ImageSlot;
  /** 'job' only for origin 'tag'. */
  source: { type: 'job'; jobId: JobId } | { type: 'asset'; assetId: AssetId };
}

export interface JobRequest {
  segments: PromptSegment[];
  references: ReferenceBinding[];
  producesName?: string;
  kind: 'image' | 'video';
  model: string;
  aspect: string;
  video?: BatchConfig['video'];
}

export interface JobErrorRecord {
  code: FlowErrorCode | EngineErrorCode;
  message: string;
  at: EpochMs;
  attempt: number;
}

export interface JobOutput {
  id: OutputId;
  kind: 'image' | 'video';
  mime: string;
  mediaRef: string;
  directUrl?: string;
  blobKey?: BlobKey;
  width?: number; height?: number; durationSec?: number;
  displayName?: string;
}

export interface JobResult {
  outputs: JobOutput[];
  completedAt: EpochMs;
  adapterMeta?: Json;
}

export interface Job {
  id: JobId; batchId: BatchId; rev: number;
  key: string;
  promptIndex: number; variant: number;
  regenOf?: JobId;
  origin: 'run' | 'carried';
  request: JobRequest;
  deps: JobId[];
  status: JobStatus;
  phase?: JobPhase;
  /** BUDGET consumed in the CURRENT retry cycle (<= maxAttempts). Reset when a cycle begins; never refunded by cancellation (AD-5). */
  attempts: number;
  /** Lifetime T1 launches; monotonic. */
  launchCount: number;
  /** Lifetime submit calls that may have reached the service (dispatch marker committed); monotonic; <= launchCount. */
  dispatchCount: number;
  orphanRecoveries: number;
  manualRetries: number;
  submissionSeq: number;
  keyReuse: boolean;
  idempotencyKey: string;
  notBefore: EpochMs;
  lease?: Lease;
  /** Marker of the CURRENT submit call; cleared at T1; absent => the call never started. */
  dispatchedAt?: EpochMs;
  /** Latest dispatch ever (audit); never cleared. */
  lastDispatchedAt?: EpochMs;
  remoteRef?: string;
  nextPollAt?: EpochMs;
  pollFailures: number;
  uncertain?: Uncertainty;
  cancelProof?: CancelProof;
  /** P2 note N3: a remote-cancel step was issued for this job. */
  remoteCancel?: { reason: 'stop' | 'timeout'; requestedAt: EpochMs; failed: boolean };
  blockedBy?: JobId[];
  progress?: { pct?: number; label?: string };
  result?: JobResult;
  lastError?: JobErrorRecord;
  createdAt: EpochMs;
  /** FIRST launch; set once, never reset (AD-5). */
  startedAt?: EpochMs;
  /** Latest T1. */
  attemptStartedAt?: EpochMs;
  /** Latest remote acceptance; cleared when new remote work starts (T10, T12a). */
  acceptedAt?: EpochMs;
  /** Accumulated ACTIVE remote time of the current timeout window (AD-4); 0 when none. */
  remoteActiveMs: number;
  /** Start of the open active interval; present iff running with a remoteRef and polling not suspended. */
  remoteClockSince?: EpochMs;
  finishedAt?: EpochMs; updatedAt: EpochMs;
}

export interface QueueState {
  batch: Batch;
  jobs: Readonly<Record<JobId, Job>>;
  dependents: Readonly<Record<JobId, JobId[]>>;
  byStatus: Readonly<Record<JobStatus, JobId[]>>;
}

/** P2 note N1: adapter traits the reducer needs (spec §6.2, §10). */
export interface AdapterTraits { submitIsIdempotent: boolean; supportsAbort: boolean }

export interface EngineContext {
  now: EpochMs;
  rng(): number;
  newId(kind: string): string;
  adapter: AdapterTraits;
  /** Written into Lease.owner (default 'engine'). */
  ownerId?: string;
}

// ───────────────────────── downloads ─────────────────────────

export type DownloadStatus = 'pending' | 'acquiring' | 'ready' | 'downloading' | 'completed' | 'failed' | 'cancelled';

export type DownloadErrorCode =
  | 'ACQUIRE_FAILED' | 'BLOB_MISSING' | 'INTERRUPTED' | 'USER_CANCELED' | 'URL_LOST'
  | 'INVALID_FILENAME' | 'START_FAILED' | 'STORAGE_FULL';

export type DownloadStrategy = 'offscreen_blob' | 'panel_blob' | 'data_url' | 'manual_save';

export interface DownloadTask {
  id: DownloadTaskId; rev: number;
  kind: 'output' | 'export';
  batchId: BatchId; jobId?: JobId; outputId?: OutputId;
  export?: { outputIds: OutputId[]; part: number; of: number };
  status: DownloadStatus;
  /** Template-derived, sanitised name supplied by the reducer (AD-6). */
  requestedFilename: string;
  /** FINAL relative path, unique within the batch; assigned by the Download Manager (provisionally equal to requestedFilename). */
  filename: string;
  source: { type: 'directUrl'; url: string } | { type: 'stored'; blobKey: BlobKey };
  strategy: DownloadStrategy;
  needsUserAction?: 'SAVE_FROM_PANEL';
  pendingUrl?: string;
  urlGeneration: number;
  urlRecreations: number;
  lastProgressAt?: EpochMs; lastBytesReceived?: number;
  attempts: number; maxAttempts: number; notBefore: EpochMs;
  chromeDownloadId?: number;
  finalPath?: string; bytes?: number;
  warning?: 'RENAMED_BY_OTHER' | 'UNIQUIFIED';
  lease?: Lease;
  error?: { code: DownloadErrorCode; message: string; interruptReason?: string; at: EpochMs };
  createdAt: EpochMs; updatedAt: EpochMs;
}

// ───────────────────────── history ─────────────────────────

export interface HistoryOutput {
  jobId: JobId; outputId: OutputId; kind: 'image' | 'video'; mime: string;
  filename: string; stored: boolean; bytes?: number;
  downloadStatus: DownloadStatus | 'none';
}

export interface HistoryRecord {
  id: BatchId;
  schemaVersion: number;
  kind: 'image' | 'video';
  title: string;
  createdAt: EpochMs; finishedAt?: EpochMs;
  status: BatchStatus; outcome?: BatchOutcome; pauseReason?: SystemPauseReason;
  counts: JobCounts;
  config: BatchConfig;
  promptsRaw: string[];
  outputs: HistoryOutput[];
  downloads: Batch['downloads'];
  exports: { at: EpochMs; filename: string; parts: number; files: number }[];
  restoredFrom?: BatchId;
}
