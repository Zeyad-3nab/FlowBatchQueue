/**
 * Flow page logic (runs in the content script in the user's Flow project tab). Everything here is ordinary DOM work on
 * Flow's visible interface, located through the detection layer in ./ui.ts (selectors recorded in docs/g1-route-b-spike.md):
 *  - fill the prompt box and pick settings (Flow accepts script input for these),
 *  - NEVER press Generate: the user does that (Flow ignores untrusted clicks on it and we do not work around it),
 *  - single-keystroke mode: put the caret in the prompt box so the user's own Enter starts the generation. Flow's ProseMirror
 *    keymap binds plain Enter to the same `submit` as Generate and Shift+Enter to a line break (read from Flow's bundle on
 *    2026-11-30). We never dispatch a key or click; we only BLOCK a user press that would be a duplicate or would start a
 *    second generation while ours is still running,
 *  - watch the media list for the new result, and press the result's own Download button.
 * Bytes are read only from `blob:` URLs created by the Flow page for its own downloads, or from the preview image the page
 * already shows. No private endpoint, no anti-bot token handling, no page-script patching.
 */
import {
  FLOW_ORIGIN, SAME_IMAGE_MAX_DISTANCE, classifyFailure, hashDistance, mediaKey, normalizePrompt, projectOfUrl, bytesToBase64, sniffMime,
  type BytesReply, type CsReply, type CsRequest, type FocusReply, type IngredientRef, type PingReply, type PrepareReply, type StatusReply,
  type SubmitMode,
} from './shared';
import { agentCancel, agentEnqueue, agentGate, agentLabel, agentStatus, agentWaiting, serialized } from './agent';
import { findAssets, rememberMedia, setIngredients, uploadAsset } from './ingredients';
import {
  PageError, agentSwitchOn, anyOf, containsResults, isMediaId, mediaElement, mediaIds, missingEssentials, missingMessage, query, queryAll,
  requireEl, resultRows, rowOf,
} from './ui';

export { PageError } from './ui';

/** A prompt the user submitted whose result has not been seen yet. */
export interface Inflight { prompt: string; clickedAt: number }

/**
 * `toasts`: messages already on screen when the prompt was prepared (only NEW ones can be about our generation).
 * `mode`/`label`: how the user is asked to submit, and the job's name for the hint.
 * `settled`: the status check saw this prompt's result (or its failure). `inflight`: an earlier submitted prompt of ours that
 * is still generating; while it is, a press for this prompt is blocked (one generation at a time).
 */
export interface Prepared {
  prompt: string; at: number; clickedAt?: number; toasts?: string[];
  mode?: SubmitMode; label?: string; settled?: true; inflight?: Inflight;
}

/** After this long a submitted generation no longer blocks the next prompt (Flow images take well under a minute). */
export const INFLIGHT_MAX_MS = 3 * 60_000;
/** A recorded press whose prompt is still in the box after this long was not taken by Flow: the prompt waits again. */
export const UNCONFIRMED_PRESS_MS = 6_000;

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
  /**
   * More per-tab memory that survives a reload (sessionStorage `fbq.<key>` in the real page): result claims, Flow Agent batches.
   * Optional: without it the values live in memory for this env only (tests).
   */
  kv?: { get(key: string): unknown; set(key: string, value: unknown): void };
  /** Give files to a file input (real page: a DataTransfer's FileList). Optional: tests may model it their own way. */
  setFiles?(input: HTMLInputElement, files: File[]): void;
  /**
   * Has the user just interacted with the Flow tab (navigator.userActivation.isActive)? While true, Flow's "Upload media" would
   * open the system file dialog, so an upload waits a moment. Optional: without it the page is taken as idle.
   */
  userActive?(): boolean;
  /**
   * Is the Flow tab not visible (document.visibilityState !== 'visible': another tab in front, or the window minimised)?
   * Flow's picker is not operated then. Optional: without it the tab is taken as visible.
   */
  hidden?(): boolean;
  /**
   * Is the keyboard focus somewhere else than this page (the extension's side panel, another window)? Live 2026-12-08: Flow's
   * picker then does not take the pick (the picker stays open, no image is attached; every failure report said focus=false).
   * Optional: without it the page is taken as focused.
   */
  unfocused?(): boolean;
}

const localKv = new WeakMap<PageEnv, Map<string, unknown>>();
export function kvGet<T>(env: PageEnv, key: string): T | undefined {
  if (env.kv) return env.kv.get(key) as T | undefined;
  return localKv.get(env)?.get(key) as T | undefined;
}
export function kvSet(env: PageEnv, key: string, value: unknown): void {
  if (env.kv) { env.kv.set(key, value); return; }
  let m = localKv.get(env);
  if (!m) { m = new Map(); localKv.set(env, m); }
  if (value === undefined) m.delete(key); else m.set(key, value);
}

