// @vitest-environment happy-dom
/**
 * Reference images with Google Flow, system level: real orchestrator + IndexedDB + FlowAssistAdapter and the REAL page logic
 * (page.ts / agent.ts / ingredients.ts) over FakeFlowAgentPage in Flow's panel layout (the only layout live since 2026-12-01),
 * whose "Add ingredients" picker is modelled on the live page of 2026-12-02. The simulated user sends each batch.
 */
import { describe, expect, it } from 'vitest';
import { Blob as NodeBlob } from 'node:buffer';
import { Harness } from '../test/system-harness';
import { FakeFlowAgentPage } from '../test/fakes/flow-agent-page';
import { FlowAssistAdapter } from '../adapters/flow-assist/adapter';
import { RoutingAdapter } from '../adapters/router';
import { decodeMediaRef } from '../adapters/flow-assist/shared';
import type { BatchId } from '../core/types';

globalThis.Blob = NodeBlob as unknown as typeof Blob;

const AGENT = { kind: 'image' as const, model: 'flow-nano-banana-2.1', aspect: '16:9', adapterOptions: { submitMode: 'agent', agentBatchSize: 20 } };
const HERO = 'https://flow.google.com/asb/herodotus-upload';

async function setup(tune: (p: FakeFlowAgentPage) => void = () => undefined): Promise<{ h: Harness; page: FakeFlowAgentPage }> {
  let page!: FakeFlowAgentPage;
  const h = await Harness.create({
    wrapAdapter: mock => {
      page ??= new FakeFlowAgentPage(() => h.clock.now(), 'panel');
      return new RoutingAdapter(new FlowAssistAdapter(page), mock);
    },
  });
  page.picker.assets = [{ title: 'Herodotus', src: HERO, type: 'Image' }];
  tune(page);
  return { h, page };
}

async function finish(h: Harness, id: BatchId): Promise<void> {
  expect(await h.runUntil(() => h.done(id), 3 * 3_600_000)).toBe(true);
  expect(await h.invariants(id)).toEqual([]);
}

/** Like the batch that was reported on 2026-12-02: two prompts with @Herodotus, then prompts without references. */
const USER_BATCH = [
  '#0-00\nthe Nile at Memphis, a wooden sailing boat; @Herodotus standing at the bow, mouth open in wonder',
  '#0-04\nHalicarnassus, a writing room at night; @Herodotus sitting hunched at the table writing on a papyrus roll',
  '#0-09\na mudbrick stable, a brown cow beside her newborn calf',
  '#0-17\na procession of animals along the desert edge',
  '#0-22\na glowing wisp diving into the Nile among fish',
].join('\n\n');

