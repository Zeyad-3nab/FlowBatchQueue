/**
 * Flow page logic (runs in the content script in the user's Flow project tab). Everything here is ordinary DOM work on
 * Flow's visible interface, located by the selectors recorded in docs/g1-route-b-spike.md:
 *  - fill the prompt box and pick settings (Flow accepts script input for these),
 *  - NEVER press Generate: the user does that (Flow ignores untrusted clicks on it and we do not work around it),
 *  - watch the media list for the new result, and press the result's own Download button.
 * Bytes are read only from `blob:` URLs created by the Flow page for its own downloads, or from the preview image the page
 * already shows. No private endpoint, no anti-bot token handling, no page-script patching.
 */
import {
  FLOW_ORIGIN, SAME_IMAGE_MAX_DISTANCE, classifyFailure, hashDistance, mediaKey, normalizePrompt, projectOfUrl, bytesToBase64, sniffMime,
  type BytesReply, type CsReply, type CsRequest, type PageErrorCode, type PingReply, type PrepareReply, type StatusReply,
} from './shared';

/** `toasts`: messages already on screen when the prompt was prepared (only NEW ones can be about our generation). */
export interface Prepared { prompt: string; at: number; clickedAt?: number; toasts?: string[] }

export interface PageEnv {
  doc: Document;
  href(): string;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Real page: focus + document.execCommand('insertText'). */
  insertText(el: HTMLElement, text: string): void;
  /** Real page: select all + document.execCommand('delete'). */
  clearText(el: HTMLElement): void;
  /** Per-tab memory that survives a page reload (sessionStorage in the real page). */
  memory: { get(): Prepared | undefined; set(p: Prepared | undefined): void };
  fetchBytes(url: string): Promise<{ buf: ArrayBuffer; type: string }>;
  /** 64-bit perceptual hash (16 hex chars) of an encoded image, or undefined if it cannot be decoded. Optional. */
  imageHash?(buf: ArrayBuffer, type: string): Promise<string | undefined>;
}

export const SEL = {
  editor: '[role="textbox"][contenteditable="true"]',
  generate: 'button[aria-label="Start generation"]',
  settings: 'button[aria-label="Settings trigger"]',
  model: 'button[aria-label="Select model family"]',
  agent: 'button[aria-label="Flow Agent"]',
  row: '.batch-container',
  media: '[data-media-id]',
  download: 'button[aria-label="Download"]',
  dialogs: '[role="dialog"], [role="alertdialog"], mat-dialog-container',
  toasts: 'mat-snack-bar-container, [role="alert"]',
} as const;

export class PageError extends Error {
  constructor(readonly code: PageErrorCode, message: string) { super(message); }
}

const FAILURE_TEXT = /\b(failed|error|couldn.?t|could not|unable|violat|policy|not allowed|try again)\b/i;
const MEDIA_ID = /^[0-9a-z-]{8,64}$/i;

const text = (el: Element | null | undefined): string => normalizePrompt(el?.textContent ?? '');

/** Icon ligatures (`<mat-icon>image</mat-icon>`) are text too: Flow's toggles read "imageImage" via textContent. */
const ICON_SEL = 'mat-icon, .material-icons, .material-symbols-outlined, .material-symbols-rounded, [class*="google-symbols"]';

/** The visible label of a control: its text without icon ligatures (e.g. "Image", "1:1", "x1"). */
export function labelOf(el: Element): string {
  const parts: string[] = [];
  const walk = (n: Node): void => {
    for (const c of n.childNodes) {
      if (c.nodeType === 3) parts.push(c.textContent ?? '');
      else if (c.nodeType === 1 && !(c as Element).matches(ICON_SEL)) walk(c);
    }
  };
  walk(el);
  return normalizePrompt(parts.join(' '));
}

function visible(el: Element): boolean {
  if (el.closest('[hidden], [aria-hidden="true"]')) return false;
  const cv = (el as HTMLElement & { checkVisibility?: () => boolean }).checkVisibility;
  return typeof cv === 'function' ? cv.call(el) : true;
}

export function findEditor(doc: Document): HTMLElement | undefined {
  const all = [...doc.querySelectorAll<HTMLElement>(SEL.editor)];
  return all.find(e => /create/i.test(e.getAttribute('aria-label') ?? '')) ?? all.find(e => e.classList.contains('ProseMirror')) ?? all[0];
}