// ───────────── result claims: one result ⇄ one job ─────────────

/** mediaKey (first 8 chars of a media id) → the job that took that result, and when. */
export type Claims = Record<string, { c: string; t: number }>;
const CLAIMS_KEY = 'claims';
/** Claims older than this are forgotten (results that old are never matched again: they are in every job's `before`). */
export const CLAIM_TTL_MS = 7 * 24 * 3600_000;
const CLAIMS_MAX = 2000;

export function readClaims(env: PageEnv): Claims {
  const c = kvGet<Claims>(env, CLAIMS_KEY);
  return c && typeof c === 'object' ? c : {};
}

function writeClaims(env: PageEnv, c: Claims): void {
  const now = env.now();
  let entries = Object.entries(c).filter(([, v]) => now - v.t < CLAIM_TTL_MS);
  if (entries.length > CLAIMS_MAX) entries = entries.sort((a, b) => b[1].t - a[1].t).slice(0, CLAIMS_MAX);
  kvSet(env, CLAIMS_KEY, Object.fromEntries(entries));
}

/** Record that `claimant` took the results `ids`. Refuses (false) if any of them already belongs to another job. */
export function claim(env: PageEnv, claimant: string, ids: string[]): boolean {
  const c = readClaims(env);
  if (ids.some(id => { const o = c[mediaKey(id)]; return o && o.c !== claimant; })) return false;
  for (const id of ids) c[mediaKey(id)] = { c: claimant, t: env.now() };
  writeClaims(env, c);
  return true;
}

export function claimedBy(env: PageEnv, id: string): string | undefined { return readClaims(env)[mediaKey(id)]?.c; }

/** Forget a job's claims (its result was not used, e.g. the job was cancelled before saving). */
export function releaseClaims(env: PageEnv, claimant: string): void {
  const c = readClaims(env);
  let changed = false;
  for (const [k, v] of Object.entries(c)) if (v.c === claimant) { delete c[k]; changed = true; }
  if (changed) writeClaims(env, c);
}

/**
 * Selector lists (each matches ANY of its element's selectors), derived from ui.ts FLOW_UI. Kept for `closest()` checks
 * (content.ts) and existing callers; lookups go through ui.ts so the fallbacks are tried in priority order.
 */
export const SEL = {
  editor: anyOf('editor'),
  generate: anyOf('generate'),
  settings: anyOf('settings'),
  model: anyOf('model'),
  agent: anyOf('agentSwitch'),
  /** present only while the prompt box is in Flow Agent mode */
  agentSettings: anyOf('agentMarker'),
  row: anyOf('row'),
  media: anyOf('media'),
  download: anyOf('download'),
  dialogs: anyOf('dialogs'),
  toasts: anyOf('toasts'),
} as const;

/** How long `prepare` waits for the prompt box to render (a tab that is still loading) before reporting no session. */
export const EDITOR_WAIT_MS = 2_000;

/** Words of an error tile or toast. Stems, so "violates" and "policies" count (a bare \bviolat\b never matched them). */
export const FAILURE_TEXT = /\b(failed|error|couldn.?t|could not|unable|violat\w*|polic(?:y|ies)|not allowed|try again)\b/i;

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

/** The prompt box. With several candidates: the "What do you want to create?" box, then Flow's ProseMirror editor, then the first. */
export function findEditor(doc: Document): HTMLElement | undefined {
  const all = queryAll(doc, 'editor');
  return all.find(e => /create/i.test(e.getAttribute('aria-label') ?? '')) ?? all.find(e => e.classList.contains('ProseMirror')) ?? all[0];
}

/** A dialog that is not our own settings panel (e.g. Flow's "what's new" modal, a sign-in or consent prompt). */
export function blockingOverlay(doc: Document): string | undefined {
  for (const d of doc.querySelectorAll(SEL.dialogs)) {
    if (!visible(d) || query(d, 'model')) continue;
    return text(d).slice(0, 80) || 'a dialog';
  }
  return undefined;
}

const radios = (doc: Document): HTMLButtonElement[] => queryAll<HTMLButtonElement>(doc, 'toggle').filter(visible);
const radio = (doc: Document, label: string): HTMLButtonElement | undefined => radios(doc).find(b => labelOf(b) === label);
const panelOpen = (doc: Document): boolean => radio(doc, 'x1') !== undefined;
const checked = (b: Element | undefined): boolean => b?.getAttribute('aria-checked') === 'true';

