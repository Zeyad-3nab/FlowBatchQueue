/**
 * FlowAdapter interface (types only). Frozen from docs/implementation/flow-adapter-spec.md.
 * Until gate G1 the ONLY implementation is src/adapters/mock. No real Flow adapter exists or may be added.
 */
import type { AssetRef, EpochMs, Json, PromptSegment, RefRole, ReferenceLimits } from '../../core/types';

export interface AdapterCapabilities {
  id: string;
  kinds: ('image' | 'video')[];
  needsSession: boolean;
  /** true ⇒ repeating submit with the SAME idempotencyKey never creates a second remote job. Must be false unless provable. */
  submitIsIdempotent: boolean;
  /** true ⇒ cancel(remoteRef) exists and resolves only after cancellation is confirmed. */
  supportsAbort: boolean;
  supportsDirectUrl: boolean;
  maxReferencesPerJob: number;
  /** Per-kind limits (original: image 100 per global slot / 100 total, video reference list 8). */
  referenceLimits: ReferenceLimits;
  referenceRoles: RefRole[];
  models: { id: string; kind: 'image' | 'video'; label: string }[];
}

export interface CallContext {
  /** Already combined with callTimeoutMs. Cancellation NEVER implies the request was not accepted. */
  signal: AbortSignal;
  idempotencyKey: string;
  now(): EpochMs;
}

export interface GenerationRequest {
  kind: 'image' | 'video';
  prompt: PromptSegment[];
  references: { role: RefRole; mediaRef: string }[];
  model: string;
  aspect: string;
  video?: { mode: string; durationSec: number };
  options: { [k: string]: Json };
}

export interface AdapterOutput {
  kind: 'image' | 'video';
  mime: string;
  mediaRef: string;
  directUrl?: string;
  bytes?: Blob;
  width?: number; height?: number; durationSec?: number;
  displayName?: string;
}

export interface AdapterResult { outputs: AdapterOutput[]; meta?: Json }

export type SubmitOutcome =
  | { kind: 'completed'; result: AdapterResult }
  | { kind: 'accepted'; remoteRef: string; pollAfterMs?: number };

export type PollOutcome =
  | { kind: 'pending'; progress?: { pct?: number; label?: string }; pollAfterMs?: number }
  | { kind: 'completed'; result: AdapterResult };

export interface SessionInfo { accountLabel?: string; projectLabel?: string; sessionId: string }

export interface FlowAdapter {
  capabilities(): AdapterCapabilities;
  connect(ctx: CallContext): Promise<SessionInfo>;
  listAssets(ctx: CallContext): Promise<AssetRef[]>;
  uploadAsset(file: { name: string; mime: string; data: Blob }, ctx: CallContext): Promise<AssetRef>;
  /** Every error thrown here MUST be a FlowError with `acceptance` set (spec §1.1). */
  submit(req: GenerationRequest, ctx: CallContext): Promise<SubmitOutcome>;
  poll(remoteRef: string, ctx: CallContext): Promise<PollOutcome>;
  fetchAsset(output: { mediaRef: string; directUrl?: string }, ctx: CallContext): Promise<Blob>;
  cancel?(remoteRef: string, ctx: CallContext): Promise<void>;
  setDisplayName?(mediaRef: string, name: string, ctx: CallContext): Promise<void>;
  /**
   * Does a job for `model` need a signed-in session (recovery R6)? Only adapters that serve several backends (the router)
   * implement it; otherwise `capabilities().needsSession` applies to every job.
   */
  needsSessionFor?(model: string): boolean;
  /**
   * Google Flow: which of these @names have no image of that title in the open Flow project (`missing`). undefined = could not
   * check (no Flow tab); a missing image is then reported when its prompt is prepared.
   */
  checkNamedAssets?(names: string[], ctx: CallContext): Promise<{ missing: string[] } | undefined>;
  /**
   * Google Flow: upload an image into the open Flow project so `@name` finds it. `exists`: an image of that name was already
   * there and nothing was uploaded (unless `replace`).
   */
  uploadNamedAsset?(file: { name: string; mime: string; data: Blob; replace?: boolean }, ctx: CallContext): Promise<{ status: 'uploaded' | 'exists'; title: string; project: string }>;
}
