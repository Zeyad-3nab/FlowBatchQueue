/**
 * FlowAssistAdapter: Google Flow in ASSISTED mode. One job = one image (Flow "x1"); jobs run one at a time per Flow tab.
 *
 *  submit  → the page prepares settings + prompt and remembers which results already exist ⇒ `accepted`.
 *            Nothing is generated yet, so any failure here is `not_accepted` (Flow only generates after the USER presses
 *            Generate), which makes retries of a failed prepare safe.
 *  poll    → waiting for the user / generating / done (new result row matching the prompt) / failed / lost.
 *  done    → the original file via Flow's own Download button (caught by the bridge), else the page's preview image,
 *            else no bytes (the Download Manager re-acquires later through fetchAsset).
 *  cancel  → clears the prepared prompt if the user has not pressed Generate; refuses otherwise.
 */
import type { AssetRef, FlowError, FlowErrorCode, SubmitAcceptance } from '../../core/types';
import type {
  AdapterCapabilities, AdapterOutput, CallContext, FlowAdapter, GenerationRequest, PollOutcome, SessionInfo, SubmitOutcome,
} from '../flow/FlowAdapter';
import {
  FLOW_ADAPTER_ID, FLOW_ASPECTS, FLOW_MODELS, base64ToBlob, classifyFailure, decodeMediaRef, decodeRef, encodeMediaRef, encodeRef, flowLabelOf,
  normalizePrompt,
  type BytesReply, type CsReply, type CsRequest, type PageErrorCode, type PingReply, type PrepareReply, type StatusReply,
} from './shared';

export interface FlowTab { tabId: number; project: string }

/** Chrome-facing port (infra/chrome/flow-bridge.ts); faked in tests. */
export interface FlowBridge {
  /** A Flow project tab, preferring `project` when given. */
  findTab(project?: string): Promise<FlowTab | undefined>;
  send(tabId: number, req: CsRequest, signal: AbortSignal): Promise<CsReply>;
  /** Run `trigger` (which presses Flow's Download button) and return the bytes of the download it starts. */
  captureDownload(tabId: number, mediaId: string, trigger: () => Promise<void>, signal: AbortSignal): Promise<BytesReply>;
}

/** A poll is a cheap message to the content script; 1 s keeps the gap between "image ready" and "next prompt ready" short. */
export const POLL_WAITING_MS = 1_000;
export const POLL_GENERATING_MS = 1_000;
/** Attempts at reading the original file through Flow's Download button before falling back to the preview. */
export const ORIGINAL_TRIES = 2;
/** `displayName` of an output that is Flow's recompressed WebP preview, not the original file. */
export const PREVIEW_NAME = 'preview';

/** Batch-wide style (adapterOptions.stylePrefix / styleSuffix) wrapped around every prompt. */
export function withStyle(prompt: string, options: Record<string, unknown>): string {
  const pre = typeof options.stylePrefix === 'string' ? normalizePrompt(options.stylePrefix) : '';
  const suf = typeof options.styleSuffix === 'string' ? normalizePrompt(options.styleSuffix) : '';
  return normalizePrompt([pre, prompt, suf].filter(Boolean).join(' ')).replace(/\s+([,.;:!?])/g, '$1');
}

const err = (code: FlowErrorCode, message: string, acceptance?: SubmitAcceptance, retryAfterMs?: number): FlowError =>
  ({ code, message, ...(acceptance ? { acceptance } : {}), ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) });

function pageError(code: PageErrorCode, message: string, acceptance?: SubmitAcceptance): FlowError {
  switch (code) {
    case 'NO_SESSION': return err('NO_SESSION', message, acceptance);
    case 'BUSY': return err('NO_SESSION', message, acceptance);   // pauses the batch until the prompt box is free
    case 'NOT_FOUND': return err('REFERENCE_NOT_FOUND', message, acceptance);
    case 'REFUSED': return err('INVALID_REQUEST', message, acceptance);
    case 'UI_CHANGED': return err('TRANSIENT', `Flow's page did not respond as expected: ${message}`, acceptance);
  }
}

export function flowCapabilities(): AdapterCapabilities {
  return {
    id: FLOW_ADAPTER_ID, kinds: ['image'], needsSession: true, submitIsIdempotent: false, supportsAbort: true, supportsDirectUrl: false,
    maxReferencesPerJob: 0, referenceLimits: { image: { perSlot: 0, total: 0 }, video: { refs: 0 } }, referenceRoles: [],
    models: FLOW_MODELS.map(({ id, kind, label }) => ({ id, kind, label })),
  };
}