export async function waitFor(env: PageEnv, cond: () => boolean, ms: number): Promise<boolean> {
  for (let t = 0; t <= ms; t += 50) { if (cond()) return true; await env.sleep(50); }
  return cond();
}

function editorText(env: PageEnv): string { return text(findEditor(env.doc)); }

/** The element that scrolls Flow's results list (virtualised: rows out of view are not in the page). */
export function resultsScroller(doc: Document): HTMLElement | undefined {
  const own = query<HTMLElement>(doc, 'resultsScroller');
  if (own && own.scrollHeight > own.clientHeight + 4) return own;
  let el: Element | null = resultRows(doc)[0] ?? null;
  while (el && el !== doc.body) {
    const h = el as HTMLElement;
    if (h.scrollHeight > h.clientHeight + 4) return h;
    el = el.parentElement;
  }
  return undefined;
}

/** How long Flow gets to render the rows of a new scroll position (live: ~350 ms was always enough). */
export const REVEAL_SETTLE_MS = 300;

/**
 * Scrolls Flow's results list, one pass from the top, until `found()` holds: Flow keeps only the rows near the view in the
 * page, so a result further down cannot be read or downloaded until it is scrolled to. Only scrolls (nothing is clicked).
 * With `keep`, the list stays where the row was found (a download needs the row in the page); otherwise it goes back.
 */
export async function revealRows(env: PageEnv, found: () => boolean, o: { keep?: boolean } = {}): Promise<boolean> {
  if (found()) return true;
  const sc = resultsScroller(env.doc);
  if (!sc) return false;
  const start = sc.scrollTop;
  const step = Math.max(200, Math.floor(sc.clientHeight * 0.6));
  let hit = false;
  for (let y = 0; y <= sc.scrollHeight + step && !hit; y += step) {
    sc.scrollTop = Math.min(y, sc.scrollHeight);
    await env.sleep(REVEAL_SETTLE_MS);
    hit = found();
  }
  if (!hit || !o.keep) sc.scrollTop = start;
  return hit;
}

function scrollResultsToTop(doc: Document): void {
  let el: Element | null = resultRows(doc)[0] ?? null;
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
  const busy = cur !== '' && !(mine && normalizePrompt(mine.prompt) === cur && !mine.clickedAt) && !agentWaiting(env);   // our own batch instruction is not "other text"
  // On a project page, name the essential controls that cannot be found (a Flow layout change), so the pause says why.
  const missing = project ? missingEssentials(env.doc) : [];
  return { ...(project ? { project } : {}), ready: !!project && !!editor, ...(overlay ? { overlay } : {}), busy, ...(missing.length ? { missing } : {}) };
}

// ───────────── prepare: settings + prompt, then wait for the user ─────────────

async function applySettings(env: PageEnv, modelLabel: string, aspect: string): Promise<void> {
  const doc = env.doc;
  const trigger = requireEl<HTMLButtonElement>(doc, 'settings');
  if (!panelOpen(doc)) {
    trigger.click();
    if (!await waitFor(env, () => panelOpen(doc), 3000)) throw new PageError('UI_CHANGED', 'Flow\'s settings panel did not open (no "x1" option appeared within 3 s).');
  }
  for (const label of ['Image', aspect, 'x1']) {
    const b = radio(doc, label);
    if (!b) throw new PageError('UI_CHANGED', `Flow's settings have no "${label}" option.`);
    if (!checked(b)) { b.click(); await env.sleep(250); }
  }
  const modelBtn = requireEl<HTMLButtonElement>(doc, 'model', 'in the settings panel');
  // "Nano Banana 2.1" must not match "Nano Banana 2" or "Nano Banana 2 Lite": the name must end there.
  const nameRe = new RegExp(`${modelLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.])`);
  const modelIs = (): boolean => { const m = query(doc, 'model'); return !!m && nameRe.test(labelOf(m)); };
  if (!modelIs()) {
    modelBtn.click();
    const item = () => queryAll(doc, 'modelOption').find(m => nameRe.test(labelOf(m)));
    if (!await waitFor(env, () => !!item(), 3000)) throw new PageError('UI_CHANGED', `Flow does not offer the model "${modelLabel}".`);
    item()?.click();
    await waitFor(env, modelIs, 3000);
  }
  const ok = checked(radio(doc, 'Image')) && checked(radio(doc, aspect)) && checked(radio(doc, 'x1')) && modelIs();
  if (!ok) throw new PageError('UI_CHANGED', 'Flow did not accept the requested settings.');
  trigger.click();
  await waitFor(env, () => !panelOpen(doc), 3000);
}