/** A dialog that is not our own settings panel (e.g. Flow's "what's new" modal, a sign-in or consent prompt). */
export function blockingOverlay(doc: Document): string | undefined {
  for (const d of doc.querySelectorAll(SEL.dialogs)) {
    if (!visible(d) || d.querySelector(SEL.model)) continue;
    return text(d).slice(0, 80) || 'a dialog';
  }
  return undefined;
}

const radios = (doc: Document): HTMLButtonElement[] => [...doc.querySelectorAll<HTMLButtonElement>('button[role="radio"]')].filter(visible);
const radio = (doc: Document, label: string): HTMLButtonElement | undefined => radios(doc).find(b => labelOf(b) === label);
const panelOpen = (doc: Document): boolean => radio(doc, 'x1') !== undefined;
const checked = (b: Element | undefined): boolean => b?.getAttribute('aria-checked') === 'true';

async function waitFor(env: PageEnv, cond: () => boolean, ms: number): Promise<boolean> {
  for (let t = 0; t <= ms; t += 50) { if (cond()) return true; await env.sleep(50); }
  return cond();
}

function editorText(env: PageEnv): string { return text(findEditor(env.doc)); }

function scrollResultsToTop(doc: Document): void {
  let el: Element | null = doc.querySelector(SEL.row);
  while (el && el !== doc.body) {
    const h = el as HTMLElement;
    if (h.scrollHeight > h.clientHeight + 4 && h.scrollTop > 0) { h.scrollTop = 0; return; }
    el = el.parentElement;
  }
}

// ───────────── ping ─────────────

export function ping(env: PageEnv): PingReply {
  const project = projectOfUrl(env.href());
  const editor = findEditor(env.doc);
  const overlay = blockingOverlay(env.doc);
  const cur = text(editor);
  const mine = env.memory.get();
  const busy = cur !== '' && !(mine && normalizePrompt(mine.prompt) === cur && !mine.clickedAt);
  return { ...(project ? { project } : {}), ready: !!project && !!editor, ...(overlay ? { overlay } : {}), busy };
}

// ───────────── prepare: settings + prompt, then wait for the user ─────────────

