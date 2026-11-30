// @vitest-environment happy-dom
/**
 * Google Flow Agent batch mode, system level: real orchestrator + Download Manager + IndexedDB + FlowAssistAdapter, and the REAL
 * page logic (page.ts / agent.ts) over FakeFlowAgentPage (a happy-dom model of Flow's Agent mode). The simulated user sends each
 * batch with one genuine press; the extension never sends anything itself.
 */
import { describe, expect, it } from 'vitest';
import { Blob as NodeBlob } from 'node:buffer';
import { Harness } from '../test/system-harness';
import { FakeFlowAgentPage } from '../test/fakes/flow-agent-page';
import { FlowAssistAdapter } from '../adapters/flow-assist/adapter';
import { RoutingAdapter } from '../adapters/router';
import { AGENT20_PROMPTS } from '../adapters/flow-assist/fixtures/agent-validation-20';
import { decodeMediaRef } from '../adapters/flow-assist/shared';
import type { BatchId } from '../core/types';

// The DOM comes from happy-dom, but the extension's own code runs in a browser whose Blob has .stream() (ZIP export): use Node's.
globalThis.Blob = NodeBlob as unknown as typeof Blob;

const AGENT = (size = 20) => ({ kind: 'image' as const, model: 'flow-nano-banana-2.1', aspect: '1:1', adapterOptions: { submitMode: 'agent', agentBatchSize: size } });

async function setup(tune: (p: FakeFlowAgentPage) => void = () => undefined, layout: 'switch' | 'panel' | 'none' = 'switch'): Promise<{ h: Harness; page: FakeFlowAgentPage }> {
  let page!: FakeFlowAgentPage;
  const h = await Harness.create({
    wrapAdapter: mock => {
      page ??= new FakeFlowAgentPage(() => h.clock.now(), layout);
      return new RoutingAdapter(new FlowAssistAdapter(page), mock);
    },
  });
  tune(page);
  return { h, page };
}

async function finish(h: Harness, id: BatchId, maxMs = 3 * 3_600_000): Promise<void> {
  expect(await h.runUntil(() => h.done(id), maxMs)).toBe(true);
  expect(await h.invariants(id)).toEqual([]);
}

const savedIds = async (h: Harness, id: BatchId): Promise<string[]> =>
  (await h.jobs(id)).flatMap(j => j.result?.outputs.map(o => decodeMediaRef(o.mediaRef)?.mediaId ?? '?') ?? []);

const text = (ps: readonly string[]) => ps.join('\n\n');

