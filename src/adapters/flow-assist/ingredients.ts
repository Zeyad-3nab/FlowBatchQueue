/**
 * Reference images ("ingredients" in Flow), page side. Runs in the content script in the user's Flow project tab.
 *
 * Flow attaches reference images to the prompt box through its own "Add ingredients" (+) picker: a popover with a search box,
 * category tabs and a list of the project's assets; clicking an asset attaches it as a chip above the prompt box, and clicking a
 * chip removes it (observed live on 2026-12-02). The extension does exactly that, with ordinary clicks on Flow's visible
 * controls, and checks every chip: a chip's image URL is the same URL as the picked asset's thumbnail (and as the result tile's
 * image for a result of this project), so what is attached is verified, not assumed.
 *
 * Two kinds of reference (shared.ts IngredientRef):
 *  - `name`: the asset in the open project whose TITLE is that name (the user uploads the picture to the project in Flow and
 *    renames it, e.g. "Herodotus"); a title with an image extension ("Herodotus.png") matches too;
 *  - `mediaId`: a result made earlier in this batch; found by its image URL (read from its result tile, or remembered when the
 *    job finished, see rememberMedia).
 *
 * Nothing here uploads files, calls Flow's endpoints, or presses Generate.
 */
import { lookupKeys } from '../../core/prompt/normalize';
import { FAILURE_TEXT, kvGet, kvSet, labelOf, toastTexts, waitFor, type PageEnv } from './page';
import { FLOW_UI, PageError, anyOf, mediaElement, query, queryAll, requireEl } from './ui';
import {
  BAD_NAME_CHARS, UPLOAD_TYPES, ingredientKey, ingredientLabel, mediaKey, normalizePrompt, projectOfUrl,
  type FindAssetsReply, type IngredientRef, type UploadReply,
} from './shared';

const OWNED_KEY = 'ingredients';
const KNOWN_KEY = 'ingredientSrc';
const MEDIA_KEY = 'mediaSrc';
const MEDIA_MAX = 500;
/** Steps of ~100 ms the search results must stay unchanged before they are read. */
const SETTLE_STEPS = 4;
const SETTLE_MAX_STEPS = 40;
/** Scroll steps through the asset list when looking for an earlier result by its image. */
const SCAN_STEPS = 40;

/** Asset types that can be a reference image (not videos, voices or avatars). */
const IMAGE_TYPES = /^(image|character|upload)/i;

const srcOf = (el: Element | null | undefined): string => {
  const img = el?.tagName === 'IMG' ? el : el?.querySelector('img');
  return img?.getAttribute('src') ?? '';
};

/**
 * The images attached to the PROMPT BOX now. Flow draws the same chip element on every result row for the images that result
 * was made with (live 2026-12-03: `flow-batch-info .ingredients-list flow-ingredient-chip button`), and it empties the prompt
 * box's own bar after a send. Those row chips are history: they are not attachments and a click does not remove them.
 */
function promptChips(doc: Document): HTMLButtonElement[] {
  const inResults = `${anyOf('row')}, ${anyOf('rowInfo')}`;
  for (const sel of FLOW_UI.ingredientChip.selectors) {
    const all = [...doc.querySelectorAll<HTMLButtonElement>(sel)].filter(e => !e.closest(inResults));
    if (all.length) return all;
  }
  return [];
}

/** Image URLs of the images attached to the prompt box now, in order. */
export function chipSrcs(doc: Document): string[] {
  return promptChips(doc).map(srcOf).filter(Boolean);
}

export const pickerOpen = (doc: Document): boolean => query(doc, 'assetPicker') !== undefined;

// ───────────── remembering results' image URLs ─────────────

/** Remember the image URLs of finished results, so they can be found in the picker after their tile left the page. */
export function rememberMedia(env: PageEnv, ids: readonly string[]): void {
  const m = { ...(kvGet<Record<string, string>>(env, MEDIA_KEY) ?? {}) };
  let changed = false;
  for (const id of ids) {
    const src = srcOf(mediaElement(env.doc, id));
    if (src && m[mediaKey(id)] !== src) { delete m[mediaKey(id)]; m[mediaKey(id)] = src; changed = true; }
  }
  if (!changed) return;
  const entries = Object.entries(m);
  kvSet(env, MEDIA_KEY, Object.fromEntries(entries.slice(Math.max(0, entries.length - MEDIA_MAX))));
}

