/**
 * Flow UI detection: the ONE place that knows how Google Flow's page is built (content script side).
 *
 * Every element the extension looks at is listed in FLOW_UI with a human name and its selectors in priority order. The first
 * selector is what the live page used when last checked; later ones are fallbacks, each based on markup actually observed on
 * Flow (docs/g1-route-b-spike.md, the live fixtures in ./fixtures) or on standard ARIA roles. No fallback is a guess at a
 * future layout.
 *
 * Rules:
 *  - prefer ARIA roles/labels, Flow's own component tags (`flow-*`) and data attributes over CSS classes and nesting depth;
 *  - visible text is used only where Flow exposes nothing else (settings toggles, model names) and lives in page.ts;
 *  - a missing element is reported with its name and what was looked for (`requireEl`), never as a bare failure.
 *
 * This module only FINDS elements. What the extension does with them (and that it never presses Generate or the Agent send
 * arrow: the user does) stays in page.ts / agent.ts / content.ts.
 */
import type { PageErrorCode } from './shared';

export class PageError extends Error {
  /** What Flow's page looked like when this happened (see uiSnapshot in ingredients.ts); for the failure report only. */
  diag?: string;
  constructor(readonly code: PageErrorCode, message: string) { super(message); }
}

export interface UiTarget {
  /** Human name used in error messages and diagnostics. */
  what: string;
  /** Priority order: the first selector that matches anything wins. */
  selectors: readonly string[];
}