async function applySettings(env: PageEnv, modelLabel: string, aspect: string): Promise<void> {
  const doc = env.doc;
  const trigger = doc.querySelector<HTMLButtonElement>(SEL.settings);
  if (!trigger) throw new PageError('UI_CHANGED', 'Flow\'s settings button was not found.');
  if (!panelOpen(doc)) { trigger.click(); if (!await waitFor(env, () => panelOpen(doc), 3000)) throw new PageError('UI_CHANGED', 'Flow\'s settings panel did not open.'); }
  for (const label of ['Image', aspect, 'x1']) {
    const b = radio(doc, label);
    if (!b) throw new PageError('UI_CHANGED', `Flow's settings have no "${label}" option.`);
    if (!checked(b)) { b.click(); await env.sleep(250); }
  }
  const modelBtn = doc.querySelector<HTMLButtonElement>(SEL.model);
  if (!modelBtn) throw new PageError('UI_CHANGED', 'Flow\'s model menu was not found.');
  // "Nano Banana 2.1" must not match "Nano Banana 2" or "Nano Banana 2 Lite": the name must end there.
  const nameRe = new RegExp(`${modelLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.])`);
  const modelIs = (): boolean => { const m = doc.querySelector(SEL.model); return !!m && nameRe.test(labelOf(m)); };
  if (!modelIs()) {
    modelBtn.click();
    const item = () => [...doc.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(m => nameRe.test(labelOf(m)));
    if (!await waitFor(env, () => !!item(), 3000)) throw new PageError('UI_CHANGED', `Flow does not offer the model "${modelLabel}".`);
    item()?.click();
    await waitFor(env, modelIs, 3000);
  }
  const ok = checked(radio(doc, 'Image')) && checked(radio(doc, aspect)) && checked(radio(doc, 'x1')) && modelIs();
  if (!ok) throw new PageError('UI_CHANGED', 'Flow did not accept the requested settings.');
  trigger.click();
  await waitFor(env, () => !panelOpen(doc), 3000);
}

function agentIsOn(doc: Document): boolean {
  const a = doc.querySelector(SEL.agent);
  return !!a && (a.getAttribute('aria-pressed') === 'true' || a.getAttribute('aria-checked') === 'true' || /spark_on/.test(a.textContent ?? ''));
}

export async function prepare(env: PageEnv, req: { prompt: string; modelLabel: string; aspect: string; jobLabel: string }): Promise<PrepareReply> {
  const doc = env.doc;
  const project = projectOfUrl(env.href());
  const editor = findEditor(doc);
  if (!project || !editor) throw new PageError('NO_SESSION', 'Open a Google Flow project (signed in) in this tab.');
  const overlay = blockingOverlay(doc);
  if (overlay) throw new PageError('NO_SESSION', `Close the dialog in Flow first ("${overlay}").`);

  const want = normalizePrompt(req.prompt);
  const cur = text(editor);
  const mine = env.memory.get();
  if (cur !== '' && cur !== want) {
    const leftover = mine && normalizePrompt(mine.prompt) === cur && !mine.clickedAt;
    if (!leftover) throw new PageError('BUSY', 'The Flow prompt box contains text the extension did not put there. Clear it to continue.');
    env.clearText(editor);
  }

  await applySettings(env, req.modelLabel, req.aspect);
  if (agentIsOn(doc)) {
    doc.querySelector<HTMLButtonElement>(SEL.agent)?.click();
    if (!await waitFor(env, () => !agentIsOn(doc), 2000)) throw new PageError('UI_CHANGED', 'Could not switch Flow Agent off.');
  }

  scrollResultsToTop(doc);
  const before = [...doc.querySelectorAll(SEL.media)].map(e => e.getAttribute('data-media-id') ?? '').filter(Boolean);
  if (text(editor) !== want) { editor.focus(); env.insertText(editor, want); }
  const gen = doc.querySelector<HTMLButtonElement>(SEL.generate);
  if (!await waitFor(env, () => text(findEditor(doc)) === want && !!gen && !gen.disabled, 2000)) {
    throw new PageError('UI_CHANGED', 'Flow did not accept the prompt text.');
  }
  const preparedAt = env.now();
  env.memory.set({ prompt: want, at: preparedAt, toasts: toastTexts(doc) });
  showReady(doc, req.jobLabel);
  return { project, before, preparedAt };
}

/** Called by the content script for the user's own (trusted) Generate click or Enter key. */
export function recordUserSubmit(env: PageEnv): boolean {
  const mine = env.memory.get();
  if (!mine || mine.clickedAt || editorText(env) !== normalizePrompt(mine.prompt)) return false;
  env.memory.set({ ...mine, clickedAt: env.now() });
  hideReady(env.doc);
  return true;
}

// ───────────── status ─────────────

function promptOfRow(row: Element): string {
  return text(row.querySelector('flow-expandable-prompt') ?? row.querySelector('flow-batch-info') ?? row);
}

/** Flow truncates long prompts with an ellipsis; compare on the visible part. */
export function promptMatches(rowPrompt: string, want: string): boolean {
  if (!rowPrompt || !want) return false;
  if (rowPrompt === want || rowPrompt.includes(want)) return true;
  const visiblePart = rowPrompt.replace(/\s*(\.\.\.|…)\s*(expand_more|expand_less)?\s*$/, '').trim();
  return visiblePart.length >= Math.min(20, want.length) && want.startsWith(visiblePart);
}

function loaded(img: Element | null): boolean {
  const i = img as HTMLImageElement | null;
  return !!i && i.tagName === 'IMG' && i.complete !== false && (i.naturalWidth ?? 1) > 0 && !!i.getAttribute('src');
}

function toastTexts(doc: Document): string[] { return [...doc.querySelectorAll(SEL.toasts)].map(text).filter(Boolean); }

const failed = (message: string): StatusReply => ({ state: 'failed', message: message.slice(0, 160), kind: classifyFailure(message) });

export function status(env: PageEnv, req: { prompt: string; before: string[]; preparedAt: number }): StatusReply {
  const doc = env.doc;
  scrollResultsToTop(doc);
  const want = normalizePrompt(req.prompt);
  const before = new Set(req.before.map(mediaKey));
  const mine = env.memory.get();
  const ours = !!mine && normalizePrompt(mine.prompt) === want && mine.at >= req.preparedAt - 1000;
  const clicked = ours && mine?.clickedAt ? mine.clickedAt : undefined;
  // While our prompt still sits unsubmitted in the box, a matching result cannot be ours (e.g. an older run of the same prompt
  // that the virtualised list only now rendered): never save it.
  const submitted = clicked !== undefined || editorText(env) !== want;

  if (submitted) {
    // Newest first (page order), but a row showing exactly our prompt wins over a truncated one that merely starts the same.
    const rows = [...doc.querySelectorAll(SEL.row)].map(row => ({ row, p: promptOfRow(row) })).filter(x => promptMatches(x.p, want));
    const exact = (p: string): number => (p === want || p.includes(want) ? 1 : 0);
    rows.sort((a, b) => exact(b.p) - exact(a.p));
    for (const { row, p } of rows) {
      const fresh = [...row.querySelectorAll(SEL.media)].filter(e => !before.has(mediaKey(e.getAttribute('data-media-id') ?? '')));
      if (fresh.length) {
        const ids = fresh.map(e => e.getAttribute('data-media-id') ?? '');
        return fresh.every(e => loaded(e.tagName === 'IMG' ? e : e.querySelector('img'))) ? { state: 'done', mediaIds: ids } : { state: 'generating', ...(clicked ? { since: clicked } : {}) };
      }
      if (clicked && row.querySelector(SEL.media) === null) {
        const t = text(row);
        if (FAILURE_TEXT.test(t.replace(p, ''))) return failed(t);
        return { state: 'generating', since: clicked };
      }
    }
  }
  if (clicked) {
    const old = new Set(mine?.toasts ?? []);
    const toast = toastTexts(doc).find(t => FAILURE_TEXT.test(t) && !old.has(t));
    if (toast && env.now() - clicked > 1500) return failed(toast);
    return { state: 'generating', since: clicked };
  }
  if (editorText(env) === want) return { state: 'waiting_user' };
  return { state: 'lost' };
}

// ───────────── clear (cancel before the user pressed Generate) ─────────────

export function clear(env: PageEnv, prompt: string): { cleared: true } {
  const want = normalizePrompt(prompt);
  const mine = env.memory.get();
  if (mine && normalizePrompt(mine.prompt) === want && mine.clickedAt) throw new PageError('REFUSED', 'This prompt was already submitted in Flow and cannot be cancelled.');
  const editor = findEditor(env.doc);
  if (editor && text(editor) === want) env.clearText(editor);
  if (mine && normalizePrompt(mine.prompt) === want) env.memory.set(undefined);
  hideReady(env.doc);
  return { cleared: true };
}

// ───────────── retrieval ─────────────

function mediaEl(doc: Document, mediaId: string): Element {
  if (!MEDIA_ID.test(mediaId)) throw new PageError('REFUSED', 'Invalid media id.');
  const el = doc.querySelector(`[data-media-id="${mediaId}"]`);
  if (!el) throw new PageError('NOT_FOUND', 'The result is not visible in the Flow tab. Scroll it into view and retry downloads.');
  return el;
}

export function download(env: PageEnv, mediaId: string): { clicked: true } {
  const el = mediaEl(env.doc, mediaId);
  const btn = el.closest(SEL.row)?.querySelector<HTMLButtonElement>(SEL.download);
  if (!btn) throw new PageError('UI_CHANGED', 'Flow\'s Download button was not found for this result.');
  btn.click();
  return { clicked: true };
}

async function bytesOf(env: PageEnv, url: string, fallbackMime: string): Promise<BytesReply> {
  const { buf, type } = await env.fetchBytes(url);
  const base64 = bytesToBase64(buf);
  return { base64, mime: sniffMime(base64, type || fallbackMime) };
}

/**
 * Only the blob URL that the Flow page created for its own download. With `mediaId`, the file must show the same picture as
 * that result's preview (perceptual hash), so a different download the user started at the same moment is never saved as ours.
 */
export function fetchBlob(env: PageEnv, url: string, mediaId?: string): Promise<BytesReply> {
  if (!url.startsWith(`blob:${FLOW_ORIGIN}/`)) throw new PageError('REFUSED', 'Only Flow download blobs can be read.');
  return readVerified(env, url, mediaId);
}

async function readVerified(env: PageEnv, url: string, mediaId: string | undefined): Promise<BytesReply> {
  const { buf, type } = await env.fetchBytes(url);
  if (mediaId && env.imageHash) {
    const src = previewSrc(env.doc, mediaId);
    const pv = src ? await env.fetchBytes(src).catch(() => undefined) : undefined;
    if (pv) {
      const [a, b] = await Promise.all([env.imageHash(buf, type), env.imageHash(pv.buf, pv.type)]).catch(() => [undefined, undefined]);
      if (a && b && hashDistance(a, b) > SAME_IMAGE_MAX_DISTANCE) throw new PageError('REFUSED', 'The downloaded file is a different picture than this result.');
    }
  }
  const base64 = bytesToBase64(buf);
  return { base64, mime: sniffMime(base64, type || 'image/jpeg') };
}

function previewSrc(doc: Document, mediaId: string): string | undefined {
  if (!MEDIA_ID.test(mediaId)) return undefined;
  const el = doc.querySelector(`[data-media-id="${mediaId}"]`);
  const img = (el?.tagName === 'IMG' ? el : el?.querySelector('img')) as HTMLImageElement | null | undefined;
  const src = img?.getAttribute('src') ?? '';
  return src.startsWith(`${FLOW_ORIGIN}/`) ? src : undefined;
}

/** The preview image Flow already displays (WebP, full pixel size, recompressed). Used when the original cannot be read. */
export function preview(env: PageEnv, mediaId: string): Promise<BytesReply> {
  const el = mediaEl(env.doc, mediaId);
  const img = (el.tagName === 'IMG' ? el : el.querySelector('img')) as HTMLImageElement | null;
  const src = img?.getAttribute('src') ?? '';
  if (!src.startsWith(`${FLOW_ORIGIN}/`)) throw new PageError('REFUSED', 'The preview is not served by Flow.');
  return bytesOf(env, src, 'image/webp');
}

// ───────────── the "your turn" hint ─────────────

const HINT_ID = 'fbq-ready-hint';

function showReady(doc: Document, jobLabel: string): void {
  doc.querySelector(SEL.generate)?.setAttribute('data-fbq-ready', '1');
  if (!doc.getElementById('fbq-style')) {
    const st = doc.createElement('style');
    st.id = 'fbq-style';
    st.textContent = `button[data-fbq-ready]{outline:3px solid #22c55e!important;outline-offset:3px;border-radius:50%}
#${HINT_ID}{position:fixed;left:50%;bottom:84px;transform:translateX(-50%);z-index:2147483646;background:#14532d;color:#fff;
font:600 13px/1.3 system-ui,sans-serif;padding:8px 14px;border-radius:10px;box-shadow:0 4px 16px #0006;pointer-events:none}`;
    doc.head.appendChild(st);
  }
  let hint = doc.getElementById(HINT_ID);
  if (!hint) { hint = doc.createElement('div'); hint.id = HINT_ID; hint.setAttribute('role', 'status'); doc.body.appendChild(hint); }
  hint.textContent = `Flow Batch Queue: ${jobLabel} is ready. Press Generate.`;
}

function hideReady(doc: Document): void {
  doc.querySelector(SEL.generate)?.removeAttribute('data-fbq-ready');
  doc.getElementById(HINT_ID)?.remove();
}

// ───────────── dispatcher ─────────────

export async function handle(env: PageEnv, req: CsRequest): Promise<CsReply> {
  try {
    switch (req.op) {
      case 'ping': return { ok: true, data: ping(env) };
      case 'prepare': return { ok: true, data: await prepare(env, req) };
      case 'status': return { ok: true, data: status(env, req) };
      case 'clear': return { ok: true, data: clear(env, req.prompt) };
      case 'download': return { ok: true, data: download(env, req.mediaId) };
      case 'fetchBlob': return { ok: true, data: await fetchBlob(env, req.url, req.mediaId) };
      case 'preview': return { ok: true, data: await preview(env, req.mediaId) };
    }
  } catch (e) {
    if (e instanceof PageError) return { ok: false, code: e.code, message: e.message };
    return { ok: false, code: 'UI_CHANGED', message: e instanceof Error ? e.message : String(e) };
  }
}
