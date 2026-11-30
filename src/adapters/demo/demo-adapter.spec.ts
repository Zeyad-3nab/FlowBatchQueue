import { describe, expect, it } from 'vitest';
import { DemoAdapter, hash32, type DemoRenderer } from './demo-adapter';
import type { GenerationRequest } from '../flow/FlowAdapter';

const renderer: DemoRenderer = { async render(o) { return new Blob([`${o.kind}:${o.seed}:${o.text}`], { type: 'image/png' }); } };
const req = (text: string, kind: 'image' | 'video' = 'image'): GenerationRequest => ({ kind, prompt: [{ t: 'text', text }], references: [], model: 'demo-image', aspect: '16:9', options: {} });
const ctx = (key = 'b:p0v1:s1') => ({ signal: new AbortController().signal, idempotencyKey: key, now: () => 0 });

describe('DemoAdapter', () => {
  it('accepts, reports progress, then completes with a PNG — and a NEW instance can finish the job (stateless)', async () => {
    let now = 1_000;
    const a = new DemoAdapter(renderer, () => now, () => 0.5);
    const s = await a.submit(req('a red fox'), ctx());
    expect(s.kind).toBe('accepted');
    if (s.kind !== 'accepted') return;
    now += 1_000;
    const p1 = await a.poll(s.remoteRef);
    expect(p1.kind).toBe('pending');
    now += 10_000;
    const fresh = new DemoAdapter(renderer, () => now); // worker restarted: nothing remembered
    const p2 = await fresh.poll(s.remoteRef);
    expect(p2.kind).toBe('completed');
    if (p2.kind !== 'completed') return;
    const o = p2.result.outputs[0]!;
    expect(o.mime).toBe('image/png');
    expect(await o.bytes!.text()).toContain('a red fox');
    // the stored bytes can be re-acquired from the mediaRef alone
    expect(await (await fresh.fetchAsset({ mediaRef: o.mediaRef })).text()).toBe(await o.bytes!.text());
  });

  it('non-ASCII prompts survive the remoteRef round trip', async () => {
    let now = 0;
    const a = new DemoAdapter(renderer, () => now, () => 0);
    const s = await a.submit(req('قطة في الثلج 🐱 雪'), ctx());
    now = 1e9;
    const p = s.kind === 'accepted' ? await a.poll(s.remoteRef) : undefined;
    expect(p?.kind === 'completed' && await p.result.outputs[0]!.bytes!.text()).toContain('قطة في الثلج 🐱 雪');
  });

  it('declares honest capabilities: not idempotent, no session, never touches the network', async () => {
    const a = new DemoAdapter(renderer, () => 0);
    const c = a.capabilities();
    expect(c.submitIsIdempotent).toBe(false);
    expect(c.needsSession).toBe(false);
    await expect(a.poll('https://example.com/x')).rejects.toMatchObject({ code: 'REFERENCE_NOT_FOUND' });
    expect(hash32('x')).toBe(hash32('x'));
  });

  it('an aborted submit is provably not accepted', async () => {
    const ac = new AbortController(); ac.abort();
    await expect(new DemoAdapter(renderer, () => 0).submit(req('x'), { ...ctx(), signal: ac.signal })).rejects.toMatchObject({ code: 'CANCELLED', acceptance: 'not_accepted' });
  });
});