export const FLOW_UI = {
  /** The prompt box (ProseMirror). Live: `flow-rich-text-editor > div.ProseMirror[role=textbox][contenteditable=true]`. */
  editor: { what: 'Flow\'s prompt box', selectors: ['[role="textbox"][contenteditable="true"]', 'flow-rich-text-editor [contenteditable="true"]', '.ProseMirror[contenteditable="true"]'] },
  /** Flow's wrapper around the prompt box (where the "your turn" outline is drawn). */
  editorHost: { what: 'Flow\'s prompt box wrapper', selectors: ['flow-rich-text-editor'] },
  /** Generate / the Agent send arrow. Only READ (disabled state, the user's own click target); never clicked by the extension. */
  generate: { what: 'Flow\'s Generate button', selectors: ['button[aria-label="Start generation"]'] },
  settings: { what: 'Flow\'s settings button', selectors: ['button[aria-label="Settings trigger"]'] },
  model: { what: 'Flow\'s model menu', selectors: ['button[aria-label="Select model family"]'] },
  /** Model menu entries. Live: `[role=menuitem]`; a listbox is the standard alternative for the same control. */
  modelOption: { what: 'Flow\'s model menu entries', selectors: ['[role="menuitem"]', '[role="option"]'] },
  /** Settings toggles (Image/Video, aspect, x1–x4). Live: Angular Material `button[role=radio]` with aria-checked. */
  toggle: { what: 'Flow\'s settings options', selectors: ['button[role="radio"]', '[role="radio"]'] },
  /** Older layout (2026-11-30): the switch next to Generate. Gone in the panel layout (2026-12-01). */
  agentSwitch: { what: 'Flow Agent switch', selectors: ['button[aria-label="Flow Agent"]'] },
  /** Controls that exist only while the prompt box belongs to Flow Agent (both buttons seen live on 2026-12-01). */
  agentMarker: { what: 'Flow Agent\'s controls', selectors: ['button[aria-label="Agent settings"]', 'button[aria-label="Open session history"]'] },
  /** A result row. Live: `div.batch-container`; fallback: the element holding `flow-batch-info` (see resultRows). */
  row: { what: 'Flow\'s result rows', selectors: ['.batch-container'] },
  /**
   * The element that scrolls the results list. Flow virtualises it (Angular CDK): only about 10 rows exist in the page at a
   * time (live 2026-12-03: 10 of 16 rows), so a result further down is found only after scrolling. Fallback: the nearest
   * scrollable ancestor of a row (see resultsScroller in page.ts).
   */
  resultsScroller: { what: 'Flow\'s results list', selectors: ['.cdk-virtual-scrollable'] },
  /** Per-row info block (prompt, model, date, Download). Flow's own component tag. */
  rowInfo: { what: 'a result row\'s info block', selectors: ['flow-batch-info'] },
  /** The prompt shown on a row, most specific first. */
  rowPrompt: { what: 'a result row\'s prompt', selectors: ['flow-expandable-prompt', 'flow-batch-info'] },
  /** A result tile: `img[data-media-id]` (the id is the result's identity, so there is no other way to find it). */
  media: { what: 'Flow\'s result images', selectors: ['[data-media-id]'] },
  download: { what: 'the result\'s Download button', selectors: ['button[aria-label="Download"]'] },
  dialogs: { what: 'a dialog', selectors: ['[role="dialog"]', '[role="alertdialog"]', 'mat-dialog-container'] },
  toasts: { what: 'Flow\'s messages', selectors: ['mat-snack-bar-container', '[role="alert"]'] },
  // ── reference images ("ingredients"), all seen live on 2026-12-02 in the Flow Agent panel's prompt box ──
  /** The "+" next to the prompt box; opens the asset picker. */
  addIngredients: { what: 'Flow\'s "Add ingredients" button', selectors: ['button[aria-label="Add ingredients to the prompt box"]'] },
  /** The asset picker popover (Flow's own component tag). */
  assetPicker: { what: 'Flow\'s asset picker', selectors: ['flow-add-menu-popover-content'] },
  assetSearch: { what: 'the asset picker\'s search box', selectors: ['input[aria-label="Search assets"]', 'flow-add-menu-popover-content input.search-input'] },
  /** Category tabs (All, Images, Characters, Uploads…): `mat-list-item[role=tab]` with aria-selected. */
  assetTab: { what: 'the asset picker\'s categories', selectors: ['flow-add-menu-popover-content [role="tab"]'] },
  /** One asset: `button.asset-item[role=option]` holding `.asset-title`, `.type-subtitle` ("Image") and the thumbnail. */
  assetItem: { what: 'the asset picker\'s items', selectors: ['flow-add-menu-popover-content [role="option"].asset-item', 'flow-add-menu-popover-content button[role="option"]'] },
  assetList: { what: 'the asset picker\'s list', selectors: ['flow-add-menu-popover-content [role="listbox"]'] },
  /** "Upload media" at the foot of the picker. Pressing it makes Flow add `input[type=file]` to the page and open it. */
  assetUpload: { what: 'the asset picker\'s "Upload media" button', selectors: ['flow-add-menu-popover-content button.sidebar-upload-btn', 'flow-add-menu-popover-content .sidebar-footer button'] },
  /** Flow's own file input (appended to <body>, accept=".png,.jpg,…,.mov", multiple), seen live 2026-12-02. */
  fileInput: { what: 'Flow\'s file input', selectors: ['input[type="file"]'] },
  assetTitle: { what: 'an asset\'s title', selectors: ['.asset-title'] },
  assetType: { what: 'an asset\'s type', selectors: ['.type-subtitle'] },
  /** An attached image above the prompt box; clicking it removes it. Its `img.chip-image` src equals the asset's thumbnail src. */
  ingredientChip: { what: 'an attached image', selectors: ['flow-ingredient-bar button[aria-label="Ingredient"]', 'flow-ingredient-chip button'] },
  /**
   * The older layout's Agent chat. HINT ONLY (its text never proves a result), hence the loose class match; the panel layout
   * is read through the Agent container instead (agent.ts agentPanelText).
   */
  agentChat: { what: 'Flow Agent\'s chat', selectors: ['[class*="agent"]', '[class*="chat"]', '[class*="conversation"]'] },
} as const satisfies Record<string, UiTarget>;

export type UiKey = keyof typeof FLOW_UI;

/** Every selector of `key` as one selector list (matches any of them). For `closest()` and compatibility (SEL). */
export const anyOf = (key: UiKey): string => FLOW_UI[key].selectors.join(', ');