export function mediaSrc(env: PageEnv, mediaId: string): string | undefined {
  return srcOf(mediaElement(env.doc, mediaId)) || kvGet<Record<string, string>>(env, MEDIA_KEY)?.[mediaKey(mediaId)] || undefined;
}

// ───────────── the picker ─────────────

async function openPicker(env: PageEnv): Promise<void> {
  const doc = env.doc;
  if (pickerOpen(doc)) return;
  requireEl<HTMLButtonElement>(doc, 'addIngredients', 'next to the prompt box').click();
  if (!await waitFor(env, () => pickerOpen(doc), 3000)) throw new PageError('UI_CHANGED', 'Flow\'s asset picker did not open (after pressing "Add ingredients").');
}

/** Close the picker the way the Escape key does (Flow's overlay listens on the page); the "+" toggles it as a fallback. */
export async function closePicker(env: PageEnv): Promise<void> {
  const doc = env.doc;
  if (!pickerOpen(doc)) return;
  const esc = { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true } as KeyboardEventInit;
  doc.body.dispatchEvent(new KeyboardEvent('keydown', esc));
  if (await waitFor(env, () => !pickerOpen(doc), 1500)) return;
  query<HTMLButtonElement>(doc, 'addIngredients')?.click();
  await waitFor(env, () => !pickerOpen(doc), 1500);
}

/** The "All" category (the picker remembers the last category, e.g. Characters, which would hide images). */
async function showAll(env: PageEnv): Promise<void> {
  const tabs = queryAll(env.doc, 'assetTab');
  const all = tabs.find(t => labelOf(t) === 'All') ?? tabs[0];
  if (!all || all.getAttribute('aria-selected') === 'true') return;
  all.click();
  await waitFor(env, () => all.getAttribute('aria-selected') === 'true', 2000);
}

const items = (doc: Document): HTMLElement[] => queryAll<HTMLElement>(doc, 'assetItem');
const titleOf = (it: Element): string => normalizePrompt(query(it, 'assetTitle')?.textContent ?? labelOf(it));
const typeOf = (it: Element): string => normalizePrompt(query(it, 'assetType')?.textContent ?? '');
const signature = (doc: Document): string => items(doc).map(it => `${titleOf(it)}\u0001${srcOf(it)}`).join('\u0002');

/** Type into the picker's search box, then wait until the list stops changing (Flow filters as you type). */
async function search(env: PageEnv, q: string): Promise<void> {
  const doc = env.doc;
  const inp = requireEl<HTMLInputElement>(doc, 'assetSearch', 'in the asset picker');
  if (inp.value !== q) {
    inp.focus();
    inp.value = q;
    inp.dispatchEvent(new Event('input', { bubbles: true }));
  }
  let last = signature(doc);
  let same = 0;
  for (let i = 0; i < SETTLE_MAX_STEPS && same < SETTLE_STEPS; i++) {
    await env.sleep(100);
    const s = signature(doc);
    if (s === last) same++; else { same = 0; last = s; }
  }
}

const sameName = (title: string, name: string): boolean => {
  const want = new Set(lookupKeys(name));
  return lookupKeys(title).some(k => want.has(k));
};

/** The newest image asset titled `name` in the open project (the list is sorted by "Recent"), with the picker open. */
async function findByName(env: PageEnv, name: string): Promise<HTMLElement | undefined> {
  await showAll(env);
  await search(env, name);
  return items(env.doc).find(it => sameName(titleOf(it), name) && (typeOf(it) === '' || IMAGE_TYPES.test(typeOf(it))));
}

/** The asset showing the image `src` (an earlier result), scrolling through the list, with the picker open. */
async function findBySrc(env: PageEnv, src: string): Promise<HTMLElement | undefined> {
  await showAll(env);
  await search(env, '');
  const list = query<HTMLElement>(env.doc, 'assetList');
  for (let i = 0; i <= SCAN_STEPS; i++) {
    const hit = items(env.doc).find(it => srcOf(it) === src);
    if (hit || !list) return hit;
    const top = list.scrollTop;
    list.scrollTop = top + Math.max(100, Math.floor(list.clientHeight * 0.8));
    await env.sleep(150);
    if (list.scrollTop === top) return items(env.doc).find(it => srcOf(it) === src);   // end of the list
  }
  return undefined;
}

