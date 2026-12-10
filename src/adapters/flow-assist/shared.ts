/**
 * Google Flow ASSISTED adapter: shared constants, the service-worker ⇄ content-script message contract, and the job-reference
 * codec. Pure (no chrome.*, no DOM) so both sides and the tests can import it.
 *
 * How the route works (docs/g1-route-b-spike.md): the extension fills Flow's visible prompt box and settings in the user's
 * own signed-in Flow project tab, the USER presses Generate (Flow ignores script clicks on it and we never work around that),
 * and the extension then detects the new result and saves the original file through Flow's own Download button.
 * The extension never calls Flow's private endpoints and never touches Flow's anti-bot checks.
 */

export const FLOW_ORIGIN = 'https://flow.google.com';
export const FLOW_PROJECT_MATCH = 'https://flow.google.com/project/*';
export const FLOW_MESSAGE = 'fbq-flow';
export const FLOW_ADAPTER_ID = 'flow-assist';

/** Image models offered in Flow's model menu (observed 2026-11-21). `flowLabel` is the visible menu text. */
export const FLOW_MODELS = [
  { id: 'flow-nano-banana-2.1', kind: 'image' as const, label: 'Google Flow: Nano Banana 2.1', flowLabel: 'Nano Banana 2.1' },
  { id: 'flow-nano-banana-pro', kind: 'image' as const, label: 'Google Flow: Nano Banana Pro', flowLabel: 'Nano Banana Pro' },
  { id: 'flow-nano-banana-2-lite', kind: 'image' as const, label: 'Google Flow: Nano Banana 2 Lite', flowLabel: 'Nano Banana 2 Lite' },
];

/** Aspect toggles in Flow's settings panel. */
export const FLOW_ASPECTS = ['16:9', '4:3', '1:1', '3:4', '9:16'] as const;

export const isFlowModel = (model: string): boolean => model.startsWith('flow-');
export const flowLabelOf = (model: string): string | undefined => FLOW_MODELS.find(m => m.id === model)?.flowLabel;

/** How a reference tag reads inside the prompt sent to Flow: its name ("@Herodotus" → "Herodotus", "@[Old man]" → "Old man"). */
export function refDisplay(raw: string): string {
  return raw.replace(/^@(?:start:|end:)?/, '').replace(/^\[([^\]]*)\]$/, '$1').trim();
}

/** Prompts are compared after collapsing whitespace (Flow re-renders the text). */
export const normalizePrompt = (s: string): string => s.replace(/\s+/g, ' ').trim();

// ───────────── messages: service worker → content script ─────────────

export type CsRequest =
  | { op: 'ping' }
  /** `mode: 'enter'`: single-keystroke workflow (the user presses Enter in the focused prompt box). Absent = press Generate. */
  | { op: 'prepare'; prompt: string; modelLabel: string; aspect: string; jobLabel: string; mode?: SubmitMode; refs?: IngredientRef[] }
  /** Put the caret in the prompt box that holds our prepared, unsubmitted prompt (after the tab was brought to the front). */
  | { op: 'focus' }
  /** `claimant`: the job's identity, so one result is never given to two jobs (identical prompts). */
  | { op: 'status'; prompt: string; before: string[]; preparedAt: number; claimant?: string }
  | { op: 'clear'; prompt: string }
  | { op: 'download'; mediaId: string }
  /** `mediaId`: verify that the downloaded file is the same picture as that result's preview. */
  | { op: 'fetchBlob'; url: string; mediaId?: string }
  | { op: 'preview'; mediaId: string }
  /** Flow Agent batch mode: add this job's prompt to the open batch (nothing is sent; the user sends each batch). */
  | { op: 'agentEnqueue'; job: string; prompt: string; model: string; aspect: string; size: number; refs?: IngredientRef[] }
  /** Flow Agent batch mode: this job's state (may also seal the open batch and write its instruction). */
  | { op: 'agentStatus'; job: string }
  /** Flow Agent batch mode: take this job out of a batch that was not sent yet. */
  | { op: 'agentCancel'; job: string }
  /** Which of these names have an image of that title in the open Flow project (searched in Flow's "Add ingredients" picker)? */
  | { op: 'findAssets'; names: string[] }
  /**
   * Upload an image into the open Flow project through Flow's own "Upload media" button, as the file `<name>.<ext>` (Flow titles
   * an upload by its file name, so @name finds it). `replace`: upload even if an image of that name exists (the newest wins).
   */
  | { op: 'uploadAsset'; name: string; mime: string; base64: string; replace?: boolean };

