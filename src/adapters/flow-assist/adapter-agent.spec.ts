/** FlowAssistAdapter in Flow Agent batch mode, against a scripted bridge (the page side is covered by agent.spec.ts). */
import { describe, expect, it } from 'vitest';
import { FlowAssistAdapter, type FlowBridge } from './adapter';
import { decodeMediaRef, decodeRef, encodeRef, type CsReply, type CsRequest } from './shared';
import type { CallContext, GenerationRequest } from '../flow/FlowAdapter';
import { flowScheduling } from '../../background/settings';
import { defaultBatchConfig } from '../../core/engine/defaults';

const P = '06f4fa5f-fd70-40cb-ab59-743fad3faea2';
const JPEG = btoa(String.fromCharCode(0xff, 0xd8, 0xff, 0xe0));
const ctx = (key = 'k'): CallContext => ({ signal: new AbortController().signal, idempotencyKey: key, now: () => 0 });
const req = (o: Partial<GenerationRequest> = {}): GenerationRequest => ({
  kind: 'image', prompt: [{ t: 'text', text: '  a red   apple ' }], references: [], model: 'flow-nano-banana-2.1', aspect: '1:1',
  options: { jobLabel: 'prompt 1', submitMode: 'agent', agentBatchSize: 20 }, ...o,
});
const B = (o: Record<string, unknown> = {}) => ({ seq: 2, count: 20, size: 20, received: 7, unmatched: 0, sent: true, ...o });
const aref = (o: Record<string, unknown> = {}) => encodeRef({ project: P, prompt: 'a red apple', model: 'Nano Banana 2.1', aspect: '1:1', at: 5, before: [], j: 'job-1', a: 1, z: 20, ...o });

function bridge(replies: Partial<Record<CsRequest['op'], CsReply>>) {
  const sent: CsRequest[] = [];
  let focused = 0;
  const b: FlowBridge = {
    findTab: async project => (project && project !== P ? undefined : { tabId: 3, project: P }),
    send: async (_t, r) => {
      sent.push(r);
      const x = replies[r.op];
      if (!x) throw new Error(`unexpected ${r.op}`);
      return x;
    },
    captureDownload: async (_t, _id, trigger) => { await trigger(); return { base64: JPEG, mime: 'image/jpeg' }; },
    focusTab: async () => { focused++; },
  };
  return { b, sent, focused: () => focused };
}
const label = async (data: unknown): Promise<string> => {
  const r = await new FlowAssistAdapter(bridge({ agentStatus: { ok: true, data } }).b).poll(aref(), ctx());
  return r.kind === 'pending' ? r.progress?.label ?? '' : r.kind;
};