/**
 * What Flow's page looks like right now, in one line, for the report of an attachment that failed (the picker did not open, no
 * image appeared). Read-only. Live 2026-12-07 the same steps worked in one Flow tab and failed in another of the same project,
 * so the failure report carries what was on screen.
 */
export function uiSnapshot(doc: Document, item?: Element): string {
  const cut = (s: string, n: number): string => normalizePrompt(s).slice(0, n);
  const all = [...doc.querySelectorAll('button[aria-label="Ingredient"], flow-ingredient-chip button')];
  const inRows = all.filter(e => e.closest(`${anyOf('row')}, ${anyOf('rowInfo')}`)).length;
  const plus = queryAll<HTMLButtonElement>(doc, 'addIngredients');
  const panes = [...doc.querySelectorAll('.cdk-overlay-pane, [role="menu"], [role="dialog"], [role="alertdialog"]')]
    .map(p => `${p.firstElementChild?.tagName.toLowerCase() ?? p.tagName.toLowerCase()}:"${cut(p.textContent ?? '', 50)}"`);
  const active = doc.activeElement;
  const parts = [
    `focus=${doc.hasFocus?.() ?? '?'}`, `vis=${doc.visibilityState ?? '?'}`, `view=${doc.defaultView?.innerWidth ?? 0}x${doc.defaultView?.innerHeight ?? 0}`,
    `picker=${pickerOpen(doc)}`, `items=${items(doc).length}`, `search="${cut(query<HTMLInputElement>(doc, 'assetSearch')?.value ?? '', 30)}"`,
    `chips=${chipSrcs(doc).length}`, `ingredientButtons=${all.length}(rows ${inRows})`, `bars=${doc.querySelectorAll('flow-ingredient-bar').length}`,
    `plus=${plus.length}${plus[0] ? `(expanded=${plus[0].getAttribute('aria-expanded')},disabled=${plus[0].disabled})` : ''}`,
    `overlays=[${panes.slice(0, 4).join(' | ')}]`, `toasts=[${toastTexts(doc).map(t => cut(t, 60)).slice(0, 3).join(' | ')}]`,
    `active=${active ? active.tagName.toLowerCase() + (active.getAttribute('aria-label') ? `[${cut(active.getAttribute('aria-label') ?? '', 30)}]` : '') : 'none'}`,
    ...(item ? [`item=${item.isConnected ? 'in page' : 'gone'},selected=${item.getAttribute('aria-selected')},class=${cut(item.className, 50)}`] : []),
  ];
  return parts.join('; ').slice(0, 900);
}

// ───────────── attach / detach ─────────────

type Known = Record<string, string>;
const refKey = (r: IngredientRef): string => ingredientKey([r]);

async function attachOne(env: PageEnv, ref: IngredientRef): Promise<string> {
  const doc = env.doc;
  let wantSrc: string | undefined;
  if ('mediaId' in ref) {
    wantSrc = mediaSrc(env, ref.mediaId);
    if (!wantSrc) throw new PageError('NOT_FOUND', `The reference image (${ingredientLabel(ref)}) is not shown in this Flow tab any more. Scroll it into view in Flow and retry.`);
  }
  let picked: Element | undefined;
  try {
    await openPicker(env);
    const item = 'name' in ref ? await findByName(env, ref.name) : await findBySrc(env, wantSrc as string);
    picked = item;
    if (!item) {
      throw new PageError('NOT_FOUND', 'name' in ref
        ? `There is no image named "${ref.name}" in this Flow project. In Flow, upload the picture to this project and rename it "${ref.name}".`
        : `The reference image (${ingredientLabel(ref)}) was not found in Flow's asset picker.`);
    }
    const src = srcOf(item);
    const n = chipSrcs(doc).length;
    item.click();
    if (!await waitFor(env, () => chipSrcs(doc).length > n, 4000)) {
      throw new PageError('UI_CHANGED', `Flow did not attach the reference image ${ingredientLabel(ref)} (no new image appeared above the prompt box).`);
    }
    const got = chipSrcs(doc)[chipSrcs(doc).length - 1];
    if (src && got !== src) throw new PageError('UI_CHANGED', `Flow attached a different image than ${ingredientLabel(ref)}.`);
    return got ?? src;
  } catch (e) {
    if (e instanceof PageError && e.code === 'UI_CHANGED') e.diag = uiSnapshot(doc, picked);   // before the picker is closed
    throw e;
  } finally {
    // Flow closes the picker when an item is clicked (its search text stays; every search here sets its own text first).
    if (pickerOpen(doc)) await search(env, '').catch(() => undefined);
    await closePicker(env);
  }
}