/** Image types Flow's upload accepts (its file input: .png,.jpg,.jpeg,.webp,.gif,.heif,.heic), with the extension used. */
export const UPLOAD_TYPES: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/heic': 'heic', 'image/heif': 'heif' };
/** Largest image the extension sends to Flow (base64 over extension messaging). */
export const UPLOAD_MAX_BYTES = 20 * 1024 * 1024;
/** Characters a reference name cannot have (it becomes a file name). */
export const BAD_NAME_CHARS = /[\\/:*?"<>|#@[\]]/;

/**
 * The reference name an uploaded picture gets when the user types none: its file name without the extension, with the
 * characters a name cannot hold turned into spaces ("Ramesses III.png" → "Ramesses III"). '' if nothing is left.
 */
export function nameFromFile(fileName: string): string {
  return fileName.replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/[\\/:*?"<>|#@[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
}

/** How a name is written in a prompt: "@Herodotus", or "@[Ramesses III]" when it holds anything but letters, digits, _ and -. */
export const refTag = (name: string): string => (/^[\p{L}\p{N}_-]+$/u.test(name) ? `@${name}` : `@[${name}]`);
export type UploadReply =
  | { status: 'uploaded'; title: string; project: string }
  /** an image of that name is already in the project (nothing was uploaded) */
  | { status: 'exists'; title: string; project: string };

// ───────────── reference images ("ingredients" in Flow) ─────────────

/**
 * A reference image attached to Flow's prompt box before the prompt is written:
 *  - `name`: an image in the open Flow project whose title is this name (the user uploads it to the project and renames it),
 *  - `mediaId`: the result of an earlier prompt of the batch (same project).
 * Attached through Flow's own "Add ingredients" picker; the chip's image is checked against the picked item.
 */
export type IngredientRef = { name: string } | { mediaId: string; label?: string };
export const ingredientLabel = (r: IngredientRef): string => ('name' in r ? `"${r.name}"` : `the earlier result ${r.mediaId.slice(0, 8)}`);
/** Same references, order-independent: the prompts of one Flow Agent batch share the images attached to its message. */
export const ingredientKey = (refs: readonly IngredientRef[] | undefined): string =>
  [...new Set((refs ?? []).map(r => ('name' in r ? `n:${normalizePrompt(r.name).toLowerCase()}` : `m:${r.mediaId}`)))].sort().join('|');
/** Most images attached to one prompt. Flow does not document its own cap, so this stays small. */
export const FLOW_MAX_REFS = 5;
export interface FindAssetsReply { found: string[]; missing: string[] }

/** How the user starts each generation: 'enter' = Enter in the auto-focused prompt box; 'click' = Flow's Generate button. */
export type SubmitMode = 'enter' | 'click';
/** adapterOptions.submitMode: the two single-prompt modes, or 'agent' = one Flow Agent instruction per batch of prompts. */
export type FlowSubmitMode = SubmitMode | 'agent';

// ───────────── Flow Agent batch mode ─────────────

export const AGENT_BATCH_DEFAULT = 20;
export const AGENT_BATCH_MAX = 50;
/** A prompt is put into at most this many Flow Agent batches before its job fails. */
export const AGENT_MAX_TRIES = 2;
export const agentBatchSizeOf = (options: Record<string, unknown>): number => {
  const n = Math.floor(Number(options.agentBatchSize));
  return Number.isFinite(n) && n >= 1 ? Math.min(AGENT_BATCH_MAX, n) : AGENT_BATCH_DEFAULT;
};

/** Groups of 1-based positions whose prompts are identical (only groups of 2+). */
export function repeatedGroups(prompts: readonly string[]): number[][] {
  const by = new Map<string, number[]>();
  prompts.forEach((p, i) => { const k = normalizePrompt(p); by.set(k, [...(by.get(k) ?? []), i + 1]); });
  return [...by.values()].filter(g => g.length > 1);
}

const listWords = (ns: number[]): string => (ns.length === 2 ? `${ns[0]} and ${ns[1]}` : `${ns.slice(0, -1).join(', ')} and ${ns[ns.length - 1]}`);

/**
 * The one Flow Agent message for a batch (the wording validated live on 2026-11-30 with 5 and 20 prompts): every prompt word for
 * word, numbered; exactly one image per prompt; the model and aspect ratio; repeated prompts called out so each gets its own image.
 */
export function agentInstruction(prompts: readonly string[], model: string, aspect: string, refNames: readonly string[] = []): string {
  const n = prompts.length;
  const reps = repeatedGroups(prompts);
  const repeat = reps.length
    ? ` ${reps.map(g => `Prompts ${listWords(g)} are intentionally identical`).join('; ')}: generate one separate image for each of them.`
    : '';
  const head = `Generate exactly ${n} separate image${n === 1 ? '' : 's'}, one image for each numbered prompt below. `
    + 'Use each prompt text exactly as written, word for word, without rewriting, shortening or expanding it. '
    + `Use ${model}, aspect ratio ${aspect}, and exactly 1 output per prompt (${n} image${n === 1 ? '' : 's'} in total).${repeat} `
    + 'Do not combine prompts and do not generate anything else.'
    + (refNames.length
      ? ` The attached image${refNames.length === 1 ? ' is a reference' : 's are references'} (${refNames.join(', ')}): use ${refNames.length === 1 ? 'it' : 'them'} for every image, keeping the same characters, faces, clothing and style.`
      : '');
  return [head, ...prompts.map((p, i) => `${i + 1}. ${normalizePrompt(p)}`)].join('\n');
}

/** Text compared without any whitespace (Flow's editor turns lines into paragraphs; textContent drops the line breaks). */
export const squash = (s: string): string => s.replace(/\s+/g, '');

/** One Flow Agent batch as the job's poll sees it. */
export interface AgentBatchInfo { seq: number; count: number; size: number; received: number; unmatched: number; sent: boolean }
export interface AgentEnqueueReply { project: string; at: number; batch: number; position: number }
export type AgentStatusReply =
  /** in the open batch, which is not sealed yet */
  | { state: 'queued'; batch: AgentBatchInfo; note?: string; front?: true }
  /** the instruction is in Flow's Agent box; `sealedNow`: written by this call (bring the tab forward once) */
  | { state: 'waiting_user'; batch: AgentBatchInfo; sealedNow?: boolean; note?: string; front?: true }
  | { state: 'generating'; batch: AgentBatchInfo; since: number }
  | { state: 'done'; mediaIds: string[]; batch: AgentBatchInfo }
  | { state: 'failed'; message: string; kind?: FailureKind; batch: AgentBatchInfo }
  /** no result for this prompt by the deadline: `tries` batches so far (the adapter re-queues it or gives up) */
  | { state: 'missing'; tries: number; agentText?: string; agentError?: boolean; batch: AgentBatchInfo }
  /** the page has no record of this job (memory lost): it must be enqueued again */
  | { state: 'lost' };

export type PageErrorCode = 'NO_SESSION' | 'BUSY' | 'UI_CHANGED' | 'NOT_FOUND' | 'REFUSED';

/** `missing`: essential Flow controls not found on a project page (ui.ts missingEssentials), e.g. after a Flow layout change. */
export interface PingReply { project?: string; ready: boolean; overlay?: string; busy?: boolean; missing?: string[] }
export interface PrepareReply { project: string; before: string[]; preparedAt: number }
export interface FocusReply { focused: boolean }
export type StatusReply =
  | { state: 'waiting_user' }
  | { state: 'generating'; since?: number }
  | { state: 'done'; mediaIds: string[] }
  | { state: 'failed'; message: string; kind?: FailureKind }
  | { state: 'lost' };
export interface BytesReply { base64: string; mime: string }

/** Why Flow refused a generation, from the text it shows (the row's error tile or a toast). */
export type FailureKind = 'policy' | 'quota' | 'rate' | 'other';

export function classifyFailure(message: string): FailureKind {
  const m = message.toLowerCase();
  if (/polic|safety|violat|not allowed|inappropriate|sensitive|prohibited|guideline|can.?t (create|generate) (images? of|that)/.test(m)) return 'policy';
  if (/credit|quota|out of generations|limit (reached|exceeded)|reached (your|the) (daily |monthly )?limit|upgrade (your )?plan|no (more )?generations left/.test(m)) return 'quota';
  if (/too many|rate.?limit|slow down|try again (later|in)|temporarily|high demand/.test(m)) return 'rate';
  return 'other';
}

export type CsReply<T = unknown> = { ok: true; data: T } | { ok: false; code: PageErrorCode; message: string };

export interface FlowEnvelope { type: typeof FLOW_MESSAGE; req: CsRequest }

// ───────────── job reference (stateless: everything poll needs is in it) ─────────────

/** `model` is Flow's visible model label; `aspect` its aspect toggle (both needed to prepare the prompt again). */
export interface FlowRef {
  v: 1; project: string; prompt: string; model: string; aspect: string; at: number; before: string[];
  /** 1 = save the original file only, never the preview. */
  o?: 1;
  /** 1 = single-keystroke mode: bring the Flow tab forward and focus the prompt box; the user presses Enter. */
  e?: 1;
  /** The job's identity (its idempotency key): one-to-one result claims, and its place in a Flow Agent batch. */
  j?: string;
  /** 1 = Flow Agent batch mode; `z` = batch size. */
  a?: 1;
  z?: number;
  /** Reference images attached before the prompt (needed to prepare or enqueue it again). */
  r?: IngredientRef[];
}

/** Media ids are UUIDs; the first 8 characters are enough to tell results apart and keep the reference small. */
export const mediaKey = (id: string): string => id.slice(0, 8);

function b64urlEncode(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(s: string): string {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0)));
}