describe('FlowAssistAdapter, Flow Agent batch mode', () => {
  it('submit only enqueues the prompt: nothing is sent to Flow, nothing is focused; the reference marks the mode and the job', async () => {
    const x = bridge({ agentEnqueue: { ok: true, data: { project: P, at: 77, batch: 1, position: 3 } } });
    const out = await new FlowAssistAdapter(x.b).submit(req(), ctx('job-1'));
    expect(x.sent).toEqual([{ op: 'agentEnqueue', job: 'job-1', prompt: 'a red apple', model: 'Nano Banana 2.1', aspect: '1:1', size: 20 }]);
    expect(x.focused()).toBe(0);
    expect(decodeRef(out.kind === 'accepted' ? out.remoteRef : '')).toMatchObject({ a: 1, j: 'job-1', z: 20, at: 77 });
  });

  it('progress labels: batch number, prompt count, images received, unmatched results', async () => {
    expect(await label({ state: 'queued', batch: B({ count: 6, sent: false }) })).toBe('Flow Agent batch 2: 6 of up to 20 prompts collected');
    expect(await label({ state: 'waiting_user', batch: B({ sent: false }) })).toBe('Flow Agent batch 2 (20 prompts) is ready: press Enter in the Flow tab to send it');
    expect(await label({ state: 'generating', since: 1, batch: B() })).toBe('Flow Agent batch 2: 7/20 images received');
    expect(await label({ state: 'generating', since: 1, batch: B({ unmatched: 2 }) })).toBe('Flow Agent batch 2: 7/20 images received · 2 results match no prompt (rewritten by the Agent?) and are not saved');
  });

  it('a newly sealed batch brings the Flow tab forward and focuses the Agent box, once', async () => {
    const x = bridge({ agentStatus: { ok: true, data: { state: 'waiting_user', sealedNow: true, batch: B({ sent: false }) } }, focus: { ok: true, data: { focused: true } } });
    await new FlowAssistAdapter(x.b).poll(aref(), ctx());
    expect(x.focused()).toBe(1);
    expect(x.sent.map(s => s.op)).toEqual(['agentStatus', 'focus']);
  });

  it('done saves exactly the claimed result through the normal download path', async () => {
    const id = 'feedbeef-0000-4000-8000-000000000001';
    const x = bridge({ agentStatus: { ok: true, data: { state: 'done', mediaIds: [id], batch: B() } }, download: { ok: true, data: { clicked: true } } });
    const r = await new FlowAssistAdapter(x.b).poll(aref(), ctx());
    expect(r.kind === 'completed' && r.result.outputs.map(o => decodeMediaRef(o.mediaRef)?.mediaId)).toEqual([id]);
    expect(x.sent.map(s => s.op)).toEqual(['agentStatus', 'download']);
  });

  it('missing: put into the next batch on the first try; failed on the last try (policy when the Agent said so)', async () => {
    const first = bridge({ agentStatus: { ok: true, data: { state: 'missing', tries: 1, batch: B() } }, agentEnqueue: { ok: true, data: { project: P, at: 9, batch: 3, position: 1 } } });
    await expect(new FlowAssistAdapter(first.b).poll(aref(), ctx())).resolves.toMatchObject({ kind: 'pending', progress: { label: 'No image for this prompt in Flow Agent batch 2; it goes into the next batch' } });
    expect(first.sent[1]).toEqual({ op: 'agentEnqueue', job: 'job-1', prompt: 'a red apple', model: 'Nano Banana 2.1', aspect: '1:1', size: 20 });
    const last = bridge({ agentStatus: { ok: true, data: { state: 'missing', tries: 2, batch: B() } } });
    await expect(new FlowAssistAdapter(last.b).poll(aref(), ctx())).rejects.toMatchObject({ code: 'INVALID_REQUEST', acceptance: 'not_accepted' });
    const pol = bridge({ agentStatus: { ok: true, data: { state: 'missing', tries: 2, agentText: 'I cannot create that image because it violates our policy.', batch: B() } } });
    await expect(new FlowAssistAdapter(pol.b).poll(aref(), ctx())).rejects.toMatchObject({ code: 'CONTENT_POLICY' });
  });

  it('refusals keep the existing classification', async () => {
    const fail = (message: string, kind?: string) =>
      new FlowAssistAdapter(bridge({ agentStatus: { ok: true, data: { state: 'failed', message, ...(kind ? { kind } : {}), batch: B() } } }).b).poll(aref(), ctx());
    await expect(fail('This prompt might violate our policies.')).rejects.toMatchObject({ code: 'CONTENT_POLICY' });
    await expect(fail('You are out of credits', 'quota')).rejects.toMatchObject({ code: 'QUOTA_EXHAUSTED', acceptance: 'not_accepted' });
    await expect(fail('Too many requests', 'rate')).rejects.toMatchObject({ code: 'RATE_LIMITED', acceptance: 'not_accepted' });
  });

  it('lost page memory: the prompt is enqueued again; cancel goes to agentCancel', async () => {
    const x = bridge({ agentStatus: { ok: true, data: { state: 'lost' } }, agentEnqueue: { ok: true, data: { project: P, at: 9, batch: 1, position: 1 } }, agentCancel: { ok: true, data: { cancelled: true } } });
    await expect(new FlowAssistAdapter(x.b).poll(aref(), ctx())).resolves.toMatchObject({ progress: { label: 'Prompt restored to the next Flow Agent batch' } });
    await new FlowAssistAdapter(x.b).cancel(aref(), ctx());
    expect(x.sent.map(s => s.op)).toEqual(['agentStatus', 'agentEnqueue', 'agentCancel']);
  });

  it('classic modes are unchanged except for a per-submission claimant in the status check', async () => {
    const x = bridge({ status: { ok: true, data: { state: 'waiting_user' } } });
    const r = await new FlowAssistAdapter(x.b).poll(encodeRef({ project: P, prompt: 'a red apple', model: 'Nano Banana 2.1', aspect: '1:1', at: 42, before: [], j: 'k1' }), ctx());
    expect(r).toMatchObject({ progress: { label: 'Press Generate in the Flow tab' } });
    expect(x.sent[0]).toEqual({ op: 'status', prompt: 'a red apple', before: [], preparedAt: 42, claimant: 'k1|42' });
  });
});

describe('flowScheduling', () => {
  it('classic modes keep one job at a time; Agent mode runs a whole batch at once with a 60 min job timeout', () => {
    const s = defaultBatchConfig().scheduling;
    expect(flowScheduling(s)).toMatchObject({ maxConcurrent: 1, jobTimeoutMs: 30 * 60_000 });
    expect(flowScheduling(s, { submitMode: 'enter' })).toMatchObject({ maxConcurrent: 1, jobTimeoutMs: 30 * 60_000 });
    expect(flowScheduling(s, { submitMode: 'agent' })).toMatchObject({ maxConcurrent: 20, jobTimeoutMs: 60 * 60_000 });
    expect(flowScheduling(s, { submitMode: 'agent', agentBatchSize: 5 })).toMatchObject({ maxConcurrent: 5 });
  });
});
