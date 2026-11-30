// @vitest-environment happy-dom
/**
 * Page logic against a model of Flow's DOM (structure, labels and behaviour recorded in docs/g1-route-b-spike.md):
 * ProseMirror prompt box, "Settings trigger" panel of Material radio toggles, "Select model family" menu, "Flow Agent"
 * switch, "Start generation" (ignores untrusted clicks, like the real page), and `.batch-container` result rows.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { blockingOverlay, labelOf, clear, download, fetchBlob, handle, ping, prepare, preview, promptMatches, recordUserSubmit, status, type PageEnv, type Prepared } from './page';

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
    expect(f.mem.v).toEqual({ prompt: REQ.prompt, at: f.now.t, toasts: [] });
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

  it('download presses the Download button of the result\'s own row', () => {
    addResultRow('new one', 'feedbeef-0000-4000-8000-000000000009');   // a newer row above: its button must NOT be pressed
    download(f.env, OLD);
    expect(f.downloads).toEqual([OLD]);
    expect(() => download(f.env, 'deadbeef-0000-0000-0000-000000000000')).toThrow(/not visible/);
    expect(() => download(f.env, '"]; evil')).toThrow(/Invalid media id/);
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