export const REF_PREFIX = 'fa1:';
export const MEDIA_PREFIX = 'fa1m:';
/** A library "asset" standing for the image of this name in the open Flow project (found on the page when it is attached). */
export const NAME_PREFIX = 'fa1n:';
export const encodeNameRef = (name: string): string => `${NAME_PREFIX}${encodeURIComponent(normalizePrompt(name))}`;
export function decodeNameRef(ref: string): string | undefined {
  if (!ref.startsWith(NAME_PREFIX)) return undefined;
  try { return decodeURIComponent(ref.slice(NAME_PREFIX.length)) || undefined; } catch { return undefined; }
}

export function encodeRef(r: Omit<FlowRef, 'v'>): string {
  return REF_PREFIX + b64urlEncode(JSON.stringify({ v: 1, ...r, before: r.before.map(mediaKey) }));
}

export function decodeRef(ref: string): FlowRef | undefined {
  if (!ref.startsWith(REF_PREFIX)) return undefined;
  try {
    const r = JSON.parse(b64urlDecode(ref.slice(REF_PREFIX.length))) as FlowRef;
    if (r.v !== 1 || typeof r.project !== 'string' || typeof r.prompt !== 'string' || typeof r.model !== 'string' || typeof r.aspect !== 'string' || !Array.isArray(r.before)) return undefined;
    return r;
  } catch { return undefined; }
}

