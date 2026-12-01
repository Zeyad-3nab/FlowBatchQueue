/**
 * Startup recovery R6 with the production wiring: real orchestrator + IndexedDB, RoutingAdapter(FlowAssist over FakeFlowTab,
 * mock as the demo slot). The session requirement is decided per job by the adapter that owns it (Flow: yes; demo: no), and a
 * failed startup probe pauses a running batch as NEEDS_SESSION without touching its jobs (background-lifecycle §4 R6).
 */
import { describe, expect, it } from 'vitest';
import { Harness } from '../test/system-harness';
import { FakeFlowTab } from '../test/fakes/flow-tab';
import { FlowAssistAdapter } from '../adapters/flow-assist/adapter';
import { RoutingAdapter } from '../adapters/router';
import { Script } from '../adapters/mock/script';
import type { FlowAdapter } from '../adapters/flow/FlowAdapter';
import type { BatchId, Job } from '../core/types';

const FLOW = { kind: 'image' as const, model: 'flow-nano-banana-2.1', aspect: '1:1' };
const DEMO = { kind: 'image' as const, model: 'mock-image' };

/** The mock in the demo slot, reporting what the production demo adapter reports: no session needed. */
function asDemo(mock: FlowAdapter): FlowAdapter {
  return new Proxy(mock, {
    get(t, k) {
      if (k === 'capabilities') return () => ({ ...t.capabilities(), needsSession: false });
      const v = Reflect.get(t, k, t) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
}

async function setup(o: { script?: Script; tune?: (f: FakeFlowTab) => void } = {}): Promise<{ h: Harness; flow: FakeFlowTab }> {
  let flow!: FakeFlowTab;
  const h = await Harness.create({
    ...(o.script ? { script: o.script } : {}),
    wrapAdapter: mock => {
      flow ??= new FakeFlowTab(() => h.clock.now());
      return new RoutingAdapter(new FlowAssistAdapter(flow), asDemo(mock));
    },
  });
  o.tune?.(flow);
  return { h, flow };
}

const checksFailed = async (h: Harness, id: BatchId) =>
  (await h.store.recentJournal(10_000)).filter(r => r.batchId === id && r.type === 'session_check_failed');
const lineage = (jobs: Job[]) => jobs.map(j => ({ id: j.id, status: j.status, attempts: j.attempts, key: j.idempotencyKey, remoteRef: j.remoteRef }));

describe('startup recovery R6: per-job session check', () => {
  it('the router decides per job: Flow models need a session, demo models do not', async () => {
    const { h } = await setup();
    expect(h.sys.orchestrator.d.adapter.capabilities().needsSession).toBe(false);   // merged value: not every job
    expect(h.sys.orchestrator.needsSession('flow-nano-banana-2.1')).toBe(true);
    expect(h.sys.orchestrator.needsSession('mock-image')).toBe(false);
  });

  it('browser restart with a valid Flow session: the running Flow batch is re-checked, keeps running, nothing is duplicated', async () => {
    const { h, flow } = await setup({ tune: f => { f.userClickAfterMs = 30_000; } });
    const id = await h.start('first prompt\n\nsecond prompt', FLOW);
    await h.advance(10_000);
    const pings = flow.pings;
    await h.restartWorker('startup', { browserRestart: true });
    expect(flow.pings).toBeGreaterThan(pings);                                    // R6 ran for the Flow batch
    expect((await h.batch(id))?.status).toBe('running');
    expect(await checksFailed(h, id)).toEqual([]);
    expect(await h.runUntil(() => h.done(id), 3_600_000)).toBe(true);
    expect(await h.invariants(id)).toEqual([]);
    expect(flow.generations.map(g => g.prompt)).toEqual(['first prompt', 'second prompt']);
  });

  it('browser restart with the Flow tab gone: paused NEEDS_SESSION by the startup check, jobs untouched; reopening resumes once', async () => {
    const { h, flow } = await setup({ tune: f => { f.userClickAfterMs = 30_000; } });
    const id = await h.start('first prompt\n\nsecond prompt', FLOW);
    await h.advance(10_000);
    const before = lineage(await h.jobs(id));
    flow.open = false;
    await h.restartWorker('startup', { browserRestart: true });

    const b = await h.batch(id);
    expect(b).toMatchObject({ status: 'paused_system', pauseReason: 'NEEDS_SESSION' });
    expect((await checksFailed(h, id)).map(r => r.data)).toEqual([{ code: 'NO_SESSION', message: 'Open a Google Flow project tab (signed in).' }]);
    expect(lineage(await h.jobs(id))).toEqual(before);                            // same keys, attempts and refs: nothing reset
    expect(await h.invariants(id)).toEqual([]);

    await h.advance(120_000);                                                     // stays paused while the tab is missing
    expect((await h.batch(id))?.status).toBe('paused_system');
    expect(flow.generations).toHaveLength(0);

    flow.open = true;
    expect(await h.runUntil(() => h.done(id), 3_600_000)).toBe(true);
    expect((await h.batch(id))?.outcome).toBe('success');
    expect(await h.invariants(id)).toEqual([]);
    expect(flow.generations.map(g => g.prompt)).toEqual(['first prompt', 'second prompt']);
    expect(flow.overwrittenWaiting).toBe(0);
  });

  it('browser restart after a Flow layout change: the pause names the missing control; it resumes once Flow is usable', async () => {
    const { h, flow } = await setup({ tune: f => { f.userClickAfterMs = 30_000; } });
    const id = await h.start('only prompt', FLOW);
    await h.advance(10_000);
    flow.uiMissing = ['Flow\'s prompt box'];
    await h.restartWorker('startup', { browserRestart: true });
    expect(await h.batch(id)).toMatchObject({ status: 'paused_system', pauseReason: 'NEEDS_SESSION' });
    const [fail] = await checksFailed(h, id);
    expect(fail?.data).toMatchObject({ code: 'NO_SESSION', message: expect.stringMatching(/Flow's prompt box could not be found\. Reload the Flow tab; if this stays, Flow's page may have changed/) });
    flow.uiMissing = undefined;
    expect(await h.runUntil(() => h.done(id), 3_600_000)).toBe(true);
    expect(flow.generations.map(g => g.prompt)).toEqual(['only prompt']);
  });

  it('a demo-only batch is never checked or blocked, even with no Flow tab; a Flow batch in the same restart is paused', async () => {
    const { h, flow } = await setup({ script: new Script().latency({}, 15_000), tune: f => { f.userClickAfterMs = 30_000; } });
    const demo = await h.start('one\n\ntwo\n\nthree', DEMO);
    const fl = await h.start('flow prompt', FLOW);
    await h.advance(3_000);
    expect((await h.batch(demo))?.status).toBe('running');
    flow.open = false;
    await h.restartWorker('startup', { browserRestart: true });
    expect((await h.batch(demo))?.status).toBe('running');
    expect(await checksFailed(h, demo)).toEqual([]);
    expect((await h.batch(fl))?.status).toBe('paused_system');
    expect(await h.runUntil(() => h.done(demo), 900_000)).toBe(true);
    expect((await h.batch(demo))?.outcome).toBe('success');
    expect(await h.invariants(demo)).toEqual([]);
  });

  it('a demo-only batch makes no Flow call at all during startup recovery', async () => {
    const { h, flow } = await setup({ script: new Script().latency({}, 15_000) });
    const demo = await h.start('one\n\ntwo', DEMO);
    await h.advance(2_000);
    const calls = flow.findTabCalls;
    await h.restartWorker('startup', { browserRestart: true });
    expect(flow.findTabCalls).toBe(calls);
    expect((await h.batch(demo))?.status).toBe('running');
  });

  it('a user-paused Flow batch is left as it is (no startup check, no status change)', async () => {
    const { h, flow } = await setup({ tune: f => { f.userClickAfterMs = 30_000; } });
    const id = await h.start('first prompt\n\nsecond prompt', FLOW);
    await h.advance(10_000);
    await h.ok('pauseBatch', { batchId: id });
    flow.open = false;
    await h.restartWorker('startup', { browserRestart: true });
    expect((await h.batch(id))?.status).toBe('paused');
    expect(await checksFailed(h, id)).toEqual([]);
    expect(await h.invariants(id)).toEqual([]);
  });

  it('a worker wake (not a browser start) keeps the old behaviour: no startup check', async () => {
    const { h, flow } = await setup({ tune: f => { f.userClickAfterMs = 30_000; } });
    const id = await h.start('only prompt', FLOW);
    await h.advance(10_000);
    const pings = flow.pings;
    await h.restartWorker('wake');
    expect(flow.pings).toBe(pings);
    expect((await h.batch(id))?.status).toBe('running');
  });
});
