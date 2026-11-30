/**
 * Google Flow assisted mode, system level: real orchestrator + Download Manager + IndexedDB, RoutingAdapter(FlowAssist over
 * FakeFlowTab, mock). The fake "user" presses Generate a few seconds after each prompt is prepared.
 */
import { describe, expect, it } from 'vitest';
import { Harness } from '../test/system-harness';
import { FakeFlowTab } from '../test/fakes/flow-tab';
import { FlowAssistAdapter } from '../adapters/flow-assist/adapter';
import { RoutingAdapter } from '../adapters/router';
import type { BatchId } from '../core/types';

const FLOW = { kind: 'image' as const, model: 'flow-nano-banana-2.1', aspect: '1:1' };

async function setup(tune: (f: FakeFlowTab) => void = () => undefined): Promise<{ h: Harness; flow: FakeFlowTab }> {
  let flow!: FakeFlowTab;
  const h = await Harness.create({
    wrapAdapter: mock => {
      flow ??= new FakeFlowTab(() => h.clock.now());
      return new RoutingAdapter(new FlowAssistAdapter(flow), mock);
    },
  });
  tune(flow);
  return { h, flow };
}

async function finish(h: Harness, id: BatchId, maxMs = 3_600_000): Promise<void> {
  expect(await h.runUntil(() => h.done(id), maxMs)).toBe(true);
  expect(await h.invariants(id)).toEqual([]);
}

