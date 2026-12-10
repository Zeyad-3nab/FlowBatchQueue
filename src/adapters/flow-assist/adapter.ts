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
import type { AssetRef, FlowError, FlowErrorCode, PromptSegment, SubmitAcceptance } from '../../core/types';
import type {
  AdapterCapabilities, AdapterOutput, CallContext, FlowAdapter, GenerationRequest, PollOutcome, SessionInfo, SubmitOutcome,
} from '../flow/FlowAdapter';
import {
  FLOW_ADAPTER_ID, FLOW_ASPECTS, FLOW_MAX_REFS, FLOW_MODELS, base64ToBlob, classifyFailure, decodeMediaRef, decodeNameRef, decodeRef, encodeMediaRef, refDisplay,
  encodeRef, flowLabelOf, normalizePrompt, AGENT_BATCH_DEFAULT, AGENT_MAX_TRIES, agentBatchSizeOf,
  BAD_NAME_CHARS, UPLOAD_MAX_BYTES, UPLOAD_TYPES, bytesToBase64, type FindAssetsReply, type IngredientRef, type UploadReply,
  type AgentBatchInfo, type AgentEnqueueReply, type AgentStatusReply, type FlowRef, type FlowSubmitMode,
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
  /** Make the tab the active tab of a focused window (single-keystroke mode). Optional: without it the tab stays where it is. */
  focusTab?(tabId: number): Promise<void>;
}