async function removeChip(env: PageEnv, src: string): Promise<void> {
  const doc = env.doc;
  const chip = promptChips(doc).find(c => srcOf(c) === src);
  if (!chip) return;
  const n = chipSrcs(doc).length;
  chip.click();
  if (!await waitFor(env, () => chipSrcs(doc).length < n, 3000)) throw new PageError('UI_CHANGED', 'An attached image could not be removed from Flow\'s prompt box.');
}

/**
 * Make the images attached to the prompt box exactly `refs` (none for a prompt without references).
 *  - Images the USER attached are never removed: the prompt waits (BUSY) until they are gone, so nobody's picture is sent by mistake.
 *  - Images the extension attached earlier are kept when they are the ones wanted, else removed.
 * Returns the attached images' URLs.
 */
export async function setIngredients(env: PageEnv, refs: readonly IngredientRef[]): Promise<string[]> {
  const doc = env.doc;
  const owned = new Set(kvGet<string[]>(env, OWNED_KEY) ?? []);
  const current = chipSrcs(doc);
  if (current.some(s => !owned.has(s))) {
    throw new PageError('BUSY', 'Flow\'s prompt box has images attached that the extension did not add. Remove them (click each image) to continue.');
  }
  const known = kvGet<Known>(env, KNOWN_KEY) ?? {};
  const wanted = refs.map(r => known[refKey(r)]);
  if (wanted.every((s): s is string => !!s) && wanted.length === current.length && wanted.every(s => current.includes(s))) return current;

  // Images of ours that are among the wanted ones stay where they are: a retry after a failed attachment must not take
  // them off and put them on again (2026-12-07: every poll removed everything and pressed "+" again, without end).
  const keep = new Set(wanted.filter((s): s is string => !!s && current.includes(s)));
  for (const s of current) if (!keep.has(s)) await removeChip(env, s);
  kvSet(env, OWNED_KEY, [...keep]);
  const out: string[] = [];
  for (const r of refs) {
    const have = known[refKey(r)];
    if (have && keep.has(have) && !out.includes(have)) { out.push(have); continue; }
    const src = await attachOne(env, r);
    out.push(src);
    kvSet(env, OWNED_KEY, [...new Set([...keep, ...out])]);
    kvSet(env, KNOWN_KEY, { ...(kvGet<Known>(env, KNOWN_KEY) ?? {}), [refKey(r)]: src });
  }
  if (chipSrcs(doc).length !== refs.length) throw new PageError('UI_CHANGED', `Flow shows ${chipSrcs(doc).length} attached images; ${refs.length} were expected.`);
  return out;
}

/** Are exactly these images (by URL) attached right now? */
export function ingredientsShowing(doc: Document, srcs: readonly string[]): boolean {
  const cur = chipSrcs(doc);
  return cur.length === srcs.length && srcs.every(s => cur.includes(s));
}

// ───────────── uploading a reference image into the project ─────────────

/** How long an upload may take to show up in the project (polls of ~0.5 s plus the search settling). */
const UPLOAD_ROUNDS = 120;

const fileInputs = (doc: Document): HTMLInputElement[] => queryAll<HTMLInputElement>(doc, 'fileInput');