/**
 * The element around the prompt box that also holds Flow Agent's controls, if the prompt box belongs to the Agent: the
 * closest ancestor of the editor containing an "Agent settings" button, without climbing into the results list.
 * Two live layouts:
 *  - 2026-11-30: a prompt box at the bottom with a "Flow Agent" switch; switched on, the box gets an "Agent settings" button
 *    (the switch keeps aria-pressed="false", so it cannot be trusted);
 *  - 2026-12-01: Flow Agent is a chat panel on the right ("Open session history", "Agent settings", its own prompt box) and
 *    there is no switch; the panel's box is the only prompt box.
 */
export function agentContainer(doc: Document): Element | undefined {
  const ed = findEditor(doc);
  for (let el = ed?.parentElement; el && el !== doc.body; el = el.parentElement) {
    if (containsResults(el)) return undefined;
    if (query(el, 'agentMarker')) return el;
  }
  return undefined;
}

/** Is the prompt box in Flow Agent mode? (see agentContainer) */
export function agentModeOn(doc: Document): boolean {
  if (agentContainer(doc)) return true;
  const a = query(doc, 'agentSwitch');
  return !!a && agentSwitchOn(a);
}

/** The submitted generation that should still block a new one, if any (own unsettled press, else the carried one). */
function activeInflight(env: PageEnv, mine: Prepared | undefined): Inflight | undefined {
  if (!mine) return undefined;
  const c = mine.clickedAt && !mine.settled ? { prompt: mine.prompt, clickedAt: mine.clickedAt } : mine.inflight;
  return c && env.now() - c.clickedAt < INFLIGHT_MAX_MS ? c : undefined;
}

export async function prepare(env: PageEnv, req: { prompt: string; modelLabel: string; aspect: string; jobLabel: string; mode?: SubmitMode; refs?: IngredientRef[] }): Promise<PrepareReply> {
  const doc = env.doc;
  const project = projectOfUrl(env.href());
  if (!project) throw new PageError('NO_SESSION', 'Open a Google Flow project (signed in) in this tab.');
  // A tab that is still rendering (just opened or reloaded) gets a moment; after that the pause names what is missing.
  if (!findEditor(doc)) await waitFor(env, () => !!findEditor(doc), EDITOR_WAIT_MS);
  let editor = findEditor(doc);
  if (!editor) throw new PageError('NO_SESSION', `${missingEssentials(doc)[0] ?? 'Flow\'s prompt box'} was not found in this Flow project tab. Reload the tab; if it stays missing, Flow's page may have changed.`);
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

  // Newer layout: the only prompt box is Flow Agent's chat; a prompt typed there would go to the Agent, not straight to Generate.
  if (agentModeOn(doc) && !query(doc, 'agentSwitch')) {
    throw new PageError('NO_SESSION', 'Flow shows only the Flow Agent chat, so a single prompt cannot be generated directly. Choose "Flow Agent batch", or switch Flow back to its normal prompt box.');
  }
  await applySettings(env, req.modelLabel, req.aspect);
  if (agentModeOn(doc)) {
    const sw = requireEl<HTMLButtonElement>(doc, 'agentSwitch', '(needed to switch Flow Agent off)');
    sw.click();
    if (!await waitFor(env, () => !agentModeOn(doc), 2000)) throw new PageError('UI_CHANGED', 'Could not switch Flow Agent off.');
    editor = findEditor(doc) ?? editor;           // Flow swaps the prompt box when the mode changes
  }

  // Reference images first (the picker leaves the prompt text alone), then the text.
  await setIngredients(env, req.refs ?? []);
  editor = findEditor(doc) ?? editor;
  scrollResultsToTop(doc);
  const before = mediaIds(doc);
  if (text(editor) !== want) { editor.focus(); env.insertText(editor, want); }
  const gen = requireEl<HTMLButtonElement>(doc, 'generate');      // read only: whether Flow enabled it for our text
  if (!await waitFor(env, () => text(findEditor(doc)) === want && !gen.disabled, 2000)) {
    throw new PageError('UI_CHANGED', 'Flow did not accept the prompt text (the text did not appear, or Generate stayed disabled).');
  }
  const preparedAt = env.now();
  const inflight = activeInflight(env, mine);
  env.memory.set({
    prompt: want, at: preparedAt, toasts: toastTexts(doc), label: req.jobLabel,
    ...(req.mode === 'enter' ? { mode: 'enter' as const } : {}), ...(inflight ? { inflight } : {}),
  });
  if (req.mode === 'enter') { editor.focus(); caretToEnd(doc, editor); }
  refreshHint(env);
  return { project, before, preparedAt };
}