describe('Google Flow reference images (system)', () => {
  it('@Herodotus: his image is attached to the batch that uses it; the other prompts go in a batch without images', { timeout: 30_000 }, async () => {
    const { h, page } = await setup();
    const id = await h.start(USER_BATCH, AGENT);
    await finish(h, id);

    expect(page.sends).toHaveLength(2);
    const [withHero, rest] = page.sends;
    expect(withHero!.refs).toEqual([HERO]);
    expect(withHero!.prompts).toEqual([
      'the Nile at Memphis, a wooden sailing boat; Herodotus standing at the bow, mouth open in wonder',
      'Halicarnassus, a writing room at night; Herodotus sitting hunched at the table writing on a papyrus roll',
    ]);
    expect(withHero!.text).toMatch(/The attached image is a reference \(Herodotus\)/);
    expect(rest!.refs).toEqual([]);
    expect(rest!.prompts).toHaveLength(3);
    expect(rest!.text).not.toMatch(/attached image/);
    expect((await h.jobs(id)).map(j => j.status)).toEqual(Array(5).fill('succeeded'));
    expect(page.picker.chips).toEqual([]);
  });

  it('loading the batch checks the Flow project first: a missing @name stops it with what to do', async () => {
    const { h, page } = await setup(p => { p.picker.assets = []; });
    const r = await h.cmd('createBatch', { text: USER_BATCH, config: AGENT, start: true });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe('VALIDATION_FAILED');
    expect(r.error.diagnostics?.[0]?.message).toMatch(/no image named "Herodotus" in the open Flow project.*rename it "Herodotus"/);
    expect(page.sends).toEqual([]);
    expect(page.picker.isOpen).toBe(false);
  });

  it('upload from the extension, then run: the reference list turns green and the batch uses the uploaded picture', { timeout: 30_000 }, async () => {
    const { h, page } = await setup(p => { p.picker.assets = []; });
    expect(await h.ok('flowReferences', { names: ['Herodotus'] })).toEqual({ checked: true, missing: ['Herodotus'] });
    const png = btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a));
    expect(await h.ok('uploadReference', { name: 'Herodotus', mime: 'image/png', base64: png })).toMatchObject({ status: 'uploaded', title: 'Herodotus.png' });
    expect(page.picker.uploads.map(u => u.name)).toEqual(['Herodotus.png']);
    expect(await h.ok('flowReferences', { names: ['Herodotus'] })).toEqual({ checked: true, missing: [] });
    expect(await h.ok('uploadReference', { name: 'Herodotus', mime: 'image/png', base64: png })).toMatchObject({ status: 'exists' });
    expect(page.picker.uploads).toHaveLength(1);

    const id = await h.start(USER_BATCH, AGENT);
    await finish(h, id);
    expect(page.sends[0]!.refs).toEqual(['https://flow.google.com/asb/upload-1']);
  });

  it('upload problems come back as a readable error', async () => {
    const { h, page } = await setup();
    page.picker.rejectUpload = 'Upload failed. Please try again.';
    const r = await h.cmd('uploadReference', { name: 'Cleopatra', mime: 'image/png', base64: btoa('\u0089PNG') });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toMatch(/Flow did not take the upload: Upload failed/);
    page.open = false;
    expect(await h.ok('flowReferences', { names: ['Herodotus'] })).toEqual({ checked: false, missing: [] });
  });

  it('@name of an earlier prompt: that prompt\'s own result is attached to the later one', { timeout: 30_000 }, async () => {
    const { h, page } = await setup();
    const id = await h.start('#hero\na stickman hero, full body, plain background\n\n@hero walking on the beach at sunset', AGENT);
    await finish(h, id);
    expect(page.sends).toHaveLength(2);
    expect(page.sends[0]!.refs).toEqual([]);
    const jobs = await h.jobs(id);
    const heroSrc = `https://flow.google.com/asb/${decodeMediaRef(jobs[0]!.result!.outputs[0]!.mediaRef)!.mediaId.slice(0, 8)}`;
    expect(page.sends[1]!.refs).toEqual([heroSrc]);
    expect(page.sends[1]!.prompts).toEqual(['hero walking on the beach at sunset']);
    expect(jobs.map(j => j.status)).toEqual(['succeeded', 'succeeded']);
  });

  it('an image the user removed before sending is attached again; the send carries it', { timeout: 30_000 }, async () => {
    const { h, page } = await setup(p => { p.userSendAfterMs = 6_000; });
    const id = await h.start('@Herodotus reading a scroll', AGENT);
    expect(await h.runUntil(async () => page.picker.chips.length === 1, 60_000)).toBe(true);
    page.picker.clearChips();
    await finish(h, id);
    expect(page.sends).toHaveLength(1);
    expect(page.sends[0]!.refs).toEqual([HERO]);
  });

  it('an image the user attached by hand is never sent with the batch: the batch waits until it is removed', { timeout: 30_000 }, async () => {
    const { h, page } = await setup();
    page.picker.attachByHand('https://flow.google.com/asb/someone-else');
    const id = await h.start('a temple at dawn', AGENT);
    await h.runUntil(async () => false, 60_000);
    expect(page.sends).toEqual([]);
    expect((await h.jobs(id))[0]!.progress?.label).toMatch(/images attached that the extension did not add/);
    page.picker.clearChips();
    await finish(h, id);
    expect(page.sends[0]!.refs).toEqual([]);
  });
});