describe('Google Flow assisted mode (system)', () => {
  it('runs a batch one prompt at a time; each image is generated once and saved as the original JPEG', async () => {
    const { h, flow } = await setup();
    const id = await h.start('a red apple on a white table\n\na green pear\n\na yellow banana', FLOW);
    const b0 = await h.batch(id);
    expect(b0?.config.scheduling.maxConcurrent).toBe(1);
    expect(b0?.config.scheduling.jobTimeoutMs).toBe(30 * 60_000);
    await finish(h, id);

    expect((await h.batch(id))?.status).toBe('completed');
    expect(flow.generations.map(g => g.prompt)).toEqual(['a red apple on a white table', 'a green pear', 'a yellow banana']);
    expect(flow.generations.every(g => g.model === 'Nano Banana 2.1' && g.aspect === '1:1')).toBe(true);
    expect(flow.prepareCalls).toBe(3);
    expect(flow.overwrittenWaiting).toBe(0);
    const tasks = await h.tasks(id);
    expect(tasks.filter(t => t.kind === 'output').map(t => t.status)).toEqual(['completed', 'completed', 'completed']);
    expect(tasks.every(t => t.filename.endsWith('.jpg'))).toBe(true);
    const jobs = await h.jobs(id);
    expect(jobs.every(j => j.result?.outputs[0]?.mime === 'image/jpeg' && j.result.outputs[0].mediaRef.startsWith('fa1m:'))).toBe(true);
  });

  it('demo/mock batches keep working next to a Flow batch', async () => {
    const { h, flow } = await setup();
    const a = await h.start('flow one\n\nflow two', FLOW);
    const b = await h.start('mock one\n\nmock two\n\nmock three', { kind: 'image', model: 'mock-image' });
    await finish(h, a);
    await finish(h, b);
    expect(flow.generations).toHaveLength(2);
    expect((await h.batch(b))?.counts.succeeded).toBe(3);
  });

  it('a worker kill or browser restart while waiting for the user neither re-prepares nor duplicates', async () => {
    const { h, flow } = await setup(f => { f.userClickAfterMs = 60_000; });
    const id = await h.start('first prompt\n\nsecond prompt', FLOW);
    await h.advance(10_000);
    expect(flow.prepareCalls).toBe(1);
    await h.restartWorker('wake');
    await h.advance(20_000);
    await h.restartWorker('startup', { browserRestart: true });
    await finish(h, id);
    expect(flow.generations.map(g => g.prompt)).toEqual(['first prompt', 'second prompt']);
    expect(flow.prepareCalls).toBe(2);
  });

  it('a kill while Flow is generating still collects the result once', async () => {
    const { h, flow } = await setup(f => { f.generationMs = 40_000; });
    const id = await h.start('slow one', FLOW);
    await h.advance(15_000);                 // user clicked at ~4 s; Flow is generating
    await h.restartWorker('wake');
    await finish(h, id);
    expect(flow.generations).toHaveLength(1);
    expect((await h.tasks(id)).filter(t => t.kind === 'output')).toHaveLength(1);
  });

  it('no Flow tab ⇒ the batch waits (NEEDS_SESSION) and resumes by itself when a tab is open', async () => {
    const { h, flow } = await setup(f => { f.open = false; });
    const id = await h.start('needs a tab', FLOW);
    await h.advance(5_000);
    const b = await h.batch(id);
    expect(b?.status).toBe('paused_system');
    expect(b?.pauseReason).toBe('NEEDS_SESSION');
    expect(flow.generations).toHaveLength(0);
    flow.open = true;
    await finish(h, id);
    expect(flow.generations).toHaveLength(1);
  });

  it('a Flow pop-up pauses the batch until it is closed', async () => {
    const { h, flow } = await setup(f => { f.overlay = 'A faster Flow Agent'; });
    const id = await h.start('blocked by a dialog', FLOW);
    await h.advance(5_000);
    expect((await h.batch(id))?.pauseReason).toBe('NEEDS_SESSION');
    flow.overlay = undefined;
    await finish(h, id);
    expect(flow.generations).toHaveLength(1);
  });

  it('if the user never presses Generate, the job times out after 30 min, its prompt is cleared, nothing is generated', { timeout: 30_000 }, async () => {
    const { h, flow } = await setup(f => { f.userClickAfterMs = false; });
    const id = await h.start('nobody clicks', FLOW);
    await h.advance(29 * 60_000);
    expect((await h.jobs(id))[0]?.progress?.label).toMatch(/Press Generate/);
    await h.runUntil(async () => (await h.jobs(id))[0]?.status !== 'running', 3 * 60 * 60_000, 60_000);
    const j = (await h.jobs(id))[0];
    expect(flow.generations).toHaveLength(0);
    expect(flow.clearCalls).toBeGreaterThan(0);
    expect(flow.box).toBe('');
    expect(['failed', 'pending']).toContain(j?.status);   // JOB_TIMEOUT is retryable: it may be prepared again later
    expect(await h.invariants(id)).toEqual([]);
  });

  it('a lost prepare reply is retried safely: the same prompt is reused and generated once', async () => {
    const { h, flow } = await setup(f => { f.loseNextPrepareReply = true; });
    const id = await h.start('flaky messaging', FLOW);
    await finish(h, id);
    expect(flow.prepareCalls).toBeGreaterThanOrEqual(2);
    expect(flow.generations).toHaveLength(1);
    expect((await h.batch(id))?.counts.succeeded).toBe(1);
  });

  it('a page reload before the click restores the prompt instead of failing', async () => {
    const { h, flow } = await setup(f => { f.userClickAfterMs = 30_000; });
    const id = await h.start('survives a reload', FLOW);
    await h.advance(8_000);
    flow.reload();
    await finish(h, id);
    expect(flow.prepareCalls).toBe(2);
    expect(flow.generations).toHaveLength(1);
  });

  it('a Flow generation failure fails the job without a download; Retry prepares it again', async () => {
    const { h, flow } = await setup(f => { f.failNext = 'Something went wrong. Try again.'; });
    const id = await h.start('will fail once', FLOW);
    await h.runUntil(async () => (await h.jobs(id))[0]?.status === 'failed', 600_000);
    const j = (await h.jobs(id))[0];
    expect(j?.lastError?.message).toMatch(/Flow: Something went wrong/);
    expect((await h.tasks(id)).filter(t => t.kind === 'output')).toHaveLength(0);
    await h.ok('retryJob', { batchId: id, jobId: j!.id });
    await finish(h, id);
    expect(flow.generations).toHaveLength(2);
    expect((await h.batch(id))?.counts.succeeded).toBe(1);
  });

  it('content-policy failures are reported as such', async () => {
    const { h } = await setup(f => { f.failNext = 'This prompt violates our policy'; });
    const id = await h.start('bad prompt', FLOW);
    await h.runUntil(async () => (await h.jobs(id))[0]?.status === 'failed', 600_000);
    expect((await h.jobs(id))[0]?.lastError?.code).toBe('CONTENT_POLICY');
  });

  it('"out of credits" puts the job back in the queue and pauses the batch; Resume finishes it', async () => {
    const { h, flow } = await setup(f => { f.failNext = 'You\'re out of credits. Upgrade your plan to keep creating.'; });
    const id = await h.start('needs credits', FLOW);
    await h.runUntil(async () => (await h.batch(id))?.status === 'paused_system', 600_000);
    const b = await h.batch(id);
    expect(b?.pauseReason).toBe('QUOTA_EXHAUSTED');
    const j = (await h.jobs(id))[0];
    expect(j?.status).toBe('pending');
    expect(j?.lastError?.code).toBe('QUOTA_EXHAUSTED');
    expect(await h.invariants(id)).toEqual([]);
    await h.ok('resumeBatch', { batchId: id });
    await finish(h, id);
    expect(flow.generations).toHaveLength(2);
    expect((await h.batch(id))?.counts.succeeded).toBe(1);
  });

  it('"too many requests" is retried automatically after a backoff', async () => {
    const { h, flow } = await setup(f => { f.failNext = 'Too many requests. Please try again later.'; });
    const id = await h.start('busy moment', FLOW);
    await finish(h, id);
    expect(flow.generations).toHaveLength(2);
    expect((await h.jobs(id))[0]?.status).toBe('succeeded');
  });

  it('a batch-wide style is wrapped around every prompt sent to Flow', async () => {
    const { h, flow } = await setup();
    const id = await h.start('a cat\n\na dog', { ...FLOW, adapterOptions: { stylePrefix: 'Watercolor painting of', styleSuffix: ', soft light' } });
    await finish(h, id);
    expect(flow.generations.map(g => g.prompt)).toEqual(['Watercolor painting of a cat, soft light', 'Watercolor painting of a dog, soft light']);
  });

  it('"Original only": when the original cannot be read, no preview is saved in its place', async () => {
    const { h } = await setup(f => { f.captureFails = true; });
    const id = await h.start('original please', { ...FLOW, adapterOptions: { originalOnly: true } });
    await h.runUntil(async () => (await h.jobs(id))[0]?.status === 'succeeded', 600_000);
    await h.advance(600_000);
    const out = (await h.tasks(id)).filter(x => x.kind === 'output');
    expect(out.some(t => t.status === 'completed')).toBe(false);
    expect(out.some(t => t.filename.endsWith('.webp'))).toBe(false);
    expect((await h.jobs(id))[0]?.result?.outputs[0]?.mediaRef.endsWith(':o')).toBe(true);
  });

  it('if the original download cannot be read, the preview (WebP) is saved instead', async () => {
    const { h } = await setup(f => { f.captureFails = true; });
    const id = await h.start('preview fallback', FLOW);
    await finish(h, id);
    const t = (await h.tasks(id)).find(x => x.kind === 'output');
    expect(t?.filename.endsWith('.webp')).toBe(true);
  });

  it('Stop while a prompt waits for the user clears it from Flow and generates nothing', async () => {
    const { h, flow } = await setup(f => { f.userClickAfterMs = false; });
    const id = await h.start('stop me', FLOW);
    await h.advance(5_000);
    await h.ok('stopBatch', { batchId: id });
    await h.runUntil(async () => (await h.batch(id))?.status === 'stopped', 600_000);
    expect(flow.box).toBe('');
    expect(flow.generations).toHaveLength(0);
  });

  it('rejects Flow batches it cannot run (video, unsupported aspect)', async () => {
    const { h } = await setup();
    const v = await h.cmd('createBatch', { text: 'x', config: { ...FLOW, kind: 'video' } });
    expect(v.ok).toBe(false);
    const a = await h.cmd('createBatch', { text: 'x', config: { ...FLOW, aspect: '21:9' } });
    expect(!a.ok && a.error.code).toBe('INVALID_CONFIG');
  });

  it('flowStatus reports the tab state', async () => {
    const { h, flow } = await setup();
    expect((await h.ok('flowStatus', {})).ready).toBe(true);
    flow.open = false;
    const s = await h.ok('flowStatus', {});
    expect(s.ready).toBe(false);
    expect(String(s.message)).toMatch(/Open a Google Flow project/);
  });

  it('export ZIP and restore work for Flow batches', async () => {
    const { h, flow } = await setup();
    const id = await h.start('zip me\n\nzip me too', FLOW);
    await finish(h, id);
    const z = await h.ok('exportZip', { batchId: id });
    expect(z).toBeTruthy();
    const r = await h.ok('restoreFromHistory', { batchId: id });
    const nid = r.batchId as BatchId;
    expect((await h.batch(nid))?.config.model).toBe('flow-nano-banana-2.1');
    await h.ok('startBatch', { batchId: nid });
    await finish(h, nid);
    expect(flow.generations).toHaveLength(4);
  });
});

