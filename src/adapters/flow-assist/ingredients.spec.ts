// @vitest-environment happy-dom
/**
 * Reference images ("ingredients"): the page logic against FakeFlowPicker, a model of Flow's "Add ingredients" picker as seen
 * live on 2026-12-02.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { chipSrcs, findAssets, mediaSrc, pickerOpen, rememberMedia, setIngredients, uploadAsset } from './ingredients';
import { handle, type PageEnv } from './page';
import { PageError } from './ui';
import { FakeFlowPicker, PICKER_BOX_HTML } from '../../test/fakes/flow-picker';

const SRC = (k: string) => `https://flow.google.com/asb/${k}`;

let picker: FakeFlowPicker;
let env: PageEnv;
let kv: Map<string, unknown>;

function page(tiles: { id: string; src: string }[] = []): void {
  document.body.innerHTML = `
    <div class="scroller">${tiles.map(t => `<div class="batch-container"><img data-media-id="${t.id}" src="${t.src}"><flow-batch-info>p</flow-batch-info></div>`).join('')}</div>
    <flow-prompt-box><div role="textbox" contenteditable="true" class="ProseMirror"></div>${PICKER_BOX_HTML}
    <button aria-label="Start generation" disabled>arrow_forward</button></flow-prompt-box>`;
  picker = new FakeFlowPicker(document, () => [...document.querySelectorAll('img[data-media-id]')].map(i => ({ title: 'a result', src: i.getAttribute('src') ?? '' })));
  picker.install();
}

beforeEach(() => {
  page();
  kv = new Map();
  env = {
    doc: document, href: () => 'https://flow.google.com/project/0b1c2d3e-0000-4000-8000-000000000001', now: () => 1000,
    sleep: async () => undefined, insertText: () => undefined, clearText: () => undefined,
    memory: { get: () => undefined, set: () => undefined },
    fetchBytes: async () => ({ buf: new ArrayBuffer(0), type: '' }),
    kv: { get: k => structuredClone(kv.get(k)), set: (k, v) => { if (v === undefined) kv.delete(k); else kv.set(k, structuredClone(v)); } },
    setFiles: (input, files) => { (input as HTMLInputElement & { fbqFiles?: File[] }).fbqFiles = files; },
  };
});

const pageError = async (p: Promise<unknown>): Promise<PageError> => {
  try { await p; } catch (e) { if (e instanceof PageError) return e; throw e; }
  throw new Error('no error');
};

describe('reference images (Flow ingredients)', () => {
  it('attaches the image titled like the @name through Flow\'s picker, and leaves the picker closed', async () => {
    picker.assets = [{ title: 'Boat sailing on Nile river', src: SRC('boat') }, { title: 'Herodotus', src: SRC('hero') }];
    expect(await setIngredients(env, [{ name: 'Herodotus' }])).toEqual([SRC('hero')]);
    expect(chipSrcs(document)).toEqual([SRC('hero')]);
    expect(pickerOpen(document)).toBe(false);
    // Flow closes the picker on the click, so its search keeps "Herodotus" (it remembers it); the next search replaces it.
    expect(picker.query).toBe('Herodotus');
  });

  it('finds it from another remembered category, case- and extension-insensitively, never by a mere prefix', async () => {
    picker.tab = 'Characters';
    picker.query = 'boat';
    picker.assets = [{ title: 'Herodotus the elder', src: SRC('elder') }, { title: 'herodotus.PNG', src: SRC('hero') }];
    await setIngredients(env, [{ name: 'Herodotus' }]);
    expect(chipSrcs(document)).toEqual([SRC('hero')]);
    expect(picker.tab).toBe('All');
  });

  it('a name that is not in the project fails with what to do in Flow', async () => {
    picker.assets = [{ title: 'Boat', src: SRC('boat') }];
    const e = await pageError(setIngredients(env, [{ name: 'Herodotus' }]));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.message).toMatch(/no image named "Herodotus".*upload.*rename it "Herodotus"/i);
    expect(chipSrcs(document)).toEqual([]);
    expect(pickerOpen(document)).toBe(false);
  });

  it('videos with the name do not count', async () => {
    picker.assets = [{ title: 'Herodotus', src: SRC('vid'), type: 'Video' }];
    expect((await pageError(setIngredients(env, [{ name: 'Herodotus' }]))).code).toBe('NOT_FOUND');
  });

  it('never removes an image the user attached: the prompt waits (BUSY) until it is gone', async () => {
    picker.assets = [{ title: 'Herodotus', src: SRC('hero') }];
    picker.attachByHand(SRC('mine'));
    expect((await pageError(setIngredients(env, [{ name: 'Herodotus' }]))).code).toBe('BUSY');
    expect((await pageError(setIngredients(env, []))).code).toBe('BUSY');          // nor sends it with a prompt without references
    expect(chipSrcs(document)).toEqual([SRC('mine')]);
    expect(picker.opens).toBe(0);
  });

  it('keeps its own images when they are the ones wanted, swaps them otherwise, and takes them off for a prompt without references', async () => {
    picker.assets = [{ title: 'Herodotus', src: SRC('hero') }, { title: 'Boatman', src: SRC('boatman') }];
    await setIngredients(env, [{ name: 'Herodotus' }, { name: 'Boatman' }]);
    const opens = picker.opens;
    await setIngredients(env, [{ name: 'boatman' }, { name: 'Herodotus' }]);         // same set: nothing to do
    expect(picker.opens).toBe(opens);
    await setIngredients(env, [{ name: 'Boatman' }]);
    expect(chipSrcs(document)).toEqual([SRC('boatman')]);
    await setIngredients(env, []);
    expect(chipSrcs(document)).toEqual([]);
  });

  it('after a send Flow empties the prompt box and shows the used image on the result row: that is not an attachment (live 2026-12-03)', async () => {
    picker.assets = [{ title: 'Herodotus', src: SRC('hero') }];
    await setIngredients(env, [{ name: 'Herodotus' }]);
    picker.clearChips();                                                  // Flow took the send
    document.querySelector('.scroller')!.insertAdjacentHTML('afterbegin', `<div class="batch-container"><img data-media-id="feed0009" src="${SRC('out')}">
      <flow-batch-info><div class="ingredients-list"><flow-ingredient-chip><button class="chip-container" aria-label="Ingredient"><img src="${SRC('hero')}"></button></flow-ingredient-chip></div></flow-batch-info></div>`);
    expect(chipSrcs(document)).toEqual([]);
    expect(await setIngredients(env, [])).toEqual([]);                    // the next prompt has no references: nothing to take off
    expect(await setIngredients(env, [{ name: 'Herodotus' }])).toEqual([SRC('hero')]);   // and it is attached again when wanted
    expect(chipSrcs(document)).toEqual([SRC('hero')]);
  });

  it('an earlier result is found by its image, also after its tile left the page and deep in the list', async () => {
    const id = 'feed0001-0000-4000-8000-000000000001';
    page([{ id, src: SRC('feed0001') }]);
    rememberMedia(env, [id]);
    page([]);                                                                      // the tile was virtualised away
    picker.assets = [
      ...Array.from({ length: 20 }, (_, i) => ({ title: `newer ${i}`, src: SRC(`n${i}`) })),
      { title: 'Boat sailing', src: SRC('feed0001') },
    ];
    expect(mediaSrc(env, id)).toBe(SRC('feed0001'));
    await setIngredients(env, [{ mediaId: id }]);
    expect(chipSrcs(document)).toEqual([SRC('feed0001')]);
  });

  it('an earlier result whose image URL is unknown is reported, not guessed', async () => {
    const e = await pageError(setIngredients(env, [{ mediaId: 'feed0002-0000-4000-8000-000000000002' }]));
    expect(e.code).toBe('NOT_FOUND');
  });

  it('a click Flow did not take is a UI change, not a silent success', async () => {
    picker.assets = [{ title: 'Herodotus', src: SRC('hero') }];
    picker.ignoreItemClicks = true;
    expect((await pageError(setIngredients(env, [{ name: 'Herodotus' }]))).code).toBe('UI_CHANGED');
    expect(pickerOpen(document)).toBe(false);
  });

  it('findAssets (batch start check) reports found and missing names and closes the picker', async () => {
    picker.assets = [{ title: 'Herodotus', src: SRC('hero') }];
    expect(await findAssets(env, ['Herodotus', 'Cleopatra'])).toEqual({ found: ['Herodotus'], missing: ['Cleopatra'] });
    expect(pickerOpen(document)).toBe(false);
    const r = await handle(env, { op: 'findAssets', names: ['herodotus'] });
    expect(r).toEqual({ ok: true, data: { found: ['herodotus'], missing: [] } });
  });
});

describe('uploading a reference image into the Flow project', () => {
  const PNG = btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3));
  const up = (o: Partial<{ name: string; mime: string; replace: boolean }> = {}) => uploadAsset(env, { name: 'Herodotus', mime: 'image/png', base64: PNG, ...o });

  it('goes through Flow\'s own Upload media as "<name>.png"; @name then finds and attaches it', async () => {
    expect(await up()).toEqual({ status: 'uploaded', title: 'Herodotus.png', project: '0b1c2d3e-0000-4000-8000-000000000001' });
    expect(picker.uploads).toEqual([{ name: 'Herodotus.png', type: 'image/png', size: 11 }]);
    expect(picker.uploadPresses).toBe(1);
    expect(pickerOpen(document)).toBe(false);
    await setIngredients(env, [{ name: 'herodotus' }]);
    expect(chipSrcs(document)).toEqual(['https://flow.google.com/asb/upload-1']);
  });

  it('an image of that name already in the project is not uploaded again, unless replaced (the newest wins)', async () => {
    picker.assets = [{ title: 'herodotus.jpg', src: SRC('old') }];
    expect(await up()).toMatchObject({ status: 'exists', title: 'herodotus.jpg' });
    expect(picker.uploads).toEqual([]);
    expect(await up({ replace: true })).toMatchObject({ status: 'uploaded', title: 'Herodotus.png' });
    await setIngredients(env, [{ name: 'Herodotus' }]);
    expect(chipSrcs(document)).toEqual(['https://flow.google.com/asb/upload-1']);
  });

  it('waits while the user is interacting with the tab, so Flow\'s file dialog does not pop up', async () => {
    let calls = 0;
    env.userActive = () => { calls++; return calls < 5; };
    const presses: number[] = [];
    document.addEventListener('click', e => { if ((e.target as Element).closest?.('.sidebar-upload-btn')) presses.push(calls); }, true);
    await up();
    expect(presses).toEqual([5]);
  });

  it('a message from Flow instead of the upload fails it with that message', async () => {
    picker.rejectUpload = 'Upload failed: this image violates our policies.';
    const e = await pageError(up());
    expect(e.code).toBe('REFUSED');
    expect(e.message).toMatch(/violates our policies/);
  });

  it.each([
    ['a name that cannot be a file name', { name: 'a/b' }],
    ['a name with @', { name: '@Herodotus' }],
    ['a video', { mime: 'video/mp4' }],
  ])('refuses %s before touching Flow', async (_n, o) => {
    expect((await pageError(up(o))).code).toBe('REFUSED');
    expect(picker.opens).toBe(0);
  });
});