export class FlowAssistAdapter implements FlowAdapter {
  constructor(private readonly bridge: FlowBridge) {}

  capabilities(): AdapterCapabilities { return flowCapabilities(); }

  private async call<T>(tabId: number, req: CsRequest, ctx: CallContext, acceptance?: SubmitAcceptance): Promise<T> {
    let r: CsReply;
    try {
      r = await this.bridge.send(tabId, req, ctx.signal);
    } catch (e) {
      if (isFlowError(e)) throw acceptance ? { ...e, acceptance } : e;
      throw err('NO_SESSION', `The Flow tab did not answer (${e instanceof Error ? e.message : String(e)}). Reload the Flow tab.`, acceptance);
    }
    if (!r.ok) throw pageError(r.code, r.message, acceptance);
    return r.data as T;
  }

  private async tab(project: string | undefined, acceptance?: SubmitAcceptance): Promise<FlowTab> {
    const t = await this.bridge.findTab(project);
    if (!t) throw err('NO_SESSION', project ? 'The Google Flow project tab for this batch is not open.' : 'Open a Google Flow project tab (signed in).', acceptance);
    return t;
  }

  async connect(ctx: CallContext): Promise<SessionInfo> {
    const t = await this.tab(undefined);
    const p = await this.call<PingReply>(t.tabId, { op: 'ping' }, ctx);
    if (!p.ready) throw err('NO_SESSION', 'The Flow tab is not showing a project. Open a project in Flow.');
    if (p.overlay) throw err('NO_SESSION', `Close the dialog in Flow ("${p.overlay}").`);
    if (p.busy) throw err('NO_SESSION', 'The Flow prompt box contains other text. Clear it to continue.');
    return { sessionId: `flow:${t.project}`, projectLabel: t.project, accountLabel: 'Google Flow (assisted)' };
  }

  async listAssets(): Promise<AssetRef[]> { return []; }
  async uploadAsset(): Promise<AssetRef> { throw err('INVALID_REQUEST', 'Uploading references to Flow is not supported in assisted mode.'); }

  async submit(req: GenerationRequest, ctx: CallContext): Promise<SubmitOutcome> {
    const NA: SubmitAcceptance = 'not_accepted';
    if (ctx.signal.aborted) throw err('CANCELLED', 'aborted before preparing', NA);
    if (req.kind !== 'image') throw err('INVALID_REQUEST', 'Google Flow assisted mode makes images only.', NA);
    if (req.references.length || req.prompt.some(s => s.t !== 'text')) throw err('INVALID_REQUEST', 'References (@name) are not supported with Google Flow yet.', NA);
    const modelLabel = flowLabelOf(req.model);
    if (!modelLabel) throw err('INVALID_REQUEST', `Unknown Flow model "${req.model}".`, NA);
    if (!(FLOW_ASPECTS as readonly string[]).includes(req.aspect)) throw err('INVALID_REQUEST', `Flow has no ${req.aspect} aspect ratio.`, NA);
    const own = normalizePrompt(req.prompt.map(s => (s.t === 'text' ? s.text : '')).join(''));
    if (!own) throw err('INVALID_REQUEST', 'Empty prompt.', NA);
    const prompt = withStyle(own, req.options);

    const t = await this.tab(undefined, NA);
    const jobLabel = typeof req.options.jobLabel === 'string' ? req.options.jobLabel : 'the next prompt';
    const p = await this.call<PrepareReply>(t.tabId, { op: 'prepare', prompt, modelLabel, aspect: req.aspect, jobLabel }, ctx, NA);
    const o = req.options.originalOnly === true ? { o: 1 as const } : {};
    return { kind: 'accepted', remoteRef: encodeRef({ project: p.project, prompt, model: modelLabel, aspect: req.aspect, at: p.preparedAt, before: p.before, ...o }), pollAfterMs: POLL_WAITING_MS };
  }