describe('Google Flow Agent batch mode (system)', () => {
  it('the 20-prompt validation batch: one send, 20 originals, one per prompt, identical prompts get different images', { timeout: 30_000 }, async () => {
    const { h, page } = await setup();
    const id = await h.start(text(AGENT20_PROMPTS), AGENT());
    expect((await h.batch(id))?.config.scheduling.maxConcurrent).toBe(20);
    await finish(h, id);

    expect(page.sends).toHaveLength(1);
    expect(page.sends[0]!.prompts).toEqual([...AGENT20_PROMPTS]);               // word for word, in queue order
    expect(page.focusTabCalls).toBe(1);                                         // brought forward once, when the batch was ready
    const jobs = await h.jobs(id);
    expect(jobs.map(j => j.status)).toEqual(Array(20).fill('succeeded'));
    const ids = await savedIds(h, id);
    expect(ids).toHaveLength(20);
    expect(new Set(ids).size).toBe(20);                                         // never one image under two jobs
    expect(ids[9]).not.toBe(ids[10]);                                           // the two identical duck prompts
    const tasks = (await h.tasks(id)).filter(t => t.kind === 'output');
    expect(tasks).toHaveLength(20);
    expect(tasks.every(t => t.status === 'completed' && t.filename.endsWith('.jpg'))).toBe(true);
    expect(page.downloads).toHaveLength(20);
  });

  it('larger queues run in batches of the chosen size, one batch at a time, one send each', { timeout: 30_000 }, async () => {
    const { h, page } = await setup();
    const prompts = Array.from({ length: 25 }, (_, i) => `test subject number ${i + 1}, photograph.`);
    const id = await h.start(text(prompts), AGENT(10));
    await finish(h, id);
    expect(page.sends.map(s => s.prompts.length)).toEqual([10, 10, 5]);
    expect(page.sends.flatMap(s => s.prompts)).toEqual(prompts);
    expect((await h.jobs(id)).every(j => j.status === 'succeeded')).toBe(true);
    expect(new Set(await savedIds(h, id)).size).toBe(25);
    // a batch is only written after the previous one was fully resolved: never two sends while results are outstanding
    for (let k = 1; k < page.sends.length; k++) expect(page.sends[k]!.at - page.sends[k - 1]!.at).toBeGreaterThan(page.generationMs);
  });

  it('progress shows the batch number, prompt count and images received; it is never "done" because the Agent says so', async () => {
    const { h, page } = await setup(p => { p.userSendAfterMs = false; });
    const id = await h.start(text(AGENT20_PROMPTS.slice(0, 5)), AGENT());
    await h.advance(1_000);
    expect((await h.jobs(id))[0]?.progress?.label).toMatch(/Flow Agent batch 1: \d+ of up to 20 prompts collected/);
    await h.advance(6_000);
    expect((await h.jobs(id))[0]?.progress?.label).toBe('Flow Agent batch 1 (5 prompts) is ready: press Enter in the Flow tab to send it');
    expect(page.sends).toHaveLength(0);                                         // nothing is sent without the user
    page.userSendAfterMs = 0;
    await h.advance(page.generationMs + 3_000);
    const labels = (await h.jobs(id)).map(j => j.progress?.label ?? j.status);
    expect(labels.some(l => /Flow Agent batch 1: [0-4]\/5 images received/.test(l))).toBe(true);
    await finish(h, id);
  });

  it('a prompt the Agent left out goes into the next batch and is saved; nothing else is regenerated', async () => {
    const { h, page } = await setup(p => { p.dropOnSend = { 0: [3] }; });
    const prompts = AGENT20_PROMPTS.slice(0, 6);
    const id = await h.start(text(prompts), AGENT());
    await finish(h, id);
    expect(page.sends.map(s => s.prompts)).toEqual([[...prompts], [prompts[2]]]);
    expect((await h.jobs(id)).every(j => j.status === 'succeeded')).toBe(true);
    expect(new Set(await savedIds(h, id)).size).toBe(6);
  });

  it('a prompt missing in two batches fails (no endless retries); the others are saved', async () => {
    const { h, page } = await setup(p => { p.dropOnSend = { 0: [2], 1: [1] }; });
    const prompts = AGENT20_PROMPTS.slice(0, 4);
    const id = await h.start(text(prompts), AGENT());
    await finish(h, id);
    expect(page.sends).toHaveLength(2);
    const jobs = await h.jobs(id);
    expect(jobs.map(j => j.status)).toEqual(['succeeded', 'failed', 'succeeded', 'succeeded']);
    expect(jobs[1]?.lastError?.message).toMatch(/Flow Agent made no image for this prompt in 2 batches/);
  });

  it('a rewritten prompt is never saved under the original job; it is reported and the prompt is retried', async () => {
    const { h, page } = await setup(p => { p.rewriteOnSend = { 0: { 2: 'A swan gliding on a lake at dawn, photograph.' } }; });
    const prompts = AGENT20_PROMPTS.slice(0, 4);
    const id = await h.start(text(prompts), AGENT());
    await h.runUntil(async () => (await h.jobs(id)).some(j => /match no prompt/.test(j.progress?.label ?? '')), 600_000, 1_000);
    const rewrittenRow = page.rowIds.find(x => x)!;                             // newest rows include the rewritten one
    void rewrittenRow;
    await finish(h, id);
    expect(page.sends.map(s => s.prompts.length)).toEqual([4, 1]);
    expect(page.sends[1]!.prompts).toEqual([prompts[1]]);
    expect((await h.jobs(id)).every(j => j.status === 'succeeded')).toBe(true);
    const saved = new Set(await savedIds(h, id));
    const rewrittenId = [...document.querySelectorAll('.batch-container')]
      .find(r => r.textContent?.includes('A swan gliding'))?.querySelector('[data-media-id]')?.getAttribute('data-media-id');
    expect(rewrittenId).toBeTruthy();
    expect(saved.has(rewrittenId!)).toBe(false);
  });

  it('an extra duplicate result is ignored: each job keeps exactly one image', async () => {
    const { h, page } = await setup(p => { p.duplicateOnSend = { 0: [1] }; });
    const prompts = AGENT20_PROMPTS.slice(0, 3);
    const id = await h.start(text(prompts), AGENT());
    await finish(h, id);
    expect(page.rowsAdded).toBe(4);
    const ids = await savedIds(h, id);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    expect(page.sends).toHaveLength(1);
  });

  it('a refused prompt (error tile) fails with its classification and is not retried; the rest are saved', async () => {
    const { h, page } = await setup(p => { p.failOnSend = { 0: { 2: 'This prompt might violate our policies.' } }; });
    const prompts = AGENT20_PROMPTS.slice(0, 3);
    const id = await h.start(text(prompts), AGENT());
    await finish(h, id);
    const jobs = await h.jobs(id);
    expect(jobs.map(j => j.status)).toEqual(['succeeded', 'failed', 'succeeded']);
    expect(jobs[1]?.lastError?.code).toBe('CONTENT_POLICY');
    expect(page.sends).toHaveLength(1);
  });

  it('Stop before the user sends: the instruction is removed and nothing reaches Flow', async () => {
    const { h, page } = await setup(p => { p.userSendAfterMs = false; });
    const id = await h.start(text(AGENT20_PROMPTS.slice(0, 3)), AGENT());
    await h.advance(8_000);
    expect(page.editor.textContent).toMatch(/^Generate exactly 3 separate images/);
    await h.ok('stopBatch', { batchId: id });
    await h.runUntil(async () => (await h.batch(id))?.status === 'stopped', 600_000);
    expect(page.editor.textContent).toBe('');
    expect(page.sends).toHaveLength(0);
  });

  it('a reload before sending: the instruction is written again; still one send and one image per prompt', async () => {
    const { h, page } = await setup(p => { p.userSendAfterMs = 30_000; });
    const prompts = AGENT20_PROMPTS.slice(0, 4);
    const id = await h.start(text(prompts), AGENT());
    await h.advance(8_000);
    page.reload();
    expect(page.editor.textContent).toBe('');
    await finish(h, id);
    expect(page.sends).toHaveLength(1);
    expect(page.sends[0]!.prompts).toEqual(prompts);
    expect(new Set(await savedIds(h, id)).size).toBe(4);
  });

  it('history, ZIP export and restore work for Agent batches', { timeout: 30_000 }, async () => {
    const { h, page } = await setup();
    const id = await h.start(text(AGENT20_PROMPTS.slice(0, 3)), AGENT());
    await finish(h, id);
    expect(await h.ok('exportZip', { batchId: id })).toBeTruthy();
    const r = await h.ok('restoreFromHistory', { batchId: id });
    const nid = r.batchId as BatchId;
    expect((await h.batch(nid))?.config.adapterOptions).toMatchObject({ submitMode: 'agent' });
    await h.ok('startBatch', { batchId: nid });
    await finish(h, nid);
    expect(page.sends).toHaveLength(2);
    expect(new Set([...(await savedIds(h, id)), ...(await savedIds(h, nid))]).size).toBe(6);
  });
});