/**
 * What to do with the user's own (trusted) Generate click or Enter key in the prompt box:
 *  - `allow`: it submits our prepared prompt; recorded as the press for it.
 *  - `ignore`: not about our prompt (the box holds other text, or nothing is prepared); Flow handles it as usual.
 *  - `duplicate`: our prompt was already submitted (or the key is auto-repeating): BLOCK, so it is not generated twice.
 *  - `busy`: an earlier prompt of ours is still generating: BLOCK (one generation at a time).
 *  - `not_ready`: Flow's Generate is disabled or a dialog is open: BLOCK, so the press is not half-taken.
 * Blocking means the content script calls preventDefault/stopImmediatePropagation; nothing is ever dispatched.
 */
export type SubmitVerdict = 'allow' | 'ignore' | 'duplicate' | 'busy' | 'not_ready';

export function gateUserSubmit(env: PageEnv, o: { repeat?: boolean } = {}): SubmitVerdict {
  const ag = agentGate(env, o);                       // a Flow Agent batch instruction in the box
  if (ag !== undefined) { if (ag !== 'allow') refreshHint(env, ag === 'ignore' ? undefined : ag); return ag; }
  const mine = env.memory.get();
  if (!mine || editorText(env) !== normalizePrompt(mine.prompt)) return 'ignore';
  if (mine.clickedAt || o.repeat) { refreshHint(env, 'duplicate'); return 'duplicate'; }
  if (activeInflight(env, mine)) { refreshHint(env, 'busy'); return 'busy'; }
  const gen = query<HTMLButtonElement>(env.doc, 'generate');
  if (!gen || gen.disabled || blockingOverlay(env.doc)) { refreshHint(env, 'not_ready'); return 'not_ready'; }
  const { inflight: _done, ...rest } = mine;
  void _done;
  env.memory.set({ ...rest, clickedAt: env.now() });
  hideReady(env.doc);
  return 'allow';
}

/** Back-compat wrapper: true when the press was recorded for our prompt. */
export function recordUserSubmit(env: PageEnv): boolean { return gateUserSubmit(env) === 'allow'; }

/** Put the caret at the end of the prompt box, if it still holds our prepared, unsubmitted prompt. */
export function focusPrompt(env: PageEnv): FocusReply {
  const mine = env.memory.get();
  const ed = findEditor(env.doc);
  const ours = !!agentWaiting(env) || (!!mine && !mine.clickedAt && !!ed && text(ed) === normalizePrompt(mine.prompt));
  if (!ours || !ed || blockingOverlay(env.doc)) return { focused: false };
  ed.focus();
  caretToEnd(env.doc, ed);
  refreshHint(env);
  return { focused: editorFocused(env.doc) };
}

function caretToEnd(doc: Document, ed: HTMLElement): void {
  try {
    const sel = doc.getSelection();
    if (!sel) return;
    sel.selectAllChildren(ed);
    sel.collapseToEnd();
  } catch { /* selection not available: focus alone is enough for Enter */ }
}

export function editorFocused(doc: Document): boolean {
  const ed = findEditor(doc);
  const a = doc.activeElement;
  return !!ed && !!a && (a === ed || ed.contains(a));
}

/** The result of `want` was seen (done or failed): it no longer blocks the next prompt. */
function settle(env: PageEnv, want: string): void {
  const mine = env.memory.get();
  if (!mine) return;
  if (normalizePrompt(mine.prompt) === want && mine.clickedAt && !mine.settled) env.memory.set({ ...mine, settled: true });
  else if (mine.inflight && normalizePrompt(mine.inflight.prompt) === want) { const { inflight: _x, ...rest } = mine; void _x; env.memory.set(rest); }
}

// ───────────── status ─────────────

/** The prompt a result row shows, without icon ligatures (Flow puts a `keyboard_return` icon inside the prompt element). */
export function promptOfRow(row: Element): string {
  return labelOf(query(row, 'rowPrompt') ?? row);
}

export const mediaIdOf = (e: Element): string => e.getAttribute('data-media-id') ?? '';
const tileLoaded = (e: Element): boolean => loaded(e.tagName === 'IMG' ? e : e.querySelector('img'));

export type MatchResult =
  | { kind: 'done'; ids: string[] }
  | { kind: 'generating' }
  | { kind: 'failed'; message: string }
  | { kind: 'none' };

