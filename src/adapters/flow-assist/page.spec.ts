// @vitest-environment happy-dom
/**
 * Page logic against a model of Flow's DOM (structure, labels and behaviour recorded in docs/g1-route-b-spike.md):
 * ProseMirror prompt box, "Settings trigger" panel of Material radio toggles, "Select model family" menu, "Flow Agent"
 * switch, "Start generation" (ignores untrusted clicks, like the real page), and `.batch-container` result rows.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  blockingOverlay, labelOf, clear, download, fetchBlob, handle, ping, prepare, preview, promptMatches, recordUserSubmit, status,
  gateUserSubmit, focusPrompt, editorFocused, hintText, refreshHint, INFLIGHT_MAX_MS, UNCONFIRMED_PRESS_MS, type PageEnv, type Prepared,
  matchResult, promptOfRow, readClaims, claimedBy, releaseClaims,
} from './page';
import { AGENT20_PROMPTS, AGENT20_ROWS, agent20Id, agentRowHtml } from './fixtures/agent-validation-20';

const PROJECT = '06f4fa5f-fd70-40cb-ab59-743fad3faea2';
const OLD = '2eeba0ee-cfa6-447e-9b81-68bfc84d34f8';

interface Fixture { env: PageEnv; generateClicks: { trusted: number; untrusted: number }; downloads: string[]; mem: { v?: Prepared }; now: { t: number } }

const ICON: Record<string, string> = { Image: 'image', Video: 'videocam', '16:9': 'crop_16_9', '4:3': 'crop_landscape', '1:1': 'crop_square', '3:4': 'crop_portrait', '9:16': 'crop_9_16' };

function radioGroup(labels: string[], checked: string, onPick?: (l: string) => void): HTMLElement {
  const g = document.createElement('div');
  for (const l of labels) {
    const b = document.createElement('button');
    b.setAttribute('role', 'radio');
    b.innerHTML = `<mat-icon>${ICON[l] ?? 'icon'}</mat-icon><span>${l}</span>`;
    b.setAttribute('aria-checked', String(l === checked));
    b.addEventListener('click', () => { for (const x of g.children) x.setAttribute('aria-checked', String(x === b)); onPick?.(l); });
    g.appendChild(b);
  }
  return g;
}

function buildFlow(o: { model?: string; agentOn?: boolean; models?: string[] } = {}): Fixture {
  document.body.innerHTML = `
    <div class="scroller">
      <div class="batch-container">
        <flow-grid-tile-container role="group"><flow-image-tile><img data-media-id="${OLD}" src="https://flow.google.com/asb/old"></flow-image-tile></flow-grid-tile-container>
        <flow-batch-info><button aria-label="Download">download</button><flow-expandable-prompt>an older image</flow-expandable-prompt></flow-batch-info>
      </div>
    </div>
    <flow-prompt-box>
      <div role="textbox" contenteditable="true" aria-label="What do you want to create?" class="ProseMirror"></div>
      <button aria-label="Settings trigger"></button>
      <button aria-label="Flow Agent">${o.agentOn ? 'spark_on' : 'spark_off'}</button>
      <button aria-label="Start generation" disabled>arrow_forward</button>
    </flow-prompt-box>`;
  const s = { kind: 'Image', aspect: '16:9', count: 'x2', model: o.model ?? 'Nano Banana Pro', panel: undefined as HTMLElement | undefined };
  const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="Settings trigger"]')!;
  const gen = document.querySelector<HTMLButtonElement>('button[aria-label="Start generation"]')!;
  const editor = document.querySelector<HTMLElement>('.ProseMirror')!;
  const agent = document.querySelector<HTMLButtonElement>('button[aria-label="Flow Agent"]')!;
  const paint = () => { trigger.textContent = `🍌 ${s.model} crop ${s.count}`; gen.disabled = (editor.textContent ?? '').trim() === ''; };
  paint();
  agent.addEventListener('click', () => { agent.textContent = agent.textContent === 'spark_on' ? 'spark_off' : 'spark_on'; });
  trigger.addEventListener('click', () => {
    if (s.panel) { s.panel.remove(); s.panel = undefined; return; }
    const p = document.createElement('div');
    p.className = 'cdk-overlay-pane';
    p.append(radioGroup(['Image', 'Video'], s.kind, l => { s.kind = l; }));
    p.append(radioGroup(['16:9', '4:3', '1:1', '3:4', '9:16'], s.aspect, l => { s.aspect = l; }));
    const mb = document.createElement('button');
    mb.setAttribute('aria-label', 'Select model family');
    mb.innerHTML = `<span>🍌 ${s.model}</span><mat-icon>arrow_drop_down</mat-icon>`;
    mb.addEventListener('click', () => {
      const menu = document.createElement('div');
      menu.setAttribute('role', 'menu');
      for (const m of o.models ?? ['Nano Banana Pro', 'Nano Banana 2 Lite', 'Nano Banana 2.1']) {
        const it = document.createElement('button');
        it.setAttribute('role', 'menuitem');
        it.textContent = `🍌 ${m}`;
        it.addEventListener('click', () => { s.model = m; mb.innerHTML = `<span>🍌 ${m}</span><mat-icon>arrow_drop_down</mat-icon>`; menu.remove(); paint(); });
        menu.append(it);
      }
      document.body.append(menu);
    });
    p.append(mb);
    p.append(radioGroup(['Low', 'Medium', 'High'], 'High'));
    p.append(radioGroup(['x1', 'x2', 'x3', 'x4'], s.count, l => { s.count = l; paint(); }));
    document.body.append(p);
    s.panel = p;
  });
  const generateClicks = { trusted: 0, untrusted: 0 };
  gen.addEventListener('click', e => { if (e.isTrusted) generateClicks.trusted++; else generateClicks.untrusted++; });
  const downloads: string[] = [];
  document.querySelectorAll('button[aria-label="Download"]').forEach(b => b.addEventListener('click', () => downloads.push(b.closest('.batch-container')?.querySelector('[data-media-id]')?.getAttribute('data-media-id') ?? '?')));
  const mem: { v?: Prepared } = {};
  const now = { t: 1_000_000 };
  const env: PageEnv = {
    doc: document,
    href: () => `https://flow.google.com/project/${PROJECT}`,
    now: () => now.t,
    sleep: async () => { now.t += 100; },
    insertText: (el, text) => { el.textContent = text; paint(); },
    clearText: el => { el.textContent = ''; paint(); },
    memory: { get: () => mem.v, set: p => { mem.v = p; } },
    fetchBytes: async url => {
      const bytes = url.startsWith('blob:') ? [0xff, 0xd8, 0xff, 0xe0, 1, 2] : [...'RIFF\0\0\0\0WEBPVP8 '].map(c => c.charCodeAt(0));
      return { buf: new Uint8Array(bytes).buffer, type: '' };
    },
  };
  return { env, generateClicks, downloads, mem, now };
}

function addResultRow(prompt: string, id: string, o: { loaded?: boolean; withMedia?: boolean; extra?: string } = {}): HTMLElement {
  const row = document.createElement('div');
  row.className = 'batch-container';
  if (o.withMedia !== false) {
    const img = document.createElement('img');
    img.setAttribute('data-media-id', id);
    img.setAttribute('src', 'https://flow.google.com/asb/new');
    Object.defineProperty(img, 'complete', { value: o.loaded !== false });
    Object.defineProperty(img, 'naturalWidth', { value: o.loaded === false ? 0 : 1024 });
    row.append(img);
  }
  const info = document.createElement('flow-batch-info');
  info.innerHTML = `<button aria-label="Download">download</button><flow-expandable-prompt>${prompt}</flow-expandable-prompt>${o.extra ?? ''}`;
  row.append(info);
  document.querySelector('.scroller')!.prepend(row);
  return row;
}

const REQ = { prompt: 'a red apple on a white table', modelLabel: 'Nano Banana 2.1', aspect: '1:1', jobLabel: 'prompt 1' };
const text = () => document.querySelector('.ProseMirror')!.textContent;
const checked = () => [...document.querySelectorAll('button[role="radio"][aria-checked="true"]')].map(b => b.querySelector('span')?.textContent);

describe('Flow page logic (fake Flow DOM)', () => {
  let f: Fixture;
  beforeEach(() => { f = buildFlow(); });

  it('ping: project, ready, no overlay, not busy', () => {
    expect(ping(f.env)).toEqual({ project: PROJECT, ready: true, busy: false });
  });

  it('ping reports a blocking dialog but not the settings panel', () => {
    document.querySelector<HTMLButtonElement>('button[aria-label="Settings trigger"]')!.click();
    document.querySelector('.cdk-overlay-pane')!.setAttribute('role', 'dialog');
    expect(blockingOverlay(document)).toBeUndefined();
    const d = document.createElement('div');
    d.setAttribute('role', 'dialog');
    d.textContent = 'A faster, easier-to-reach Flow Agent';
    document.body.append(d);
    expect(ping(f.env).overlay).toMatch(/Flow Agent/);
  });

  it('prepare: picks Image, aspect, x1 and the model, fills the prompt, closes the panel, never presses Generate', async () => {
    const r = await prepare(f.env, REQ);
    expect(r.project).toBe(PROJECT);
    expect(r.before).toEqual([OLD]);
    expect(text()).toBe(REQ.prompt);
    expect(document.querySelector('button[aria-label="Settings trigger"]')!.textContent).toContain('Nano Banana 2.1');
    expect(document.querySelector('button[aria-label="Settings trigger"]')!.textContent).toContain('x1');
    expect(document.querySelector('.cdk-overlay-pane')).toBeNull();               // panel closed again
    expect(document.querySelector<HTMLButtonElement>('button[aria-label="Start generation"]')!.disabled).toBe(false);
    expect(document.querySelector('[data-fbq-ready]')).not.toBeNull();
    expect(document.getElementById('fbq-ready-hint')?.textContent).toMatch(/prompt 1 is ready/);
    expect(f.mem.v).toEqual({ prompt: REQ.prompt, at: f.now.t, toasts: [], label: 'prompt 1' });
    expect(f.generateClicks).toEqual({ trusted: 0, untrusted: 0 });
  });

  it('prepare applies the chosen aspect (re-opening the panel shows it checked)', async () => {
    await prepare(f.env, { ...REQ, aspect: '9:16' });
    document.querySelector<HTMLButtonElement>('button[aria-label="Settings trigger"]')!.click();
    expect(checked()).toEqual(['Image', '9:16', 'High', 'x1']);
  });

  it('prepare switches Flow Agent off', async () => {
    f = buildFlow({ agentOn: true });
    await prepare(f.env, REQ);
    expect(document.querySelector('button[aria-label="Flow Agent"]')!.textContent).toBe('spark_off');
  });

  it('prepare refuses a prompt box with the user\'s own text (BUSY) but replaces its own unclicked leftover', async () => {
    f.env.insertText(document.querySelector<HTMLElement>('.ProseMirror')!, 'my own draft');
    await expect(prepare(f.env, REQ)).rejects.toMatchObject({ code: 'BUSY' });
    expect(text()).toBe('my own draft');
    f.env.clearText(document.querySelector<HTMLElement>('.ProseMirror')!);
    await prepare(f.env, { ...REQ, prompt: 'previous job' });
    await prepare(f.env, REQ);
    expect(text()).toBe(REQ.prompt);
  });

  it('prepare is idempotent for the same prompt', async () => {
    await prepare(f.env, REQ);
    await prepare(f.env, REQ);
    expect(text()).toBe(REQ.prompt);
  });

  it('prepare fails with NO_SESSION under a dialog and UI_CHANGED for an unknown model', async () => {
    const d = document.createElement('mat-dialog-container');
    d.textContent = 'Changelog';
    document.body.append(d);
    await expect(prepare(f.env, REQ)).rejects.toMatchObject({ code: 'NO_SESSION' });
    d.remove();
    f = buildFlow({ models: ['Nano Banana Pro'] });
    await expect(prepare(f.env, REQ)).rejects.toMatchObject({ code: 'UI_CHANGED' });
  });

  it('prepare without a project page or editor ⇒ NO_SESSION', async () => {
    document.querySelector('.ProseMirror')!.remove();
    await expect(prepare(f.env, REQ)).rejects.toMatchObject({ code: 'NO_SESSION' });
  });

  it('status: waiting_user → (user presses Generate) generating → done', async () => {
    const p = await prepare(f.env, REQ);
    const q = { prompt: REQ.prompt, before: p.before, preparedAt: p.preparedAt };
    expect(status(f.env, q)).toEqual({ state: 'waiting_user' });
    expect(recordUserSubmit(f.env)).toBe(true);
    expect(document.getElementById('fbq-ready-hint')).toBeNull();
    f.env.clearText(document.querySelector<HTMLElement>('.ProseMirror')!);           // Flow empties the box
    expect(status(f.env, q)).toMatchObject({ state: 'generating' });
    addResultRow(REQ.prompt, 'feedbeef-0000-4000-8000-000000000001', { loaded: false });
    expect(status(f.env, q)).toMatchObject({ state: 'generating' });
    document.querySelector('.batch-container')!.remove();
    addResultRow('a red apple on a whi...', 'feedbeef-0000-4000-8000-000000000001');
    expect(status(f.env, q)).toEqual({ state: 'done', mediaIds: ['feedbeef-0000-4000-8000-000000000001'] });
  });

  it('status ignores rows of other prompts and rows that existed before', async () => {
    const p = await prepare(f.env, { ...REQ, prompt: 'an older image' });
    recordUserSubmit(f.env);
    f.env.clearText(document.querySelector<HTMLElement>('.ProseMirror')!);
    addResultRow('a different prompt', 'cafecafe-0000-4000-8000-000000000002');
    expect(status(f.env, { prompt: 'an older image', before: p.before, preparedAt: p.preparedAt })).toMatchObject({ state: 'generating' });
  });

  it('status: lost when the prompt vanished without a recorded Generate press', async () => {
    const p = await prepare(f.env, REQ);
    f.env.clearText(document.querySelector<HTMLElement>('.ProseMirror')!);
    expect(status(f.env, { prompt: REQ.prompt, before: p.before, preparedAt: p.preparedAt })).toEqual({ state: 'lost' });
  });

  it('status: failed for a new row of ours without media that shows an error', async () => {
    const p = await prepare(f.env, REQ);
    recordUserSubmit(f.env);
    addResultRow(REQ.prompt, '', { withMedia: false, extra: '<span>Something went wrong. Try again</span>' });
    expect(status(f.env, { prompt: REQ.prompt, before: p.before, preparedAt: p.preparedAt })).toMatchObject({ state: 'failed' });
  });

  it('status never takes a matching result while our prompt is still unsubmitted in the box', async () => {
    const p = await prepare(f.env, REQ);
    addResultRow(REQ.prompt, 'feedbeef-0000-4000-8000-00000000000a');   // e.g. an older run of the same prompt rendered late
    expect(status(f.env, { prompt: REQ.prompt, before: p.before, preparedAt: p.preparedAt })).toEqual({ state: 'waiting_user' });
  });

  it('status prefers the row with exactly our prompt over a truncated row of another prompt that starts the same', async () => {
    const long = 'a red apple on a white table, studio light, close-up';
    const p = await prepare(f.env, { ...REQ, prompt: long });
    recordUserSubmit(f.env);
    f.env.clearText(document.querySelector<HTMLElement>('.ProseMirror')!);
    addResultRow(long, 'feedbeef-0000-4000-8000-00000000000b');
    addResultRow('a red apple on a white table...', 'feedbeef-0000-4000-8000-00000000000c');   // newer, another prompt, truncated
    expect(status(f.env, { prompt: long, before: p.before, preparedAt: p.preparedAt })).toEqual({ state: 'done', mediaIds: ['feedbeef-0000-4000-8000-00000000000b'] });
  });

  it('status: only error messages that appear AFTER the prompt was prepared count, and they are classified', async () => {
    const stale = document.createElement('div');
    stale.setAttribute('role', 'alert');
    stale.textContent = 'Something went wrong loading your library';
    document.body.append(stale);
    const p = await prepare(f.env, REQ);
    recordUserSubmit(f.env);
    f.env.clearText(document.querySelector<HTMLElement>('.ProseMirror')!);
    const q = { prompt: REQ.prompt, before: p.before, preparedAt: p.preparedAt };
    f.now.t += 5_000;
    expect(status(f.env, q)).toMatchObject({ state: 'generating' });
    const fresh = document.createElement('div');
    fresh.setAttribute('role', 'alert');
    fresh.textContent = 'You have reached your daily limit. Try again tomorrow.';
    document.body.append(fresh);
    expect(status(f.env, q)).toMatchObject({ state: 'failed', kind: 'quota' });
  });

  it('fetchBlob with a media id refuses a file that is a different picture than the result', async () => {
    const hashes: Record<string, string> = { blob: '00ff00ff00ff00ff', same: '00ff00ff00ff00fe', other: 'ff00ff00ff00ff00' };
    let previewHash = hashes.same!;
    f.env.imageHash = async buf => (new Uint8Array(buf)[0] === 0xff ? hashes.blob : previewHash);
    await expect(fetchBlob(f.env, 'blob:https://flow.google.com/1', OLD)).resolves.toMatchObject({ mime: 'image/jpeg' });
    previewHash = hashes.other!;
    await expect(fetchBlob(f.env, 'blob:https://flow.google.com/1', OLD)).rejects.toThrow(/different picture/);
    await expect(fetchBlob(f.env, 'blob:https://flow.google.com/1')).resolves.toMatchObject({ mime: 'image/jpeg' });   // no id ⇒ no check
  });

  it('recordUserSubmit ignores presses when the box holds something else', async () => {
    await prepare(f.env, REQ);
    f.env.insertText(document.querySelector<HTMLElement>('.ProseMirror')!, 'edited by the user');
    expect(recordUserSubmit(f.env)).toBe(false);
  });

  it('clear: removes the waiting prompt; refuses after the user pressed Generate', async () => {
    await prepare(f.env, REQ);
    expect(clear(f.env, REQ.prompt)).toEqual({ cleared: true });
    expect(text()).toBe('');
    expect(f.mem.v).toBeUndefined();
    await prepare(f.env, REQ);
    recordUserSubmit(f.env);
    expect(() => clear(f.env, REQ.prompt)).toThrow(/already submitted/);
  });

  it('download presses the Download button of the result\'s own row', async () => {
    addResultRow('new one', 'feedbeef-0000-4000-8000-000000000009');   // a newer row above: its button must NOT be pressed
    await download(f.env, OLD);
    expect(f.downloads).toEqual([OLD]);
    await expect(download(f.env, 'deadbeef-0000-0000-0000-000000000000')).rejects.toThrow(/not visible/);
    await expect(download(f.env, '"]; evil')).rejects.toThrow(/Invalid media id/);
  });

  it('fetchBlob reads only Flow download blobs and sniffs JPEG', async () => {
    expect(() => fetchBlob(f.env, 'https://flow.google.com/asb/x')).toThrow(/Only Flow download blobs/);
    expect(() => fetchBlob(f.env, 'blob:https://evil.example/1')).toThrow();
    const r = await fetchBlob(f.env, 'blob:https://flow.google.com/1234');
    expect(r.mime).toBe('image/jpeg');
  });

  it('preview reads the Flow-served preview image (WebP)', async () => {
    const r = await preview(f.env, OLD);
    expect(r.mime).toBe('image/webp');
    document.querySelector('img')!.setAttribute('src', 'https://elsewhere.example/x.webp');
    await expect(Promise.resolve().then(() => preview(f.env, OLD))).rejects.toThrow(/not served by Flow/);
  });

  it('handle wraps page errors into replies', async () => {
    expect(await handle(f.env, { op: 'download', mediaId: 'deadbeef-0000-0000-0000-000000000000' })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(await handle(f.env, { op: 'ping' })).toMatchObject({ ok: true });
  });
});

describe('labelOf', () => {
  it('ignores icon ligatures (Flow renders "imageImage" as textContent)', () => {
    document.body.innerHTML = '<button id="a"><mat-icon>crop_square</mat-icon><span>1:1</span></button><button id="b"> 🍌 <span>Nano Banana 2.1</span><mat-icon>arrow_drop_down</mat-icon></button>';
    expect(document.getElementById('a')!.textContent).toBe('crop_square1:1');
    expect(labelOf(document.getElementById('a')!)).toBe('1:1');
    expect(labelOf(document.getElementById('b')!)).toBe('🍌 Nano Banana 2.1');
  });
});

describe('promptMatches', () => {
  it('matches exact, contained and ellipsis-truncated prompts only', () => {
    expect(promptMatches('a red apple', 'a red apple')).toBe(true);
    expect(promptMatches('[ART STYLE]: pure photographic realism, authentic human facial featur...', '[ART STYLE]: pure photographic realism, authentic human facial features, 35mm')).toBe(true);
    expect(promptMatches('a red apple on a white…', 'a red apple on a white table')).toBe(true);
    expect(promptMatches('a red…', 'a red apple')).toBe(false);          // too short a visible part to be sure
    expect(promptMatches('a red apple', 'a green apple')).toBe(false);
    expect(promptMatches('a red apple on a white table, extra', 'a red apple on a white')).toBe(true);
    expect(promptMatches('', 'x')).toBe(false);
  });
});

describe('single-keystroke (Enter) workflow', () => {
  let f: Fixture;
  beforeEach(() => { f = buildFlow(); });
  const ENTER = { ...REQ, mode: 'enter' as const };
  const editor = (): HTMLElement => document.querySelector<HTMLElement>('.ProseMirror')!;
  const gen = (): HTMLButtonElement => document.querySelector<HTMLButtonElement>('button[aria-label="Start generation"]')!;
  const hint = (): HTMLElement | null => document.getElementById('fbq-ready-hint');
  const q = (p: { before: string[]; preparedAt: number }, prompt = REQ.prompt) => ({ prompt, before: p.before, preparedAt: p.preparedAt });

  it('prepare in Enter mode focuses the prompt box, outlines it and asks for Enter; never presses anything', async () => {
    (document.activeElement as HTMLElement | null)?.blur?.();
    await prepare(f.env, ENTER);
    expect(editorFocused(document)).toBe(true);
    expect(f.mem.v).toMatchObject({ mode: 'enter', label: 'prompt 1' });
    expect(hint()?.textContent).toMatch(/prompt 1 is ready\. Press Enter/);
    expect(document.querySelector('[data-fbq-box="focus"]')).not.toBeNull();
    expect(f.generateClicks).toEqual({ trusted: 0, untrusted: 0 });
  });

  it('click mode (fallback) keeps the original hint and outlines only Generate', async () => {
    await prepare(f.env, REQ);
    expect(f.mem.v?.mode).toBeUndefined();
    expect(hint()?.textContent).toBe('Flow Batch Queue: prompt 1 is ready. Press Generate.');
    expect(document.querySelector('[data-fbq-box]')).toBeNull();
    expect(gen().hasAttribute('data-fbq-ready')).toBe(true);
  });

  it('focus loss: the hint says to click the box; clicking the hint puts the caret back', async () => {
    await prepare(f.env, ENTER);
    editor().blur();
    refreshHint(f.env);                                        // what the content script does on focusout
    expect(hint()?.textContent).toMatch(/Click here/);
    expect(document.querySelector('[data-fbq-box="blur"]')).not.toBeNull();
    hint()!.click();
    expect(editorFocused(document)).toBe(true);
    expect(hint()?.textContent).toMatch(/Press Enter/);
  });

  it('focusPrompt refuses when nothing of ours is waiting (nothing prepared, already submitted, dialog open)', async () => {
    expect(focusPrompt(f.env)).toEqual({ focused: false });
    await prepare(f.env, ENTER);
    const d = document.createElement('div'); d.setAttribute('role', 'dialog'); d.textContent = 'Sign in'; document.body.append(d);
    expect(focusPrompt(f.env)).toEqual({ focused: false });
    d.remove();
    expect(gateUserSubmit(f.env)).toBe('allow');
    expect(focusPrompt(f.env)).toEqual({ focused: false });
  });

  it('handle answers the focus op', async () => {
    await prepare(f.env, ENTER);
    editor().blur();
    expect(await handle(f.env, { op: 'focus' })).toEqual({ ok: true, data: { focused: true } });
  });

  it('the first Enter is allowed and recorded; a second Enter or an auto-repeat is blocked as a duplicate', async () => {
    await prepare(f.env, ENTER);
    expect(gateUserSubmit(f.env, { repeat: true })).toBe('duplicate');        // a held key never counts as the press
    expect(f.mem.v?.clickedAt).toBeUndefined();
    expect(gateUserSubmit(f.env)).toBe('allow');
    expect(f.mem.v?.clickedAt).toBe(f.now.t);
    expect(gateUserSubmit(f.env)).toBe('duplicate');                          // Flow has not emptied the box yet
    expect(hint()?.textContent).toMatch(/already sent/);
    expect(f.generateClicks).toEqual({ trusted: 0, untrusted: 0 });
  });

  it("presses about other text are ignored (Flow handles the user's own prompts as usual)", async () => {
    expect(gateUserSubmit(f.env)).toBe('ignore');
    await prepare(f.env, ENTER);
    f.env.clearText(editor());
    f.env.insertText(editor(), 'my own prompt');
    expect(gateUserSubmit(f.env)).toBe('ignore');
  });

  it('Enter is blocked while Generate is disabled or a dialog is open', async () => {
    await prepare(f.env, ENTER);
    gen().disabled = true;
    expect(gateUserSubmit(f.env)).toBe('not_ready');
    gen().disabled = false;
    const d = document.createElement('div'); d.setAttribute('role', 'dialog'); d.textContent = 'What is new'; document.body.append(d);
    expect(gateUserSubmit(f.env)).toBe('not_ready');
    d.remove();
    expect(gateUserSubmit(f.env)).toBe('allow');
  });

  it('never a second generation while the previous one runs: the next prompt is blocked until that result is seen', async () => {
    const p1 = await prepare(f.env, ENTER);
    expect(gateUserSubmit(f.env)).toBe('allow');
    f.env.clearText(editor());                                                // Flow took prompt 1 and emptied the box
    await prepare(f.env, { ...ENTER, prompt: 'a green pear', jobLabel: 'prompt 2' });   // e.g. a second batch
    expect(f.mem.v?.inflight).toMatchObject({ prompt: REQ.prompt });
    expect(gateUserSubmit(f.env)).toBe('busy');
    expect(hint()?.textContent).toMatch(/still generating/);
    addResultRow(REQ.prompt, 'feedbeef-0000-4000-8000-000000000001');
    expect(status(f.env, q(p1))).toMatchObject({ state: 'done' });          // prompt 1 finished ⇒ no longer blocks
    expect(f.mem.v?.inflight).toBeUndefined();
    expect(gateUserSubmit(f.env)).toBe('allow');
  });

  it('a seen result settles the press, so the next prompt of the same batch is not blocked', async () => {
    const p1 = await prepare(f.env, ENTER);
    gateUserSubmit(f.env);
    f.env.clearText(editor());
    addResultRow(REQ.prompt, 'feedbeef-0000-4000-8000-000000000002');
    expect(status(f.env, q(p1))).toMatchObject({ state: 'done' });
    await prepare(f.env, { ...ENTER, prompt: 'a green pear', jobLabel: 'prompt 2' });
    expect(f.mem.v?.inflight).toBeUndefined();
    expect(gateUserSubmit(f.env)).toBe('allow');
  });

  it('a stale in-flight generation stops blocking after INFLIGHT_MAX_MS', async () => {
    await prepare(f.env, ENTER);
    gateUserSubmit(f.env);
    f.env.clearText(editor());
    await prepare(f.env, { ...ENTER, prompt: 'a green pear', jobLabel: 'prompt 2' });
    expect(gateUserSubmit(f.env)).toBe('busy');
    f.now.t += INFLIGHT_MAX_MS;
    expect(gateUserSubmit(f.env)).toBe('allow');
  });

  it('an Enter that Flow did not take (prompt still in the box, no row) goes back to waiting, and can be pressed again', async () => {
    const p = await prepare(f.env, ENTER);
    expect(gateUserSubmit(f.env)).toBe('allow');
    expect(status(f.env, q(p))).toMatchObject({ state: 'generating' });
    f.now.t += UNCONFIRMED_PRESS_MS + 1;
    expect(status(f.env, q(p))).toEqual({ state: 'waiting_user' });
    expect(f.mem.v?.clickedAt).toBeUndefined();
    expect(hint()?.textContent).toMatch(/Press Enter/);
    expect(gateUserSubmit(f.env)).toBe('allow');
  });

  it('a pending row for our prompt keeps the press even if the box was not emptied', async () => {
    const p = await prepare(f.env, ENTER);
    gateUserSubmit(f.env);
    addResultRow(REQ.prompt, 'x', { withMedia: false });
    f.now.t += UNCONFIRMED_PRESS_MS + 1;
    expect(status(f.env, q(p))).toMatchObject({ state: 'generating' });
    expect(f.mem.v?.clickedAt).toBeDefined();
  });

  it('hint texts', () => {
    expect(hintText('prompt 3', 'enter', true)).toMatch(/prompt 3 is ready\. Press Enter/);
    expect(hintText('prompt 3', 'enter', false)).toMatch(/Click here/);
    expect(hintText('prompt 3', 'click', false)).toBe('Flow Batch Queue: prompt 3 is ready. Press Generate.');
    expect(hintText('prompt 3', 'enter', true, 'busy')).toMatch(/still generating/);
  });
});

describe('one-to-one result matching (real 20-row Flow Agent snapshot)', () => {
  let f: Fixture;
  const load = () => {
    for (const img of document.querySelectorAll('img[data-media-id]')) {
      Object.defineProperty(img, 'complete', { value: true, configurable: true });
      Object.defineProperty(img, 'naturalWidth', { value: 1024, configurable: true });
    }
  };
  beforeEach(() => {
    f = buildFlow();
    document.querySelector('.scroller')!.innerHTML = AGENT20_ROWS.map(([n, k]) => agentRowHtml(agent20Id(k), AGENT20_PROMPTS[n - 1]!)).join('');
    load();
  });
  const expected = (n: number) => AGENT20_ROWS.filter(([m]) => AGENT20_PROMPTS[m - 1] === AGENT20_PROMPTS[n - 1]).map(([, k]) => k);
  const job = (n: number) => `job-${n}`;
  const match = (n: number, o: { exact?: boolean } = { exact: true }) =>
    matchResult(f.env, { want: AGENT20_PROMPTS[n - 1]!, before: [], claimant: job(n), ...o });

  it('the prompt text is read without the keyboard_return icon, word for word', () => {
    const rows = [...document.querySelectorAll('.batch-container')].map(promptOfRow);
    expect(rows[0]).toBe(AGENT20_PROMPTS[18]);
    expect(rows.every(p => AGENT20_PROMPTS.includes(p))).toBe(true);
  });

  it('20 jobs get 20 distinct results; each matches its own prompt; the identical duck prompts get the two different rows', () => {
    const got = AGENT20_PROMPTS.map((_, i) => match(i + 1));
    expect(got.every(g => g.kind === 'done')).toBe(true);
    const ids = got.map(g => (g.kind === 'done' ? g.ids : []));
    expect(ids.every(x => x.length === 1)).toBe(true);
    const keys = ids.map(x => x[0]!.slice(0, 8));
    expect(new Set(keys).size).toBe(20);
    for (let n = 1; n <= 20; n++) expect(expected(n)).toContain(keys[n - 1]);
    expect(new Set([keys[9], keys[10]])).toEqual(new Set(['8ebf34a9', '9e0b6f2a']));
  });

  it('out-of-order polling (reverse, interleaved re-polls) still gives one result per job and stable answers', () => {
    const first = new Map<number, string>();
    for (let n = 20; n >= 1; n--) { const g = match(n); if (g.kind === 'done') first.set(n, g.ids[0]!); }
    for (const n of [11, 10, 11, 3, 10]) { const g = match(n); expect(g.kind === 'done' && g.ids[0]).toBe(first.get(n)); }
    expect(new Set(first.values()).size).toBe(20);
  });

  it('a third job with the same duck prompt finds nothing: an image is never saved under two jobs', () => {
    match(10); match(11);
    expect(matchResult(f.env, { want: AGENT20_PROMPTS[9]!, before: [], claimant: 'job-extra', exact: true })).toEqual({ kind: 'none' });
  });

  it('a rewritten prompt is never matched in exact (Agent) mode', () => {
    document.querySelector('.scroller')!.innerHTML = agentRowHtml(agent20Id('aaaaaaaa'), 'A yellow rubber duck in a bathtub, studio photo.')
      + agentRowHtml(agent20Id('bbbbbbbb'), `${AGENT20_PROMPTS[9]} Extra words added by the Agent.`);
    load();
    expect(match(10)).toEqual({ kind: 'none' });
  });

  it('a result that is still loading is not claimed yet', () => {
    const img = document.querySelector(`img[data-media-id="${agent20Id('56bdb83c')}"]`)!;
    Object.defineProperty(img, 'naturalWidth', { value: 0, configurable: true });
    expect(match(1)).toEqual({ kind: 'generating' });
    expect(readClaims(f.env)).toEqual({});
  });

  it('results that existed before the job (its `before` list) are never taken', () => {
    expect(matchResult(f.env, { want: AGENT20_PROMPTS[9]!, before: [agent20Id('8ebf34a9')], claimant: 'j', exact: true }))
      .toEqual({ kind: 'done', ids: [agent20Id('9e0b6f2a')] });
  });

  it('status op with claimants: two identical prompts in the classic modes also get distinct rows', async () => {
    gateUserSubmit(f.env);                            // nothing prepared: ignored
    const q = (claimant: string) => status(f.env, { prompt: AGENT20_PROMPTS[9]!, before: [], preparedAt: 1, claimant });
    const a = q('A'); const b = q('B');
    expect(a.state).toBe('done'); expect(b.state).toBe('done');
    expect(a.state === 'done' && b.state === 'done' && a.mediaIds[0] !== b.mediaIds[0]).toBe(true);
  });

  it('a restored or retried job (same key, new submission) never gets its earlier image back', () => {
    const p = AGENT20_PROMPTS[0]!;
    expect(status(f.env, { prompt: p, before: [], preparedAt: 1, claimant: 'k|1' })).toMatchObject({ state: 'done', mediaIds: [agent20Id('56bdb83c')] });
    // second run: the old image existed before it was prepared, and the claimant is the new submission
    expect(status(f.env, { prompt: p, before: [agent20Id('56bdb83c')], preparedAt: 2, claimant: 'k|2' }).state).not.toBe('done');
  });

  it('releaseClaims frees a job\'s results', () => {
    match(10);
    releaseClaims(f.env, job(10));
    expect(claimedBy(f.env, agent20Id('8ebf34a9'))).toBeUndefined();
  });
});

describe('Flow UI changes: detection fallbacks and failure reasons (ui.ts)', () => {
  let f: Fixture;
  beforeEach(() => { f = buildFlow(); });
  const editorEl = () => document.querySelector<HTMLElement>('.ProseMirror')!;

  it('ping names the essential controls it cannot find on a project page', () => {
    expect(ping(f.env).missing).toBeUndefined();
    document.querySelector('button[aria-label="Start generation"]')!.setAttribute('aria-label', 'Create');
    expect(ping(f.env)).toMatchObject({ ready: true, missing: ['Flow\'s Generate button'] });
    editorEl().remove();
    expect(ping(f.env)).toMatchObject({ ready: false, missing: ['Flow\'s prompt box', 'Flow\'s Generate button'] });
  });

  it('a prompt box that renders late (tab still loading) is waited for; then the prompt is prepared normally', async () => {
    const ed = editorEl();
    const host = ed.parentElement!;
    ed.remove();
    let sleeps = 0;
    const sleep = f.env.sleep;
    f.env.sleep = async ms => { if (++sleeps === 5) host.prepend(ed); await sleep(ms); };
    const r = await prepare(f.env, REQ);
    expect(r.project).toBe(PROJECT);
    expect(text()).toBe(REQ.prompt);
    expect(f.generateClicks).toEqual({ trusted: 0, untrusted: 0 });
  });

  it('a prompt box that never appears ⇒ NO_SESSION (the batch pauses) naming the missing box', async () => {
    editorEl().remove();
    await expect(prepare(f.env, REQ)).rejects.toMatchObject({
      code: 'NO_SESSION', message: expect.stringMatching(/^Flow's prompt box was not found in this Flow project tab\. Reload the tab/),
    });
  });

  it('a prompt box without role="textbox" is still used (ProseMirror fallback)', async () => {
    editorEl().removeAttribute('role');
    await prepare(f.env, REQ);
    expect(text()).toBe(REQ.prompt);
  });

  it('a renamed settings button ⇒ UI_CHANGED that names it and what was looked for; nothing typed', async () => {
    document.querySelector('button[aria-label="Settings trigger"]')!.setAttribute('aria-label', 'Options');
    await expect(prepare(f.env, REQ)).rejects.toMatchObject({
      code: 'UI_CHANGED', message: 'Flow\'s settings button was not found. Flow\'s page may have changed (looked for: button[aria-label="Settings trigger"]).',
    });
    expect(text()).toBe('');
  });

  it('a renamed Generate button ⇒ UI_CHANGED naming Generate (it is never clicked either way)', async () => {
    document.querySelector('button[aria-label="Start generation"]')!.setAttribute('aria-label', 'Create');
    await expect(prepare(f.env, REQ)).rejects.toMatchObject({ code: 'UI_CHANGED', message: expect.stringMatching(/^Flow's Generate button was not found\./) });
    expect(f.generateClicks).toEqual({ trusted: 0, untrusted: 0 });
  });

  it('model menu entries rendered as a listbox ([role=option]) are still picked', async () => {
    const realAppend = document.body.append.bind(document.body);
    document.body.append = (...nodes: (Node | string)[]) => {
      for (const n of nodes) if (n instanceof Element) n.querySelectorAll('[role="menuitem"]').forEach(i => i.setAttribute('role', 'option'));
      realAppend(...nodes);
    };
    try {
      await prepare(f.env, REQ);
    } finally {
      document.body.append = realAppend;
    }
    expect(document.querySelector('button[aria-label="Settings trigger"]')!.textContent).toContain('Nano Banana 2.1');
  });

  it('download: the row is found without ".batch-container"; a missing Download button is a named UI_CHANGED', async () => {
    const id = 'cccccccc-0000-4000-8000-000000000000';
    const row = addResultRow('renamed row', id);
    row.className = 'something-else';
    expect(await download(f.env, id)).toEqual({ clicked: true });
    row.querySelector('button[aria-label="Download"]')!.remove();
    await expect(download(f.env, id)).rejects.toThrow(/^the result's Download button was not found for this result\. Flow's page may have changed/);
  });
});