describe('Flow Agent batch mode: Flow\'s side-panel layout and Agent error replies (live 2026-12-01)', () => {
  const ERR = 'Something went wrong. Please try again.';

  it('side-panel layout (no Agent switch): the batch is written into the Agent panel and runs as before', async () => {
    const { h, page } = await setup(() => undefined, 'panel');
    const prompts = AGENT20_PROMPTS.slice(0, 6);
    const id = await h.start(text(prompts), AGENT());
    await finish(h, id);
    expect(page.sends).toHaveLength(1);
    expect(page.sends[0]!.prompts).toEqual(prompts);
    expect(new Set(await savedIds(h, id)).size).toBe(6);
  });

  it('the Agent replies "Something went wrong": the user is told, the prompts go into the next batch, one more press finishes them', async () => {
    const { h, page } = await setup(p => { p.errorOnSend = { 0: ERR }; }, 'panel');
    const prompts = AGENT20_PROMPTS.slice(0, 4);
    const id = await h.start(text(prompts), AGENT());
    const told = await h.runUntil(async () => (await h.jobs(id)).some(j => (j.progress?.label ?? '').includes(`Flow Agent replied with an error in Flow Agent batch 1 ("${ERR}")`)), 600_000, 1_000);
    expect(told).toBe(true);
    await finish(h, id);
    expect(page.sends.map(s => s.prompts)).toEqual([prompts, prompts]);
    expect((await h.jobs(id)).every(j => j.status === 'succeeded')).toBe(true);
    expect(new Set(await savedIds(h, id)).size).toBe(4);
  });

  it('an error after some images: the images that came are kept; only the rest are re-sent', async () => {
    const { h, page } = await setup(p => { p.errorOnSend = { 0: ERR }; p.errorAfterRows = 2; }, 'panel');
    const prompts = AGENT20_PROMPTS.slice(0, 5);
    const id = await h.start(text(prompts), AGENT());
    await finish(h, id);
    expect(page.sends).toHaveLength(2);
    expect(page.sends[1]!.prompts).toHaveLength(3);
    expect(new Set([...page.sends[0]!.prompts])).toEqual(new Set(prompts));
    expect((await h.jobs(id)).every(j => j.status === 'succeeded')).toBe(true);
    expect(new Set(await savedIds(h, id)).size).toBe(5);
  });

  it('the Agent errors in two batches: the jobs fail with the Agent\'s message (no endless loop)', async () => {
    const { h, page } = await setup(p => { p.errorOnSend = { 0: ERR, 1: ERR }; }, 'panel');
    const id = await h.start(text(AGENT20_PROMPTS.slice(0, 2)), AGENT());
    await finish(h, id);
    expect(page.sends).toHaveLength(2);
    const jobs = await h.jobs(id);
    expect(jobs.map(j => j.status)).toEqual(['failed', 'failed']);
    expect(jobs[0]?.lastError?.message).toBe(`Flow Agent made no image for this prompt in 2 batches. The Agent said: "${ERR}"`);
  });

  it('an old error in the chat history does not count against a new batch', async () => {
    const { h, page } = await setup(() => undefined, 'panel');
    page.say(ERR);                                                              // yesterday's reply, still in the chat
    const id = await h.start(text(AGENT20_PROMPTS.slice(0, 3)), AGENT());
    await finish(h, id);
    expect(page.sends).toHaveLength(1);
    expect((await h.jobs(id)).every(j => j.status === 'succeeded')).toBe(true);
  });

  it('no Flow Agent on the page: the prompts wait with a clear message; nothing is written or sent', async () => {
    const { h, page } = await setup(() => undefined, 'none');
    const id = await h.start(text(AGENT20_PROMPTS.slice(0, 2)), AGENT());
    await h.advance(10_000);
    expect((await h.jobs(id))[0]?.progress?.label).toMatch(/Flow Agent batch 1: 2 of up to 20 prompts collected\. Flow Agent is not available in the Flow tab/);
    expect(page.editor.textContent).toBe('');
    expect(page.sends).toHaveLength(0);
  });
});
