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

/** Prompts are compared after collapsing whitespace (Flow re-renders the text). */
export const normalizePrompt = (s: string): string => s.replace(/\s+/g, ' ').trim();

// ───────────── messages: service worker → content script ─────────────

export type CsRequest =
  | { op: 'ping' }
  | { op: 'prepare'; prompt: string; modelLabel: string; aspect: string; jobLabel: string }
  | { op: 'status'; prompt: string; before: string[]; preparedAt: number }
  | { op: 'clear'; prompt: string }
  | { op: 'download'; mediaId: string }
  /** `mediaId`: verify that the downloaded file is the same picture as that result's preview. */
  | { op: 'fetchBlob'; url: string; mediaId?: string }
  | { op: 'preview'; mediaId: string };

export type PageErrorCode = 'NO_SESSION' | 'BUSY' | 'UI_CHANGED' | 'NOT_FOUND' | 'REFUSED';

export interface PingReply { project?: string; ready: boolean; overlay?: string; busy?: boolean }
export interface PrepareReply { project: string; before: string[]; preparedAt: number }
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