/** The first element for `key`, trying its selectors in priority order. */
export function query<T extends Element = HTMLElement>(root: ParentNode, key: UiKey): T | undefined {
  for (const s of FLOW_UI[key].selectors) {
    const el = root.querySelector<T>(s);
    if (el) return el;
  }
  return undefined;
}

/** All elements of the first selector of `key` that matches anything (fallbacks are alternatives, not additions). */
export function queryAll<T extends Element = HTMLElement>(root: ParentNode, key: UiKey): T[] {
  for (const s of FLOW_UI[key].selectors) {
    const all = root.querySelectorAll<T>(s);
    if (all.length) return [...all];
  }
  return [];
}

/** The message of a UI_CHANGED error for a missing element: what it is, where, and what was looked for. */
export function missingMessage(key: UiKey, context?: string): string {
  const t = FLOW_UI[key];
  return `${t.what} was not found${context ? ` ${context}` : ''}. Flow's page may have changed (looked for: ${t.selectors.join(' | ')}).`;
}

/** `query`, or a UI_CHANGED PageError that names the element. */
export function requireEl<T extends Element = HTMLElement>(root: ParentNode, key: UiKey, context?: string): T {
  const el = query<T>(root, key);
  if (!el) throw new PageError('UI_CHANGED', missingMessage(key, context));
  return el;
}

// ───────────── result rows ─────────────

/**
 * Result rows, newest first (page order). `.batch-container` on the live page; if that class disappears, the parent of each
 * `flow-batch-info` (the row's info block sits directly in the row, next to its image tiles).
 */
export function resultRows(root: ParentNode): Element[] {
  const rows = queryAll<Element>(root, 'row');
  if (rows.length) return rows;
  const out: Element[] = [];
  for (const info of queryAll<Element>(root, 'rowInfo')) {
    const p = info.parentElement;
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

/** Does `el` contain result rows? (Used to stop climbing from the prompt box into the results list.) */
export function containsResults(el: Element): boolean {
  return query(el, 'row') !== undefined || query(el, 'rowInfo') !== undefined;
}

/** The row an element (a result tile) belongs to. */
export function rowOf(el: Element): Element | undefined {
  const r = el.closest(anyOf('row'));
  if (r) return r;
  for (let p = el.parentElement; p; p = p.parentElement) if (query(p, 'rowInfo')) return p;
  return undefined;
}

const MEDIA_ID = /^[0-9a-z-]{8,64}$/i;
export const isMediaId = (id: string): boolean => MEDIA_ID.test(id);

/** The tile of one result (`id` is validated first: it goes into a selector). */
export function mediaElement(root: ParentNode, id: string): Element | undefined {
  return isMediaId(id) ? root.querySelector(`[data-media-id="${id}"]`) ?? undefined : undefined;
}

/** Ids of every result tile on the page now (the "before" snapshot). */
export function mediaIds(root: ParentNode): string[] {
  return queryAll<Element>(root, 'media').map(e => e.getAttribute('data-media-id') ?? '').filter(Boolean);
}

// ───────────── Flow Agent ─────────────

/** The older layout's switch reports "on" through ARIA (or its icon ligature); live it kept aria-pressed="false", see agentModeOn. */
export function agentSwitchOn(sw: Element): boolean {
  return sw.getAttribute('aria-pressed') === 'true' || sw.getAttribute('aria-checked') === 'true' || /spark_on/.test(sw.textContent ?? '');
}

// ───────────── diagnostics ─────────────

/** Elements every supported layout has on a project page; `ping` reports the ones it cannot find. */
const ESSENTIAL: readonly UiKey[] = ['editor', 'generate'];

/** Names of essential elements that are missing right now (empty = the page looks like a supported Flow layout). */
export function missingEssentials(doc: Document): string[] {
  return ESSENTIAL.filter(k => query(doc, k) === undefined).map(k => FLOW_UI[k].what);
}