/** adapterOptions.submitMode: 'enter' = single-keystroke workflow; 'agent' = Flow Agent batches; anything else = press Generate. */
export const submitModeOf = (options: Record<string, unknown>): FlowSubmitMode =>
  (options.submitMode === 'enter' || options.submitMode === 'agent' ? options.submitMode : 'click');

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
    // Reference images come from @name tags only (an image of that name in the Flow project, or an earlier prompt's result).
    maxReferencesPerJob: FLOW_MAX_REFS, referenceLimits: { image: { perSlot: 0, total: FLOW_MAX_REFS }, video: { refs: 0 } }, referenceRoles: ['reference'],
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
    if (!p.ready && p.project && p.missing?.length) {
      throw err('NO_SESSION', `The Flow project is open, but ${p.missing.join(' and ')} could not be found. Reload the Flow tab; if this stays, Flow's page may have changed.`);
    }
    if (!p.ready) throw err('NO_SESSION', 'The Flow tab is not showing a project. Open a project in Flow.');
    if (p.overlay) throw err('NO_SESSION', `Close the dialog in Flow ("${p.overlay}").`);
    if (p.busy) throw err('NO_SESSION', 'The Flow prompt box contains other text. Clear it to continue.');
    return { sessionId: `flow:${t.project}`, projectLabel: t.project, accountLabel: 'Google Flow (assisted)' };
  }

  /** The library is the Flow project itself: @name references are found by title on the page (see checkNamedAssets). */
  async listAssets(): Promise<AssetRef[]> { return []; }
  async uploadAsset(): Promise<AssetRef> { throw err('INVALID_REQUEST', 'Upload the image in Flow (into the project) and rename it; then use @its-name in the prompt.'); }

  /**
   * Which of these names have no image of that title in the open Flow project. undefined = not checked (no Flow tab, or the
   * page did not answer): a missing image is then reported when the job is prepared.
   */
  async checkNamedAssets(names: string[], ctx: CallContext): Promise<{ missing: string[] } | undefined> {
    if (!names.length) return { missing: [] };
    const t = await this.bridge.findTab(undefined);
    if (!t) return undefined;
    try {
      const r = await this.call<FindAssetsReply>(t.tabId, { op: 'findAssets', names }, ctx);
      return { missing: r.missing };
    } catch { return undefined; }
  }

  /** Upload a reference image into the open Flow project, titled `<name>.<ext>` so `@name` finds it (page: ingredients.ts). */
  async uploadNamedAsset(file: { name: string; mime: string; data: Blob; replace?: boolean }, ctx: CallContext): Promise<UploadReply> {
    const name = normalizePrompt(file.name);
    if (!name || BAD_NAME_CHARS.test(name)) throw err('INVALID_REQUEST', `"${file.name}" cannot be used as a reference name (no \\ / : * ? " < > | # @ [ ]).`);
    if (!UPLOAD_TYPES[file.mime]) throw err('INVALID_REQUEST', 'Flow takes PNG, JPEG, WebP, GIF or HEIC images.');
    if (file.data.size > UPLOAD_MAX_BYTES) throw err('INVALID_REQUEST', `The image is larger than ${UPLOAD_MAX_BYTES / 1024 / 1024} MB.`);
    const t = await this.tab(undefined);
    const base64 = bytesToBase64(await file.data.arrayBuffer());
    return this.call<UploadReply>(t.tabId, { op: 'uploadAsset', name, mime: file.mime, base64, ...(file.replace ? { replace: true } : {}) }, ctx);
  }

  async submit(req: GenerationRequest, ctx: CallContext): Promise<SubmitOutcome> {
    const NA: SubmitAcceptance = 'not_accepted';
    if (ctx.signal.aborted) throw err('CANCELLED', 'aborted before preparing', NA);
    if (req.kind !== 'image') throw err('INVALID_REQUEST', 'Google Flow assisted mode makes images only.', NA);
    const modelLabel = flowLabelOf(req.model);
    if (!modelLabel) throw err('INVALID_REQUEST', `Unknown Flow model "${req.model}".`, NA);
    if (!(FLOW_ASPECTS as readonly string[]).includes(req.aspect)) throw err('INVALID_REQUEST', `Flow has no ${req.aspect} aspect ratio.`, NA);
    const refs = ingredientRefs(req);
    const own = promptText(req.prompt);
    if (!own) throw err('INVALID_REQUEST', 'Empty prompt.', NA);
    const prompt = withStyle(own, req.options);

    const t = await this.tab(undefined, NA);
    for (const x of req.references) {
      const m = decodeMediaRef(x.mediaRef);
      if (m && m.project !== t.project) throw err('INVALID_REQUEST', 'A reference image is a result from another Flow project. Run the whole batch in one Flow project.', NA);
    }
    const o = req.options.originalOnly === true ? { o: 1 as const } : {};
    const r = refs.length ? { r: refs } : {};
    const j = ctx.idempotencyKey ? { j: ctx.idempotencyKey } : {};
    if (submitModeOf(req.options) === 'agent') {
      // Flow Agent batch mode: only collected now; the page writes the batch instruction later and the USER sends it.
      const job = ctx.idempotencyKey || `job-${ctx.now()}-${Math.random().toString(36).slice(2)}`;
      const size = agentBatchSizeOf(req.options);
      const q = await this.call<AgentEnqueueReply>(t.tabId, { op: 'agentEnqueue', job, prompt, model: modelLabel, aspect: req.aspect, size, ...(refs.length ? { refs } : {}) }, ctx, NA);
      return {
        kind: 'accepted',
        remoteRef: encodeRef({ project: q.project, prompt, model: modelLabel, aspect: req.aspect, at: q.at, before: [], ...o, j: job, a: 1, z: size, ...r }),
        pollAfterMs: POLL_WAITING_MS,
      };
    }
    const jobLabel = typeof req.options.jobLabel === 'string' ? req.options.jobLabel : 'the next prompt';
    const enter = submitModeOf(req.options) === 'enter';
    const p = await this.call<PrepareReply>(t.tabId, { op: 'prepare', prompt, modelLabel, aspect: req.aspect, jobLabel, ...(enter ? { mode: 'enter' as const } : {}), ...(refs.length ? { refs } : {}) }, ctx, NA);
    if (enter) await this.present(t.tabId, ctx);
    const e = enter ? { e: 1 as const } : {};
    return { kind: 'accepted', remoteRef: encodeRef({ project: p.project, prompt, model: modelLabel, aspect: req.aspect, at: p.preparedAt, before: p.before, ...o, ...e, ...j, ...r }), pollAfterMs: POLL_WAITING_MS };
  }

  /**
   * Single-keystroke mode: bring the Flow tab to the front, then put the caret in the prompt box. Best effort: the prompt is
   * already prepared, so a failure here only means the user clicks the box (the on-page hint says so).
   */
  private async present(tabId: number, ctx: CallContext): Promise<void> {
    try {
      await this.bridge.focusTab?.(tabId);
      await this.call(tabId, { op: 'focus' }, ctx);
    } catch { /* the hint in the Flow tab still shows what to do */ }
  }

  async poll(remoteRef: string, ctx: CallContext): Promise<PollOutcome> {
    const ref = decodeRef(remoteRef);
    if (!ref) throw err('REFERENCE_NOT_FOUND', 'Not a Flow job reference.');
    const t = await this.tab(ref.project);
    if (ref.a === 1 && ref.j) return this.pollAgent(ref, t, ctx);
    const s = await this.call<StatusReply>(t.tabId, { op: 'status', prompt: ref.prompt, before: ref.before, preparedAt: ref.at, ...(ref.j ? { claimant: `${ref.j}|${ref.at}` } : {}) }, ctx);
    switch (s.state) {
      case 'waiting_user': return { kind: 'pending', progress: { label: ref.e ? 'Press Enter in the Flow tab' : 'Press Generate in the Flow tab' }, pollAfterMs: POLL_WAITING_MS };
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
        await this.call<PrepareReply>(t.tabId, { op: 'prepare', prompt: ref.prompt, modelLabel: ref.model, aspect: ref.aspect, jobLabel: 'this prompt', ...(ref.e ? { mode: 'enter' as const } : {}), ...(ref.r?.length ? { refs: ref.r } : {}) }, ctx);
        if (ref.e) await this.present(t.tabId, ctx);
        return { kind: 'pending', progress: { label: `Prompt restored. Press ${ref.e ? 'Enter' : 'Generate'} in the Flow tab` }, pollAfterMs: POLL_WAITING_MS };
      }
      case 'done': {
        const outputs: AdapterOutput[] = [];
        for (const id of s.mediaIds) outputs.push(await this.output(t, id, ctx, ref.o === 1));
        return { kind: 'completed', result: { outputs, meta: { project: ref.project, mediaIds: s.mediaIds } } };
      }
    }
  }

  /**
   * Flow Agent batch mode. Every job is still checked on its own: only a result row with exactly this job's prompt, claimed by
   * this job, completes it. The Agent saying "all images were generated" never does.
   */
  private async pollAgent(ref: FlowRef, t: FlowTab, ctx: CallContext): Promise<PollOutcome> {
    const job = ref.j as string;
    const s = await this.call<AgentStatusReply>(t.tabId, { op: 'agentStatus', job }, ctx);
    const name = (b: AgentBatchInfo): string => `Flow Agent batch ${b.seq}`;
    const unmatched = (b: AgentBatchInfo): string =>
      (b.unmatched ? ` · ${b.unmatched} result${b.unmatched === 1 ? '' : 's'} match no prompt (rewritten by the Agent?) and are not saved` : '');
    const pending = (label: string): PollOutcome => ({ kind: 'pending', progress: { label }, pollAfterMs: POLL_WAITING_MS });
    const enqueueAgain = () => this.call<AgentEnqueueReply>(t.tabId, { op: 'agentEnqueue', job, prompt: ref.prompt, model: ref.model, aspect: ref.aspect, size: ref.z ?? AGENT_BATCH_DEFAULT, ...(ref.r?.length ? { refs: ref.r } : {}) }, ctx);
    switch (s.state) {
      case 'queued':
        // The page needs its tab in front to attach reference images (asked once per batch).
        if (s.front) await this.bridge.focusTab?.(t.tabId).catch(() => undefined);
        return pending(`${name(s.batch)}: ${s.batch.count} of up to ${s.batch.size} prompts collected${s.note ? `. ${s.note}` : ''}`);
      case 'waiting_user':
        if (s.sealedNow) await this.present(t.tabId, ctx);
        else if (s.front) await this.bridge.focusTab?.(t.tabId).catch(() => undefined);
        return pending(`${name(s.batch)} (${s.batch.count} prompt${s.batch.count === 1 ? '' : 's'}) is ready: press Enter in the Flow tab to send it${s.note ? `. ${s.note}` : ''}`);
      case 'generating':
        return { kind: 'pending', progress: { label: `${name(s.batch)}: ${s.batch.received}/${s.batch.count} images received${unmatched(s.batch)}` }, pollAfterMs: POLL_GENERATING_MS };
      case 'failed': {
        const kind = s.kind ?? classifyFailure(s.message);
        const code: FlowErrorCode = kind === 'policy' ? 'CONTENT_POLICY' : kind === 'quota' ? 'QUOTA_EXHAUSTED' : kind === 'rate' ? 'RATE_LIMITED' : 'INVALID_REQUEST';
        throw err(code, `Flow: ${s.message}`, 'not_accepted');
      }
      case 'missing': {
        if (s.tries < AGENT_MAX_TRIES) {
          await enqueueAgain();
          return pending(s.agentError
            ? `Flow Agent replied with an error in ${name(s.batch)}${s.agentText ? ` ("${lastSentence(s.agentText)}")` : ''}; no image was made for this prompt, so it goes into the next batch. Press Enter again when it is ready`
            : `No image for this prompt in ${name(s.batch)}; it goes into the next batch`);
        }
        const why = s.agentText && classifyFailure(s.agentText) === 'policy' ? 'CONTENT_POLICY' : 'INVALID_REQUEST';
        throw err(why, `Flow Agent made no image for this prompt in ${s.tries} batches${s.agentText ? `. The Agent said: "${lastSentence(s.agentText)}"` : ''}`, 'not_accepted');
      }
      // The page has no record of this job (its memory was lost): put it into the next batch. A result already made for it
      // would be unclaimed, so it is matched again first; claims keep one image from being saved twice.
      case 'lost':
        await enqueueAgain();
        return pending('Prompt restored to the next Flow Agent batch');
      case 'done': {
        const outputs: AdapterOutput[] = [];
        for (const id of s.mediaIds) outputs.push(await this.output(t, id, ctx, ref.o === 1));
        return { kind: 'completed', result: { outputs, meta: { project: ref.project, mediaIds: s.mediaIds, agentBatch: s.batch.seq } } };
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
    if (ref.a === 1 && ref.j) { await this.call(t.tabId, { op: 'agentCancel', job: ref.j }, ctx); return; }
    await this.call(t.tabId, { op: 'clear', prompt: ref.prompt }, ctx);
  }
}

/**
 * The prompt as Flow gets it: the text, with each @tag written as its name. The parser does not keep the whitespace around a
 * tag consistently ("a boat; @Herodotus" → "a boat;" + tag), so a space is put back next to a name unless the neighbour is an
 * opening bracket/quote before it or a closing one / punctuation after it ("(@Herodotus)" → "(Herodotus)").
 */
export function promptText(segments: readonly PromptSegment[]): string {
  let out = '';
  let prevRef = false;
  for (const s of segments) {
    const isRef = s.t === 'ref';
    // The parser puts a space after a tag even before closing punctuation ('"@Herodotus"' → … + ' "'): take it back.
    const piece = s.t === 'text' ? (prevRef ? s.text.replace(/^\s+(?=[)\]}"'»”’.,;:!?])/u, '') : s.text) : refDisplay(s.raw);
    if (out && piece && (isRef || prevRef) && !/[\s([{"'«“‘]$/u.test(out) && !/^[\s)\]}"'»”’.,;:!?]/u.test(piece)) out += ' ';
    out += piece;
    prevRef = isRef;
  }
  return normalizePrompt(out);
}

/**
 * The job's references as Flow ingredients: the library "asset" made for an @name (an image of that name in the Flow project),
 * or the result of an earlier prompt. Anything else (video frames, another generator's media) cannot be attached in Flow.
 */
export function ingredientRefs(req: GenerationRequest): IngredientRef[] {
  const NA: SubmitAcceptance = 'not_accepted';
  if (req.references.length > FLOW_MAX_REFS) throw err('INVALID_REQUEST', `A Flow prompt can have at most ${FLOW_MAX_REFS} reference images.`, NA);
  const names = req.prompt.filter((s): s is Extract<PromptSegment, { t: 'ref' }> => s.t === 'ref').map(s => refDisplay(s.raw));
  return req.references.map((r, i): IngredientRef => {
    if (r.role !== 'reference') throw err('INVALID_REQUEST', 'Google Flow assisted mode makes images: only @name reference images can be used.', NA);
    const name = decodeNameRef(r.mediaRef);
    if (name) return { name };
    const m = decodeMediaRef(r.mediaRef);
    if (m) return { mediaId: m.mediaId, ...(names.length === req.references.length && names[i] ? { label: names[i] } : {}) };
    throw err('INVALID_REQUEST', 'This reference image cannot be used with Google Flow (it was not made in Flow).', NA);
  });
}

/** The part of the Agent's reply worth showing: its error sentence, else its last words. */
export function lastSentence(text: string): string {
  const m = /(something went wrong|an error occurred|couldn.?t (?:complete|process|finish))[^.!?]*[.!?]?(\s*please try again[^.!?]*[.!?]?)?/i.exec(text);
  return (m ? m[0] : text.slice(-100)).trim();
}

function isFlowError(e: unknown): e is FlowError {
  return typeof e === 'object' && e !== null && typeof (e as FlowError).code === 'string' && typeof (e as FlowError).message === 'string';
}
