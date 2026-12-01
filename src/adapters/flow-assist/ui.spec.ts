// @vitest-environment happy-dom
/**
 * The Flow UI detection layer (ui.ts) on Flow's recorded structure (docs/g1-route-b-spike.md, live fixtures): priority order,
 * the fallbacks for observed markup changes, and the messages when an element cannot be found.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  FLOW_UI, PageError, anyOf, containsResults, mediaElement, mediaIds, missingEssentials, missingMessage, query, queryAll, requireEl, resultRows,
  rowOf, type UiKey,
} from './ui';
import { PageError as PageErrorFromPage, SEL, findEditor, matchResult, promptOfRow, type PageEnv } from './page';
import { agentRowHtml, agent20Id } from './fixtures/agent-validation-20';

const A = agent20Id('56bdb83c');
const B = agent20Id('14954dfe');

/** Two live-structured result rows (fixture markup copied from the live page) plus Flow's prompt box. */
function livePage(): void {
  document.body.innerHTML = `<div class="scroller">${agentRowHtml(B, 'A white swan on a calm green lake, photograph.')}${agentRowHtml(A, 'A red fire truck parked on a quiet street, photograph.')}</div>
    <flow-prompt-box><flow-rich-text-editor><div role="textbox" contenteditable="true" aria-label="What do you want to create?" class="ProseMirror"></div></flow-rich-text-editor>
    <button aria-label="Settings trigger"></button><button aria-label="Start generation" disabled>arrow_forward</button></flow-prompt-box>`;
  for (const img of document.querySelectorAll('img')) {
    Object.defineProperty(img, 'complete', { value: true });
    Object.defineProperty(img, 'naturalWidth', { value: 1024 });
  }
}

function env(): PageEnv {
  const kv = new Map<string, unknown>();
  return {
    doc: document, href: () => 'https://flow.google.com/project/06f4fa5f-fd70-40cb-ab59-743fad3faea2', now: () => 1_000_000, sleep: async () => undefined,
    insertText: () => undefined, clearText: () => undefined, memory: { get: () => undefined, set: () => undefined },
    fetchBytes: async () => ({ buf: new ArrayBuffer(0), type: '' }),
    kv: { get: k => kv.get(k), set: (k, v) => { kv.set(k, v); } },
  };
}

describe('Flow UI detection layer', () => {
  beforeEach(livePage);

  it('every element has a name and at least one selector; SEL stays the "any of" view of the same table', () => {
    for (const [k, t] of Object.entries(FLOW_UI)) {
      expect(t.what, k).toBeTruthy();
      expect(t.selectors.length, k).toBeGreaterThan(0);
    }
    expect(SEL.generate).toBe('button[aria-label="Start generation"]');
    expect(SEL.agentSettings).toBe(anyOf('agentMarker'));
    expect(PageErrorFromPage).toBe(PageError);                        // page.ts re-exports the same class
  });

  it('the current live structure: editor, Generate, rows newest first, media ids, row prompts; nothing missing', () => {
    expect(findEditor(document)?.getAttribute('aria-label')).toBe('What do you want to create?');
    expect(query(document, 'generate')).toBeDefined();
    expect(resultRows(document).map(r => promptOfRow(r))).toEqual(['A white swan on a calm green lake, photograph.', 'A red fire truck parked on a quiet street, photograph.']);
    expect(mediaIds(document)).toEqual([B, A]);
    expect(missingEssentials(document)).toEqual([]);
  });

  it('fallbacks are alternatives in priority order, not additions', () => {
    const d = document.createElement('div');
    d.innerHTML = '<span role="radio">a</span><button role="radio">b</button>';
    document.body.append(d);
    expect(queryAll(document, 'toggle').map(e => e.textContent)).toEqual(['b']);          // button[role=radio] wins
    d.querySelector('button')!.remove();
    expect(queryAll(document, 'toggle').map(e => e.textContent)).toEqual(['a']);          // then any [role=radio]
    d.innerHTML = '<div role="option">Nano Banana 2.1</div>';
    expect(query(document, 'modelOption')?.textContent).toBe('Nano Banana 2.1');          // a listbox instead of a menu
  });

  it('the prompt box is still found when it loses role="textbox" (Flow\'s editor tag, then ProseMirror)', () => {
    const ed = document.querySelector('.ProseMirror')!;
    ed.removeAttribute('role');
    expect(findEditor(document)).toBe(ed);
    ed.closest('flow-rich-text-editor')!.replaceWith(ed);              // wrapper tag gone too
    expect(findEditor(document)).toBe(ed);
    ed.classList.remove('ProseMirror');
    expect(findEditor(document)).toBeUndefined();
    expect(missingEssentials(document)).toEqual(['Flow\'s prompt box']);
  });

  it('rows are still found when ".batch-container" is renamed: the element that holds flow-batch-info', () => {
    for (const r of document.querySelectorAll('.batch-container')) r.className = 'renamed-row';
    const rows = resultRows(document);
    expect(rows.map(r => r.className)).toEqual(['renamed-row', 'renamed-row']);
    expect(rows.map(r => promptOfRow(r))[1]).toBe('A red fire truck parked on a quiet street, photograph.');
    expect(rowOf(mediaElement(document, A)!)).toBe(rows[1]);
    expect(containsResults(document.querySelector('.scroller')!)).toBe(true);
    // the one-to-one matcher keeps working on the fallback rows
    const m = matchResult(env(), { want: 'A red fire truck parked on a quiet street, photograph.', before: [], claimant: 'job-1', exact: true, submittedAt: 1 });
    expect(m).toEqual({ kind: 'done', ids: [A] });
  });

  it('media ids are validated before they go into a selector', () => {
    expect(mediaElement(document, A)).toBeDefined();
    expect(mediaElement(document, '"], body, [x="')).toBeUndefined();
  });

  it('a missing element is reported by name, context and what was looked for', () => {
    document.querySelector('button[aria-label="Start generation"]')!.setAttribute('aria-label', 'Create');
    expect(missingEssentials(document)).toEqual(['Flow\'s Generate button']);
    let e: unknown;
    try { requireEl(document, 'generate', 'next to the prompt box'); } catch (x) { e = x; }
    expect(e).toBeInstanceOf(PageError);
    expect(e).toMatchObject({
      code: 'UI_CHANGED',
      message: 'Flow\'s Generate button was not found next to the prompt box. Flow\'s page may have changed (looked for: button[aria-label="Start generation"]).',
    });
    for (const k of Object.keys(FLOW_UI) as UiKey[]) expect(missingMessage(k)).toMatch(/was not found\. Flow's page may have changed \(looked for: .+\)\.$/);
  });
});