/** `originalOnly` (suffix `:o`): re-acquiring this output must never fall back to the preview. */
export const encodeMediaRef = (project: string, mediaId: string, originalOnly = false): string =>
  `${MEDIA_PREFIX}${project}:${mediaId}${originalOnly ? ':o' : ''}`;
export function decodeMediaRef(ref: string): { project: string; mediaId: string; originalOnly: boolean } | undefined {
  if (!ref.startsWith(MEDIA_PREFIX)) return undefined;
  const [project, mediaId, flag] = ref.slice(MEDIA_PREFIX.length).split(':');
  return project && mediaId ? { project, mediaId, originalOnly: flag === 'o' } : undefined;
}

/** Perceptual hashes (64-bit dHash, 16 hex chars): number of differing bits. */
export function hashDistance(a: string, b: string): number {
  if (a.length !== b.length) return 64;
  let n = 0;
  for (let i = 0; i < a.length; i++) {
    let x = parseInt(a[i] as string, 16) ^ parseInt(b[i] as string, 16);
    while (x) { n += x & 1; x >>= 1; }
  }
  return n;
}

/** The original JPEG and Flow's WebP preview of the same picture differ by a few bits; unrelated images by ~32. */
export const SAME_IMAGE_MAX_DISTANCE = 12;

export function projectOfUrl(url: string | undefined): string | undefined {
  const m = /^https:\/\/flow\.google\.com\/project\/([0-9a-f-]{8,})/i.exec(url ?? '');
  return m?.[1];
}

// ───────────── bytes over extension messaging (JSON only) ─────────────

export function bytesToBase64(buf: ArrayBuffer): string {
  const u = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < u.length; i += 0x8000) bin += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function base64ToBlob(b64: string, mime: string): Blob {
  const bin = atob(b64);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return new Blob([u], { type: mime });
}

/** Sniff the real format; Flow's original download is JPEG, the in-page preview is WebP. */
export function sniffMime(b64: string, fallback: string): string {
  const head = atob(b64.slice(0, 24));
  const c = (i: number) => head.charCodeAt(i);
  if (c(0) === 0xff && c(1) === 0xd8) return 'image/jpeg';
  if (c(0) === 0x89 && head.slice(1, 4) === 'PNG') return 'image/png';
  if (head.slice(0, 4) === 'RIFF' && head.slice(8, 12) === 'WEBP') return 'image/webp';
  return fallback;
}