describe('Google Flow single-keystroke (Enter) mode (system)', () => {
  const ENTER = { ...FLOW, adapterOptions: { submitMode: 'enter' } };

  it('each prompt brings the Flow tab forward and focuses the box; one press per image, never two at once', async () => {
    const { h, flow } = await setup();
    const id = await h.start('one\n\ntwo\n\nthree', ENTER);
    await h.advance(1_500);
    expect((await h.jobs(id))[0]?.progress?.label).toMatch(/Press Enter/);
    await finish(h, id);
    expect(flow.generations.map(g => g.prompt)).toEqual(['one', 'two', 'three']);
    expect(flow.modes).toEqual(['enter', 'enter', 'enter']);
    expect(flow.focusTabCalls).toBe(3);
    expect(flow.focusCalls).toBe(3);
    expect(flow.overlapping).toBe(0);
    expect(flow.overwrittenWaiting).toBe(0);
    const tasks = await h.tasks(id);
    expect(tasks.filter(t => t.kind === 'output').every(t => t.status === 'completed' && t.filename.endsWith('.jpg'))).toBe(true);
  });

  it('the Generate-button workflow stays the default without the option (fallback)', async () => {
    const { h, flow } = await setup();
    const id = await h.start('classic', FLOW);
    await finish(h, id);
    expect(flow.modes).toEqual([undefined]);
    expect(flow.focusTabCalls).toBe(0);
    expect(flow.focusCalls).toBe(0);
  });

  it('a reloaded tab gets the prompt back and is focused again', async () => {
    const { h, flow } = await setup(f => { f.userClickAfterMs = false; });
    const id = await h.start('reload me', ENTER);
    await h.advance(3_000);
    flow.reload();
    await h.advance(3_000);
    expect(flow.box).toBe('reload me');
    expect(flow.modes).toEqual(['enter', 'enter']);
    expect(flow.focusTabCalls).toBe(2);
    flow.userClickAfterMs = 1_000;
    await finish(h, id);
    expect(flow.generations).toHaveLength(1);
  });
});