/**
 * Find THIS job's result among the rows, one-to-one:
 *  - a result this job already claimed is returned again (re-polls, retried downloads);
 *  - otherwise the first row whose prompt matches and whose new results nobody claimed yet; once all its images are loaded the
 *    job claims them (so a second job with the identical prompt gets a different row, never the same image);
 *  - rows whose new results belong to another job are skipped; a job never claims a second result.
 * `exact`: the row must show exactly `want` (Flow Agent mode: a rewritten prompt is never taken). Otherwise Flow's truncated
 * display is accepted (prompts the extension typed itself).
 * `submittedAt`: when the user's press was recorded; a matching row without any image then shows Flow's progress or error.
 */
export function matchResult(env: PageEnv, q: { want: string; before: string[]; claimant: string; exact?: boolean; submittedAt?: number }): MatchResult {
  const doc = env.doc;
  const before = new Set(q.before.map(mediaKey));
  const matches = (p: string): boolean => (q.exact ? p === q.want : promptMatches(p, q.want));
  // Newest first (page order), but a row showing exactly our prompt wins over a truncated one that merely starts the same.
  const rows = resultRows(doc).map(row => ({ row, p: promptOfRow(row) })).filter(x => matches(x.p));
  const exact = (p: string): number => (p === q.want || p.includes(q.want) ? 1 : 0);
  rows.sort((a, b) => exact(b.p) - exact(a.p));

  const claims = readClaims(env);
  const owner = (id: string): string | undefined => claims[mediaKey(id)]?.c;
  // 1) what this job already holds
  const held = rows.flatMap(({ row }) => [...row.querySelectorAll(SEL.media)].filter(e => owner(mediaIdOf(e)) === q.claimant));
  if (held.length) return { kind: 'done', ids: held.map(mediaIdOf) };
  if (Object.values(claims).some(v => v.c === q.claimant)) {
    // We hold a result that is not rendered right now (virtualised list): report it from memory, never take another one.
    const ids = Object.entries(claims).filter(([, v]) => v.c === q.claimant).map(([k]) => k);
    const full = [...doc.querySelectorAll(SEL.media)].map(mediaIdOf).filter(id => ids.includes(mediaKey(id)));
    if (full.length) return { kind: 'done', ids: full };
    return { kind: 'generating' };
  }
  // 2) a new, unclaimed result
  for (const { row, p } of rows) {
    const fresh = [...row.querySelectorAll(SEL.media)].filter(e => !before.has(mediaKey(mediaIdOf(e))));
    const free = fresh.filter(e => owner(mediaIdOf(e)) === undefined);
    if (fresh.length && !free.length) continue;                    // another job's result
    if (free.length) {
      if (!free.every(tileLoaded)) return { kind: 'generating' };
      const ids = free.map(mediaIdOf);
      if (!claim(env, q.claimant, ids)) continue;
      return { kind: 'done', ids };
    }
    if (q.submittedAt !== undefined && row.querySelector(SEL.media) === null) {
      const t = text(row);
      if (FAILURE_TEXT.test(t.replace(p, ''))) return { kind: 'failed', message: t };
      return { kind: 'generating' };
    }
  }
  return { kind: 'none' };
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

export function toastTexts(doc: Document): string[] { return [...doc.querySelectorAll(SEL.toasts)].map(text).filter(Boolean); }

const failed = (message: string): StatusReply => ({ state: 'failed', message: message.slice(0, 160), kind: classifyFailure(message) });

/** `claimant`: the job's identity for one-to-one matching; older references without one use `prompt|preparedAt`. */
export interface StatusReq { prompt: string; before: string[]; preparedAt: number; claimant?: string }

export function status(env: PageEnv, req: StatusReq): StatusReply {
  const r = statusOf(env, req);
  if (r.state === 'done' || r.state === 'failed') settle(env, normalizePrompt(req.prompt));
  if (r.state === 'done') rememberMedia(env, r.mediaIds);        // a later prompt may use this result as its reference
  return r;
}

function statusOf(env: PageEnv, req: StatusReq): StatusReply {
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
    const claimant = req.claimant ?? `${want}|${req.preparedAt}`;
    const m = matchResult(env, { want, before: [...before], claimant, ...(clicked !== undefined ? { submittedAt: clicked } : {}) });
    if (m.kind === 'done') return { state: 'done', mediaIds: m.ids };
    if (m.kind === 'failed') return failed(m.message);
    if (m.kind === 'generating') return { state: 'generating', ...(clicked ? { since: clicked } : {}) };
  }
  if (clicked) {
    const old = new Set(mine?.toasts ?? []);
    const toast = toastTexts(doc).find(t => FAILURE_TEXT.test(t) && !old.has(t));
    if (toast && env.now() - clicked > 1500) return failed(toast);
    // Flow empties the box when it takes a prompt. Still our text, no row for it and no error after a while ⇒ the press was
    // not taken (e.g. Enter while Flow was busy): the prompt waits for the user again. Nothing was generated, so no duplicate.
    if (mine && editorText(env) === want && env.now() - clicked > UNCONFIRMED_PRESS_MS) {
      const { clickedAt: _c, ...rest } = mine;
      void _c;
      env.memory.set(rest);
      refreshHint(env);
      return { state: 'waiting_user' };
    }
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
  if (!isMediaId(mediaId)) throw new PageError('REFUSED', 'Invalid media id.');
  const el = mediaElement(doc, mediaId);
  if (!el) throw new PageError('NOT_FOUND', 'The result is not visible in the Flow tab. Scroll it into view and retry downloads.');
  return el;
}

/** The result's element, scrolled into the page first if Flow's virtualised list does not hold it right now. */
async function revealMedia(env: PageEnv, mediaId: string): Promise<Element> {
  if (isMediaId(mediaId)) await revealRows(env, () => mediaElement(env.doc, mediaId) !== undefined, { keep: true });
  return mediaEl(env.doc, mediaId);
}

export async function download(env: PageEnv, mediaId: string): Promise<{ clicked: true }> {
  const el = await revealMedia(env, mediaId);
  const row = rowOf(el);
  if (!row) throw new PageError('UI_CHANGED', missingMessage('row', 'around this result'));
  const btn = requireEl<HTMLButtonElement>(row, 'download', 'for this result');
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
  const el = mediaElement(doc, mediaId);
  const img = (el?.tagName === 'IMG' ? el : el?.querySelector('img')) as HTMLImageElement | null | undefined;
  const src = img?.getAttribute('src') ?? '';
  return src.startsWith(`${FLOW_ORIGIN}/`) ? src : undefined;
}

/** The preview image Flow already displays (WebP, full pixel size, recompressed). Used when the original cannot be read. */
export async function preview(env: PageEnv, mediaId: string): Promise<BytesReply> {
  const el = await revealMedia(env, mediaId);
  const img = (el.tagName === 'IMG' ? el : el.querySelector('img')) as HTMLImageElement | null;
  const src = img?.getAttribute('src') ?? '';
  if (!src.startsWith(`${FLOW_ORIGIN}/`)) throw new PageError('REFUSED', 'The preview is not served by Flow.');
  return bytesOf(env, src, 'image/webp');
}

// ───────────── the "your turn" hint ─────────────

export const HINT_ID = 'fbq-ready-hint';
export type HintNotice = 'duplicate' | 'busy' | 'not_ready';

/** The hint text for the current state (exported for tests). */
export function hintText(label: string, mode: SubmitMode, focused: boolean, notice?: HintNotice, agent = false): string {
  if (notice === 'busy') return `Flow Batch Queue: wait, the previous image is still generating. ${label} is next.`;
  if (notice === 'duplicate') return `Flow Batch Queue: ${label} was already sent to Flow.`;
  if (notice === 'not_ready') return `Flow Batch Queue: Flow is not ready yet (close any dialog), then press ${mode === 'enter' ? 'Enter' : 'Generate'} again.`;
  if (mode !== 'enter') return `Flow Batch Queue: ${label} is ready. Press Generate.`;
  if (agent) {
    return focused
      ? `Flow Batch Queue: ${label} is ready. Press Enter ⏎ (or the send arrow) to send it to Flow Agent.`
      : `Flow Batch Queue: ${label} is ready. Click here (or the Agent box), then press Enter ⏎ to send it.`;
  }
  return focused
    ? `Flow Batch Queue: ${label} is ready. Press Enter ⏎ to generate.`
    : `Flow Batch Queue: ${label} is ready. Click here (or the prompt box), then press Enter ⏎.`;
}

/** Show, update or remove the "your turn" hint from what the page holds now. A notice stays until the next refresh. */
export function refreshHint(env: PageEnv, notice?: HintNotice): void {
  const doc = env.doc;
  const ag = agentWaiting(env);
  const mine = env.memory.get();
  let label: string; let mode: SubmitMode; let waiting: boolean; let agent = false;
  if (ag) { label = agentLabel(ag); mode = 'enter'; waiting = true; agent = true; }
  else if (!mine && notice) { label = 'This Flow Agent batch'; mode = 'enter'; waiting = false; agent = true; }
  else {
    waiting = !!mine && !mine.clickedAt && editorText(env) === normalizePrompt(mine.prompt);
    if (!mine || (!waiting && notice !== 'duplicate')) { hideReady(doc); return; }
    mode = mine.mode ?? 'click';
    label = mine.label ?? 'the next prompt';
  }
  const focused = editorFocused(doc);
  ensureStyle(doc);
  const gen = query(doc, 'generate');
  const box = findEditor(doc)?.closest(anyOf('editorHost')) ?? findEditor(doc);
  if (waiting) gen?.setAttribute('data-fbq-ready', '1'); else gen?.removeAttribute('data-fbq-ready');
  if (waiting && mode === 'enter') box?.setAttribute('data-fbq-box', focused ? 'focus' : 'blur'); else box?.removeAttribute('data-fbq-box');
  let hint = doc.getElementById(HINT_ID);
  if (!hint) {
    hint = doc.createElement('div');
    hint.id = HINT_ID;
    hint.setAttribute('role', 'status');
    hint.setAttribute('aria-live', 'polite');
    hint.addEventListener('click', () => { focusPrompt(env); });
    doc.body.appendChild(hint);
  }
  hint.dataset.mode = mode;
  hint.dataset.state = notice ?? (mode === 'enter' && !focused ? 'blur' : 'ready');
  hint.textContent = hintText(label, mode, focused, notice, agent);
}

function ensureStyle(doc: Document): void {
  if (doc.getElementById('fbq-style')) return;
  const st = doc.createElement('style');
  st.id = 'fbq-style';
  st.textContent = `button[data-fbq-ready]{outline:3px solid #22c55e!important;outline-offset:3px;border-radius:50%}
[data-fbq-box]{outline:2px solid #22c55e!important;outline-offset:4px;border-radius:8px}
[data-fbq-box="focus"]{animation:fbq-pulse 1.6s ease-in-out infinite}
[data-fbq-box="blur"]{outline-color:#f59e0b!important}
@keyframes fbq-pulse{50%{outline-color:#86efac}}
@media (prefers-reduced-motion:reduce){[data-fbq-box="focus"]{animation:none}}
#${HINT_ID}{position:fixed;left:50%;bottom:84px;transform:translateX(-50%);z-index:2147483646;background:#14532d;color:#fff;
font:600 13px/1.3 system-ui,sans-serif;padding:8px 14px;border-radius:10px;box-shadow:0 4px 16px #0006;pointer-events:none}
#${HINT_ID}[data-mode="enter"]{pointer-events:auto;cursor:pointer}
#${HINT_ID}[data-state="blur"],#${HINT_ID}[data-state="not_ready"]{background:#78350f}
#${HINT_ID}[data-state="busy"],#${HINT_ID}[data-state="duplicate"]{background:#1e3a8a}`;
  doc.head.appendChild(st);
}

export function hideReady(doc: Document): void {
  query(doc, 'generate')?.removeAttribute('data-fbq-ready');
  doc.querySelector('[data-fbq-box]')?.removeAttribute('data-fbq-box');
  doc.getElementById(HINT_ID)?.remove();
}

// ───────────── dispatcher ─────────────

export async function handle(env: PageEnv, req: CsRequest): Promise<CsReply> {
  try {
    switch (req.op) {
      case 'ping': return { ok: true, data: ping(env) };
      case 'prepare': return { ok: true, data: await prepare(env, req) };
      case 'focus': return { ok: true, data: focusPrompt(env) };
      case 'status': return { ok: true, data: status(env, req) };
      case 'clear': return { ok: true, data: clear(env, req.prompt) };
      case 'download': return { ok: true, data: await download(env, req.mediaId) };
      case 'fetchBlob': return { ok: true, data: await fetchBlob(env, req.url, req.mediaId) };
      case 'preview': return { ok: true, data: await preview(env, req.mediaId) };
      case 'agentEnqueue': return { ok: true, data: await serialized(env, () => agentEnqueue(env, req)) };
      case 'agentStatus': return { ok: true, data: await serialized(env, () => agentStatus(env, req)) };
      case 'agentCancel': return { ok: true, data: await serialized(env, () => agentCancel(env, req)) };
      case 'findAssets': return { ok: true, data: await serialized(env, () => findAssets(env, req.names)) };
      case 'uploadAsset': return { ok: true, data: await serialized(env, () => uploadAsset(env, req)) };
    }
  } catch (e) {
    if (e instanceof PageError) return { ok: false, code: e.code, message: e.message };
    return { ok: false, code: 'UI_CHANGED', message: e instanceof Error ? e.message : String(e) };
  }
}