function defaultSetFiles(input: HTMLInputElement, files: File[]): void {
  const dt = new DataTransfer();
  for (const f of files) dt.items.add(f);
  input.files = dt.files;
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

/**
 * Upload an image into the open Flow project the way a person does: "+" → "Upload media" → Flow's own file input gets the file
 * `<name>.<ext>`. Flow uploads it with its own code (and its own checks) and titles it by the file name, so `@name` finds it.
 * Live 2026-12-02: the upload showed up in the picker (Uploads and All) within ~1 s and stayed after a reload.
 * The system file dialog never opens: the "Upload media" press is a script click, which Chrome does not allow to open a file
 * dialog unless the user has just interacted with the tab (we wait until they have not).
 */
export async function uploadAsset(env: PageEnv, req: { name: string; mime: string; base64: string; replace?: boolean }): Promise<UploadReply> {
  const doc = env.doc;
  const project = projectOfUrl(env.href());
  if (!project) throw new PageError('NO_SESSION', 'Open a Google Flow project (signed in) in this tab.');
  const name = normalizePrompt(req.name);
  if (!name || BAD_NAME_CHARS.test(name)) throw new PageError('REFUSED', `"${req.name}" cannot be used as a name (no \\ / : * ? " < > | # @ [ ]).`);
  const ext = UPLOAD_TYPES[req.mime];
  if (!ext) throw new PageError('REFUSED', 'Flow takes PNG, JPEG, WebP, GIF or HEIC images.');

  await openPicker(env);
  try {
    const existing = await findByName(env, name);
    if (existing && !req.replace) return { status: 'exists', title: titleOf(existing), project };
    const known = new Set(items(doc).map(srcOf));
    const toasts = new Set(toastTexts(doc));
    await waitFor(env, () => !(env.userActive?.() ?? false), 6000);
    const inputsBefore = new Set(fileInputs(doc));
    const btn = query<HTMLButtonElement>(doc, 'assetUpload')
      ?? queryAll<HTMLButtonElement>(doc, 'assetPicker').flatMap(p => [...p.querySelectorAll<HTMLButtonElement>('button')]).find(b => /upload media/i.test(labelOf(b)));
    if (!btn) throw new PageError('UI_CHANGED', 'Flow\'s asset picker has no "Upload media" button.');
    btn.click();
    await waitFor(env, () => fileInputs(doc).some(i => !inputsBefore.has(i)), 3000);
    const fileEl = fileInputs(doc).filter(i => !inputsBefore.has(i)).pop() ?? fileInputs(doc).pop();
    if (!fileEl) throw new PageError('UI_CHANGED', 'Flow did not offer a file input after "Upload media" was pressed.');
    const bytes = base64ToBytes(req.base64);
    const file = new File([bytes.buffer as ArrayBuffer], `${name}.${ext}`, { type: req.mime });
    (env.setFiles ?? defaultSetFiles)(fileEl, [file]);
    fileEl.dispatchEvent(new Event('input', { bubbles: true }));
    fileEl.dispatchEvent(new Event('change', { bubbles: true }));

    for (let round = 0; round < UPLOAD_ROUNDS; round++) {
      const failure = toastTexts(doc).find(t => !toasts.has(t) && FAILURE_TEXT.test(t));
      if (failure) throw new PageError('REFUSED', `Flow did not take the upload: ${failure.slice(0, 160)}`);
      if (!pickerOpen(doc)) await openPicker(env);
      await showAll(env);
      await search(env, name);
      const hit = items(doc).find(it => sameName(titleOf(it), name) && !known.has(srcOf(it)) && srcOf(it).startsWith('https://'));
      if (hit) return { status: 'uploaded', title: titleOf(hit), project };
      await env.sleep(500);
    }
    throw new PageError('UI_CHANGED', `The upload of "${name}" did not appear in the Flow project. Check Flow's Uploads; if it is there, it can be used as @${name}.`);
  } finally {
    if (pickerOpen(doc)) await search(env, '').catch(() => undefined);
    await closePicker(env);
  }
}

// ───────────── checking names before a batch starts ─────────────

export async function findAssets(env: PageEnv, names: readonly string[]): Promise<FindAssetsReply> {
  const found: string[] = [];
  const missing: string[] = [];
  if (!names.length) return { found, missing };
  await openPicker(env);
  try {
    for (const name of names) ((await findByName(env, name)) ? found : missing).push(name);
  } finally {
    await search(env, '').catch(() => undefined);
    await closePicker(env);
  }
  return { found, missing };
}