  async poll(remoteRef: string, ctx: CallContext): Promise<PollOutcome> {
    const ref = decodeRef(remoteRef);
    if (!ref) throw err('REFERENCE_NOT_FOUND', 'Not a Flow job reference.');
    const t = await this.tab(ref.project);
    const s = await this.call<StatusReply>(t.tabId, { op: 'status', prompt: ref.prompt, before: ref.before, preparedAt: ref.at }, ctx);
    switch (s.state) {
      case 'waiting_user': return { kind: 'pending', progress: { label: 'Press Generate in the Flow tab' }, pollAfterMs: POLL_WAITING_MS };
      case 'generating': return { kind: 'pending', progress: { label: 'Generating in Flow…' }, pollAfterMs: POLL_GENERATING_MS };
      // Flow refused our generation (nothing was made, so `not_accepted` is proven):
      //  policy ⇒ the job fails, no retry · out of credits ⇒ the job goes back to the queue and the batch pauses
      //  too many requests ⇒ retried later with backoff · anything else ⇒ the job fails (the user can retry it).
      case 'failed': {
        const kind = s.kind ?? classifyFailure(s.message);
        const code: FlowErrorCode = kind === 'policy' ? 'CONTENT_POLICY' : kind === 'quota' ? 'QUOTA_EXHAUSTED' : kind === 'rate' ? 'RATE_LIMITED' : 'INVALID_REQUEST';
        throw err(code, `Flow: ${s.message}`, 'not_accepted');
      }
      // The prompt is gone and no Generate press was recorded for it (e.g. the page was reloaded): Flow was never asked, so
      // putting the same prompt back is safe. A result that does appear is still matched first on the next poll.
      case 'lost': {
        await this.call<PrepareReply>(t.tabId, { op: 'prepare', prompt: ref.prompt, modelLabel: ref.model, aspect: ref.aspect, jobLabel: 'this prompt' }, ctx);
        return { kind: 'pending', progress: { label: 'Prompt restored. Press Generate in the Flow tab' }, pollAfterMs: POLL_WAITING_MS };
      }
      case 'done': {
        const outputs: AdapterOutput[] = [];
        for (const id of s.mediaIds) outputs.push(await this.output(t, id, ctx, ref.o === 1));
        return { kind: 'completed', result: { outputs, meta: { project: ref.project, mediaIds: s.mediaIds } } };
      }
    }
  }

  private async output(t: FlowTab, mediaId: string, ctx: CallContext, originalOnly: boolean): Promise<AdapterOutput> {
    const mediaRef = encodeMediaRef(t.project, mediaId, originalOnly);
    const got = await this.bytes(t, mediaId, ctx, originalOnly).catch(() => undefined);
    if (!got) return { kind: 'image', mime: 'image/jpeg', mediaRef };          // no bytes ⇒ re-acquired later via fetchAsset
    return { kind: 'image', mime: got.mime, mediaRef, bytes: base64ToBlob(got.base64, got.mime), ...(got.mime === 'image/webp' ? { displayName: PREVIEW_NAME } : {}) };
  }

  /** The original (Flow's Download button), tried ORIGINAL_TRIES times; then the preview unless `originalOnly`. */
  private async bytes(t: FlowTab, mediaId: string, ctx: CallContext, originalOnly: boolean): Promise<BytesReply> {
    let last: unknown;
    for (let i = 0; i < ORIGINAL_TRIES; i++) {
      try {
        return await this.bridge.captureDownload(t.tabId, mediaId, async () => { await this.call(t.tabId, { op: 'download', mediaId }, ctx); }, ctx.signal);
      } catch (e) {
        if (ctx.signal.aborted) throw e;
        last = e;
      }
    }
    if (originalOnly) throw isFlowError(last) ? last : err('TRANSIENT', `The original file could not be read from Flow (${last instanceof Error ? last.message : String(last)}).`);
    return this.call<BytesReply>(t.tabId, { op: 'preview', mediaId }, ctx);
  }

  async fetchAsset(output: { mediaRef: string }, ctx: CallContext): Promise<Blob> {
    const m = decodeMediaRef(output.mediaRef);
    if (!m) throw err('REFERENCE_NOT_FOUND', 'Not a Flow media reference.');
    const t = await this.tab(m.project);
    const got = await this.bytes(t, m.mediaId, ctx, m.originalOnly);
    return base64ToBlob(got.base64, got.mime);
  }

  async cancel(remoteRef: string, ctx: CallContext): Promise<void> {
    const ref = decodeRef(remoteRef);
    if (!ref) throw err('REFERENCE_NOT_FOUND', 'Not a Flow job reference.');
    const t = await this.tab(ref.project);
    await this.call(t.tabId, { op: 'clear', prompt: ref.prompt }, ctx);
  }
}

function isFlowError(e: unknown): e is FlowError {
  return typeof e === 'object' && e !== null && typeof (e as FlowError).code === 'string' && typeof (e as FlowError).message === 'string';
}
