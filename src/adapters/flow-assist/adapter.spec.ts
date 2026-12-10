import { afterEach, describe, expect, it, vi } from 'vitest';
import { FlowAssistAdapter, promptText, type FlowBridge } from './adapter';
import { parsePrompts } from '../../core/prompt/parser';
import { RoutingAdapter } from '../router';
import { DemoAdapter } from '../demo/demo-adapter';
import { ChromeFlowBridge } from '../../infra/chrome/flow-bridge';
import {
  FLOW_MAX_REFS, base64ToBlob, decodeMediaRef, decodeRef, encodeMediaRef, encodeNameRef, encodeRef, projectOfUrl, sniffMime, type CsReply, type CsRequest,
} from './shared';
import type { CallContext, GenerationRequest } from '../flow/FlowAdapter';
import type { FlowError } from '../../core/types';

const P = '06f4fa5f-fd70-40cb-ab59-743fad3faea2';
const ctx = (signal = new AbortController().signal): CallContext => ({ signal, idempotencyKey: 'k', now: () => 0 });
const req = (o: Partial<GenerationRequest> = {}): GenerationRequest => ({
  kind: 'image', prompt: [{ t: 'text', text: '  a red   apple ' }], references: [], model: 'flow-nano-banana-2.1', aspect: '1:1', options: { jobLabel: 'prompt 1' }, ...o,
});
const JPEG = btoa(String.fromCharCode(0xff, 0xd8, 0xff, 0xe0));

function bridge(replies: Partial<Record<CsRequest['op'], CsReply | ((r: CsRequest) => CsReply)>>, o: { tab?: boolean; capture?: () => Promise<{ base64: string; mime: string }> } = {}) {
  const sent: CsRequest[] = [];
  const b: FlowBridge = {
    findTab: async project => (o.tab === false || (project && project !== P) ? undefined : { tabId: 3, project: P }),
    send: async (_t, r) => {
      sent.push(r);
      const x = replies[r.op];
      if (!x) throw new Error(`unexpected ${r.op}`);
      return typeof x === 'function' ? x(r) : x;
    },
    captureDownload: async (_t, _id, trigger) => { await trigger(); return o.capture ? o.capture() : { base64: JPEG, mime: 'image/jpeg' }; },
  };
  return { b, sent };
}

const ref = (over: Record<string, unknown> = {}) => encodeRef({ project: P, prompt: 'a red apple', model: 'Nano Banana 2.1', aspect: '1:1', at: 5, before: ['2eeba0ee-cfa6-447e-9b81-68bfc84d34f8'], ...over });

describe('FlowAssistAdapter', () => {
  it('capabilities: images only, @name reference images, not idempotent, abortable, needs a session', () => {
    const c = new FlowAssistAdapter(bridge({}).b).capabilities();
    expect(c).toMatchObject({ id: 'flow-assist', kinds: ['image'], submitIsIdempotent: false, supportsAbort: true, needsSession: true, maxReferencesPerJob: FLOW_MAX_REFS, referenceRoles: ['reference'] });
    expect(c.models.map(m => m.id)).toEqual(['flow-nano-banana-2.1', 'flow-nano-banana-pro', 'flow-nano-banana-2-lite']);
  });

  it.each([
    ['a boat; @Herodotus standing at the bow', 'a boat; Herodotus standing at the bow'],
    ['x (@Herodotus) y', 'x (Herodotus) y'],
    ['@Herodotus at the start', 'Herodotus at the start'],
    ['ends with @Herodotus.', 'ends with Herodotus.'],
    ['a @[Old Man] b, and "@Herodotus"', 'a Old Man b, and "Herodotus"'],
  ])('the prompt text sent to Flow writes each @tag as its name: %s', (src, want) => {
    expect(promptText(parsePrompts(src).prompts[0]!.segments)).toBe(want);
  });

  describe('reference images', () => {
    const PREP: CsReply = { ok: true, data: { project: P, before: [], preparedAt: 42 } };
    const withRefs = (o: Partial<GenerationRequest> = {}) => req({
      prompt: [{ t: 'text', text: 'a boat; ' }, { t: 'ref', role: 'reference', name: 'herodotus', raw: '@Herodotus' }, { t: 'text', text: ' at the bow, near ' }, { t: 'ref', role: 'reference', name: 'boat 1', raw: '@[Boat 1]' }],
      references: [{ role: 'reference', mediaRef: encodeNameRef('Herodotus') }, { role: 'reference', mediaRef: encodeMediaRef(P, 'feed0001-0000-4000-8000-000000000001') }],
      ...o,
    });

    it('the prompt reads the names; the images go along as Flow ingredients and are kept in the job reference', async () => {
      const { b, sent } = bridge({ prepare: PREP });
      const out = await new FlowAssistAdapter(b).submit(withRefs(), ctx());
      const refs = [{ name: 'Herodotus' }, { mediaId: 'feed0001-0000-4000-8000-000000000001', label: 'Boat 1' }];
      expect(sent[0]).toMatchObject({ op: 'prepare', prompt: 'a boat; Herodotus at the bow, near Boat 1', refs });
      expect(decodeRef(out.kind === 'accepted' ? out.remoteRef : '')?.r).toEqual(refs);
    });

    it('a prompt lost before it was sent is prepared again WITH its images; Agent batches get them too', async () => {
      const { b, sent } = bridge({ status: { ok: true, data: { state: 'lost' } }, prepare: PREP, agentEnqueue: { ok: true, data: { project: P, at: 5, batch: 1, position: 1 } } });
      const a = new FlowAssistAdapter(b);
      await a.poll(ref({ r: [{ name: 'Herodotus' }] }), ctx());
      expect(sent.find(x => x.op === 'prepare')).toMatchObject({ refs: [{ name: 'Herodotus' }] });
      await a.submit(withRefs({ options: { submitMode: 'agent' } }), ctx());
      expect(sent.find(x => x.op === 'agentEnqueue')).toMatchObject({ prompt: 'a boat; Herodotus at the bow, near Boat 1', refs: [{ name: 'Herodotus' }, { mediaId: 'feed0001-0000-4000-8000-000000000001' }] });
    });

    it.each([
      ['a result from another Flow project', withRefs({ references: [{ role: 'reference', mediaRef: encodeMediaRef('11111111-2222-4333-8444-555555555555', 'feed0001-0000-4000-8000-000000000001') }] })],
      ['a video frame role', withRefs({ references: [{ role: 'start', mediaRef: encodeNameRef('Herodotus') }] })],
      ['too many images', withRefs({ references: Array.from({ length: FLOW_MAX_REFS + 1 }, (_, i) => ({ role: 'reference' as const, mediaRef: encodeNameRef(`n${i}`) })) })],
    ])('rejects %s before touching Flow', async (_n, r) => {
      const { b, sent } = bridge({ prepare: PREP });
      await expect(new FlowAssistAdapter(b).submit(r, ctx())).rejects.toMatchObject({ code: 'INVALID_REQUEST', acceptance: 'not_accepted' });
      expect(sent.filter(x => x.op === 'prepare')).toEqual([]);
    });

    it('uploadNamedAsset sends the image to the Flow tab; bad input is refused before that', async () => {
      const { b, sent } = bridge({ uploadAsset: { ok: true, data: { status: 'uploaded', title: 'Herodotus.png', project: P } } });
      const a = new FlowAssistAdapter(b);
      const data = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' });
      expect(await a.uploadNamedAsset({ name: ' Herodotus ', mime: 'image/png', data }, ctx())).toEqual({ status: 'uploaded', title: 'Herodotus.png', project: P });
      expect(sent).toEqual([{ op: 'uploadAsset', name: 'Herodotus', mime: 'image/png', base64: btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47)) }]);
      await expect(a.uploadNamedAsset({ name: 'a:b', mime: 'image/png', data }, ctx())).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
      await expect(a.uploadNamedAsset({ name: 'x', mime: 'application/pdf', data }, ctx())).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
      expect(sent).toHaveLength(1);
      await expect(new FlowAssistAdapter(bridge({}, { tab: false }).b).uploadNamedAsset({ name: 'x', mime: 'image/png', data }, ctx())).rejects.toMatchObject({ code: 'NO_SESSION' });
    });

    it('a missing image reported by the page fails the job as REFERENCE_NOT_FOUND (nothing was generated)', async () => {
      const { b } = bridge({ prepare: { ok: false, code: 'NOT_FOUND', message: 'There is no image named "Herodotus" in this Flow project.' } });
      await expect(new FlowAssistAdapter(b).submit(withRefs(), ctx())).rejects.toMatchObject({ code: 'REFERENCE_NOT_FOUND', acceptance: 'not_accepted' });
    });

    it('checkNamedAssets asks the Flow tab; without a tab it reports "not checked"', async () => {
      const { b, sent } = bridge({ findAssets: { ok: true, data: { found: ['Herodotus'], missing: ['Cleo'] } } });
      expect(await new FlowAssistAdapter(b).checkNamedAssets(['Herodotus', 'Cleo'], ctx())).toEqual({ missing: ['Cleo'] });
      expect(sent).toEqual([{ op: 'findAssets', names: ['Herodotus', 'Cleo'] }]);
      expect(await new FlowAssistAdapter(bridge({}, { tab: false }).b).checkNamedAssets(['Herodotus'], ctx())).toBeUndefined();
      expect(await new RoutingAdapter(new FlowAssistAdapter(b), new DemoAdapter({ render: async () => new Blob(['png'], { type: 'image/png' }) }, () => 0, () => 0)).checkNamedAssets(['Herodotus'], ctx())).toEqual({ missing: ['Cleo'] });
    });
  });

  it('submit prepares the prompt (normalised) with Flow\'s labels and returns a stateless reference', async () => {
    const { b, sent } = bridge({ prepare: { ok: true, data: { project: P, before: ['2eeba0ee-cfa6-447e-9b81-68bfc84d34f8'], preparedAt: 42 } } });
    const out = await new FlowAssistAdapter(b).submit(req(), ctx());
    expect(sent[0]).toEqual({ op: 'prepare', prompt: 'a red apple', modelLabel: 'Nano Banana 2.1', aspect: '1:1', jobLabel: 'prompt 1' });
    expect(out.kind).toBe('accepted');
    const r = decodeRef(out.kind === 'accepted' ? out.remoteRef : '');
    expect(r).toEqual({ v: 1, project: P, prompt: 'a red apple', model: 'Nano Banana 2.1', aspect: '1:1', at: 42, before: ['2eeba0ee'], j: 'k' });   // j: one-to-one claims
  });

  it.each([
    ['references', req({ references: [{ role: 'reference', mediaRef: 'x' }] })],
    ['video', req({ kind: 'video' })],
    ['unknown model', req({ model: 'flow-nope' })],
    ['unsupported aspect', req({ aspect: '21:9' })],
    ['empty prompt', req({ prompt: [{ t: 'text', text: '   ' }] })],
  ])('submit rejects %s as INVALID_REQUEST, not accepted', async (_n, r) => {
    await expect(new FlowAssistAdapter(bridge({}).b).submit(r, ctx())).rejects.toMatchObject({ code: 'INVALID_REQUEST', acceptance: 'not_accepted' });
  });

  it('submit errors are never "accepted": Flow only generates after the user presses Generate', async () => {
    await expect(new FlowAssistAdapter(bridge({}, { tab: false }).b).submit(req(), ctx())).rejects.toMatchObject({ code: 'NO_SESSION', acceptance: 'not_accepted' });
    const busy = bridge({ prepare: { ok: false, code: 'BUSY', message: 'in use' } });
    await expect(new FlowAssistAdapter(busy.b).submit(req(), ctx())).rejects.toMatchObject({ code: 'NO_SESSION', acceptance: 'not_accepted' });
    const ui = bridge({ prepare: { ok: false, code: 'UI_CHANGED', message: 'no panel' } });
    await expect(new FlowAssistAdapter(ui.b).submit(req(), ctx())).rejects.toMatchObject({ code: 'TRANSIENT', acceptance: 'not_accepted' });
    const dead: FlowBridge = { ...busy.b, send: async () => { throw new Error('port closed'); } };
    await expect(new FlowAssistAdapter(dead).submit(req(), ctx())).rejects.toMatchObject({ code: 'NO_SESSION', acceptance: 'not_accepted' });
  });

  it('submit with an aborted signal (call timeout) is CANCELLED, not accepted', async () => {
    const ac = new AbortController(); ac.abort();
    await expect(new FlowAssistAdapter(bridge({}).b).submit(req(), ctx(ac.signal))).rejects.toMatchObject({ code: 'CANCELLED', acceptance: 'not_accepted' });
  });

  it('poll maps page states to pending labels, errors and completion', async () => {
    const a = (s: CsReply) => new FlowAssistAdapter(bridge({ status: s, prepare: { ok: true, data: { project: P, before: [], preparedAt: 9 } } }).b);
    await expect(a({ ok: true, data: { state: 'waiting_user' } }).poll(ref(), ctx())).resolves.toMatchObject({ kind: 'pending', progress: { label: 'Press Generate in the Flow tab' } });
    await expect(a({ ok: true, data: { state: 'generating' } }).poll(ref(), ctx())).resolves.toMatchObject({ kind: 'pending', progress: { label: 'Generating in Flow…' } });
    await expect(a({ ok: true, data: { state: 'failed', message: 'violates policy' } }).poll(ref(), ctx())).rejects.toMatchObject({ code: 'CONTENT_POLICY' });
    await expect(a({ ok: true, data: { state: 'failed', message: 'Something went wrong' } }).poll(ref(), ctx())).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(a({ ok: true, data: { state: 'lost' } }).poll(ref(), ctx())).resolves.toMatchObject({ kind: 'pending', progress: { label: expect.stringMatching(/restored/) } });
    await expect(new FlowAssistAdapter(bridge({}).b).poll('demo:xyz', ctx())).rejects.toMatchObject({ code: 'REFERENCE_NOT_FOUND' });
  });

  it('Flow failures map to the right engine codes, all proven not accepted', async () => {
    const a = (message: string) => new FlowAssistAdapter(bridge({ status: { ok: true, data: { state: 'failed', message } } }).b).poll(ref(), ctx());
    await expect(a('This prompt violates our policy')).rejects.toMatchObject({ code: 'CONTENT_POLICY', acceptance: 'not_accepted' });
    await expect(a('You are out of credits')).rejects.toMatchObject({ code: 'QUOTA_EXHAUSTED', acceptance: 'not_accepted' });
    await expect(a('Too many requests, slow down')).rejects.toMatchObject({ code: 'RATE_LIMITED', acceptance: 'not_accepted' });
    await expect(a('Generation failed')).rejects.toMatchObject({ code: 'INVALID_REQUEST', acceptance: 'not_accepted' });
  });

  it('original only: two tries at the original, never the preview; the media reference remembers it', async () => {
    const id = 'feedbeef-0000-4000-8000-000000000001';
    let tries = 0;
    const x = bridge({ status: { ok: true, data: { state: 'done', mediaIds: [id] } }, download: { ok: true, data: {} } }, { capture: async () => { tries++; throw new Error('no download'); } });
    const r = await new FlowAssistAdapter(x.b).poll(ref({ o: 1 }), ctx());
    expect(tries).toBe(2);
    expect(x.sent.some(s => s.op === 'preview')).toBe(false);
    expect(r.kind === 'completed' && r.result.outputs[0]).toMatchObject({ mediaRef: encodeMediaRef(P, id, true) });
    expect(r.kind === 'completed' && r.result.outputs[0]?.bytes).toBeUndefined();
    await expect(new FlowAssistAdapter(x.b).fetchAsset({ mediaRef: encodeMediaRef(P, id, true) }, ctx())).rejects.toBeDefined();
  });

  it('submit wraps the batch style around the prompt', async () => {
    const { b, sent } = bridge({ prepare: { ok: true, data: { project: P, before: [], preparedAt: 1 } } });
    const out = await new FlowAssistAdapter(b).submit(req({ options: { jobLabel: 'p', stylePrefix: ' Oil painting: ', styleSuffix: 'dramatic light' } }), ctx());
    expect(sent[0]).toMatchObject({ op: 'prepare', prompt: 'Oil painting: a red apple dramatic light' });
    expect(out.kind === 'accepted' && decodeRef(out.remoteRef)?.prompt).toBe('Oil painting: a red apple dramatic light');
  });

  it('poll for a project whose tab is closed ⇒ NO_SESSION (the batch waits)', async () => {
    await expect(new FlowAssistAdapter(bridge({}).b).poll(ref({ project: 'ffffffff-0000-0000-0000-000000000000' }), ctx())).rejects.toMatchObject({ code: 'NO_SESSION' });
  });

  it('done: the original JPEG via the Download button; else the WebP preview; else no bytes', async () => {
    const id = 'feedbeef-0000-4000-8000-000000000001';
    const status: CsReply = { ok: true, data: { state: 'done', mediaIds: [id] } };
    const ok = bridge({ status, download: { ok: true, data: { clicked: true } } });
    const r1 = await new FlowAssistAdapter(ok.b).poll(ref(), ctx());
    expect(ok.sent.map(s => s.op)).toEqual(['status', 'download']);
    expect(r1.kind === 'completed' && r1.result.outputs[0]).toMatchObject({ kind: 'image', mime: 'image/jpeg', mediaRef: encodeMediaRef(P, id) });

    const pv = bridge({ status, download: { ok: true, data: {} }, preview: { ok: true, data: { base64: btoa('RIFF0000WEBPVP8 '), mime: 'image/webp' } } }, { capture: async () => { throw new Error('no download'); } });
    const r2 = await new FlowAssistAdapter(pv.b).poll(ref(), ctx());
    expect(r2.kind === 'completed' && r2.result.outputs[0]).toMatchObject({ mime: 'image/webp', displayName: 'preview' });

    const none = bridge({ status, download: { ok: true, data: {} }, preview: { ok: false, code: 'NOT_FOUND', message: 'gone' } }, { capture: async () => { throw new Error('no download'); } });
    const r3 = await new FlowAssistAdapter(none.b).poll(ref(), ctx());
    expect(r3.kind === 'completed' && r3.result.outputs[0]?.bytes).toBeUndefined();
  });

  it('fetchAsset re-acquires through the same tab; cancel clears or reports that it cannot', async () => {
    const { b } = bridge({ download: { ok: true, data: {} }, clear: r => (r.op === 'clear' && r.prompt === 'a red apple' ? { ok: true, data: { cleared: true } } : { ok: false, code: 'REFUSED', message: 'no' }) });
    const a = new FlowAssistAdapter(b);
    expect((await a.fetchAsset({ mediaRef: encodeMediaRef(P, 'feedbeef-1') }, ctx())).type).toBe('image/jpeg');
    await expect(a.fetchAsset({ mediaRef: 'demo:1#0' }, ctx())).rejects.toMatchObject({ code: 'REFERENCE_NOT_FOUND' });
    await expect(a.cancel(ref(), ctx())).resolves.toBeUndefined();
    await expect(a.cancel(ref({ prompt: 'other' }), ctx())).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('connect reports why Flow is not ready', async () => {
    const mk = (data: unknown) => new FlowAssistAdapter(bridge({ ping: { ok: true, data } }).b);
    await expect(mk({ project: P, ready: true, busy: false }).connect(ctx())).resolves.toMatchObject({ sessionId: `flow:${P}` });
    await expect(mk({ ready: false }).connect(ctx())).rejects.toMatchObject({ code: 'NO_SESSION' });
    await expect(mk({ project: P, ready: true, overlay: 'Changelog' }).connect(ctx())).rejects.toMatchObject({ message: expect.stringMatching(/Close the dialog/) });
    await expect(mk({ project: P, ready: true, busy: true }).connect(ctx())).rejects.toMatchObject({ message: expect.stringMatching(/other text/) });
    await expect(new FlowAssistAdapter(bridge({}, { tab: false }).b).connect(ctx())).rejects.toMatchObject({ code: 'NO_SESSION' });
  });
});

describe('RoutingAdapter', () => {
  const demo = new DemoAdapter({ render: async () => new Blob(['png'], { type: 'image/png' }) }, () => 0, () => 0);
  it('routes by model on submit and by reference prefix afterwards; merges models', async () => {
    const { b, sent } = bridge({ prepare: { ok: true, data: { project: P, before: [], preparedAt: 1 } }, status: { ok: true, data: { state: 'waiting_user' } } });
    const r = new RoutingAdapter(new FlowAssistAdapter(b), demo);
    expect(r.capabilities().models.map(m => m.id)).toEqual(['flow-nano-banana-2.1', 'flow-nano-banana-pro', 'flow-nano-banana-2-lite', 'demo-image', 'demo-video']);
    expect(r.capabilities()).toMatchObject({ id: 'flow+demo', submitIsIdempotent: false, supportsAbort: true, needsSession: false });
    const f = await r.submit(req(), ctx());
    const d = await r.submit(req({ model: 'demo-image' }), ctx());
    expect(f.kind === 'accepted' && f.remoteRef.startsWith('fa1:')).toBe(true);
    expect(d.kind === 'accepted' && d.remoteRef.startsWith('demo:')).toBe(true);
    await r.poll(f.kind === 'accepted' ? f.remoteRef : '', ctx());
    await r.poll(d.kind === 'accepted' ? d.remoteRef : '', ctx());
    expect(sent.map(s => s.op)).toEqual(['prepare', 'status']);   // the demo job never touched the Flow tab
  });
});

describe('shared codec', () => {
  it('references round-trip and reject garbage', () => {
    expect(decodeRef(ref())?.prompt).toBe('a red apple');
    expect(decodeRef('fa1:!!!')).toBeUndefined();
    expect(decodeRef('demo:abc')).toBeUndefined();
    expect(decodeMediaRef(encodeMediaRef(P, 'abc-1'))).toEqual({ project: P, mediaId: 'abc-1', originalOnly: false });
    expect(decodeMediaRef(encodeMediaRef(P, 'abc-1', true))).toEqual({ project: P, mediaId: 'abc-1', originalOnly: true });
    expect(decodeMediaRef('fa1m:bad')).toBeUndefined();
    expect(projectOfUrl(`https://flow.google.com/project/${P}?x=1`)).toBe(P);
    expect(projectOfUrl('https://flow.google.com/')).toBeUndefined();
    expect(projectOfUrl('https://evil.example/project/0123456789')).toBeUndefined();
  });

  it('sniffs JPEG / PNG / WebP and rebuilds blobs', async () => {
    expect(sniffMime(JPEG, 'x')).toBe('image/jpeg');
    expect(sniffMime(btoa('\u0089PNG\r\n'), 'x')).toBe('image/png');
    expect(sniffMime(btoa('RIFF0000WEBPVP8 '), 'x')).toBe('image/webp');
    expect(sniffMime(btoa('hello'), 'image/gif')).toBe('image/gif');
    const b = base64ToBlob(JPEG, 'image/jpeg');
    expect(new Uint8Array(await b.arrayBuffer())[0]).toBe(0xff);
  });
});

describe('ChromeFlowBridge download capture', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  function stubChrome(fetchReply: unknown) {
    const calls: string[] = [];
    vi.stubGlobal('chrome', {
      tabs: {
        sendMessage: vi.fn(async (_tab: number, m: { req: CsRequest }) => { calls.push(m.req.op === 'fetchBlob' && m.req.mediaId ? 'fetchBlob+verify' : m.req.op); return m.req.op === 'fetchBlob' ? fetchReply : { ok: true, data: { clicked: true } }; }),
        query: vi.fn(async () => [
          { id: 1, url: 'https://flow.google.com/', active: true },
          { id: 2, url: `https://flow.google.com/project/${P}`, active: false, lastAccessed: 5 },
        ]),
      },
      downloads: { cancel: vi.fn(async () => { calls.push('cancel'); }), erase: vi.fn(async () => { calls.push('erase'); return []; }) },
    });
    return calls;
  }
  const item = (o: Partial<chrome.downloads.DownloadItem> = {}) => ({ id: 77, url: 'blob:https://flow.google.com/abc', filename: 'Donkeys_feedbeef.jpg', ...o }) as chrome.downloads.DownloadItem;

  it('takes the bytes of Flow\'s own download, then cancels and erases it', async () => {
    const calls = stubChrome({ ok: true, data: { base64: JPEG, mime: 'image/jpeg' } });
    const br = new ChromeFlowBridge();
    let triggered = false;
    const p = br.captureDownload(2, 'feedbeef-0000-4000-8000-000000000001', async () => { triggered = true; }, new AbortController().signal);
    expect(triggered).toBe(true);                 // Flow's Download button pressed; Chrome now asks us for a filename
    const suggest = vi.fn();
    expect(br.onDeterminingFilename(item(), suggest)).toBe(true);
    await expect(p).resolves.toEqual({ base64: JPEG, mime: 'image/jpeg' });
    expect(calls).toEqual(['fetchBlob', 'cancel', 'erase']);
    expect(suggest).toHaveBeenCalledOnce();
  });

  it('leaves unrelated downloads alone; a Flow download it could not read is cancelled too (no stray copy in Downloads)', async () => {
    const calls = stubChrome({ ok: false, code: 'REFUSED', message: 'revoked' });
    const br = new ChromeFlowBridge();
    expect(br.onDeterminingFilename(item(), vi.fn())).toBe(false);                                       // nothing pending
    const p = br.captureDownload(2, 'feedbeef-0000-4000-8000-000000000001', async () => undefined, new AbortController().signal);
    expect(br.onDeterminingFilename(item({ url: 'https://example.com/a.jpg' }), vi.fn())).toBe(false);   // not a Flow blob
    expect(br.onDeterminingFilename(item({ byExtensionId: 'us' }), vi.fn())).toBe(false);                // our own download
    const suggest = vi.fn();
    expect(br.onDeterminingFilename(item(), suggest)).toBe(true);
    await expect(p).rejects.toThrow(/revoked/);
    expect(calls).toEqual(['fetchBlob', 'cancel', 'erase']);   // live 2026-12-03: each failed try had left a copy in Downloads
    expect(suggest).toHaveBeenCalledOnce();
  });

  it('a file named for the result is taken without the picture check; one named otherwise is checked against the preview', async () => {
    const calls = stubChrome({ ok: true, data: { base64: JPEG, mime: 'image/jpeg' } });
    const br = new ChromeFlowBridge();
    const p1 = br.captureDownload(2, 'feedbeef-0000-4000-8000-000000000001', async () => undefined, new AbortController().signal);
    expect(br.onDeterminingFilename(item(), vi.fn())).toBe(true);                                       // "Donkeys_feedbeef.jpg"
    await p1;
    const p2 = br.captureDownload(2, 'feedbeef-0000-4000-8000-000000000001', async () => undefined, new AbortController().signal);
    expect(br.onDeterminingFilename(item({ filename: 'image.jpg' }), vi.fn())).toBe(true);              // the only capture waiting
    await p2;
    expect(calls.filter(c => c.startsWith('fetchBlob'))).toEqual(['fetchBlob', 'fetchBlob+verify']);
  });

  it('times out when Flow starts no download', async () => {
    stubChrome({});
    vi.useFakeTimers();
    const br = new ChromeFlowBridge();
    const p = br.captureDownload(2, 'feedbeef-1', async () => undefined, new AbortController().signal);
    const check = expect(p).rejects.toThrow(/did not start a download/);
    await vi.advanceTimersByTimeAsync(20_001);
    await check;
  });

  it('findTab picks a project tab (the given project, else the most recent)', async () => {
    stubChrome({});
    const br = new ChromeFlowBridge();
    await expect(br.findTab()).resolves.toEqual({ tabId: 2, project: P });
    await expect(br.findTab(P)).resolves.toEqual({ tabId: 2, project: P });
    await expect(br.findTab('other')).resolves.toBeUndefined();
  });

  it('send maps a missing content script to NO_SESSION with a reload hint', async () => {
    vi.stubGlobal('chrome', { tabs: { sendMessage: vi.fn(async () => { throw new Error('Could not establish connection. Receiving end does not exist.'); }) } });
    const e = await new ChromeFlowBridge().send(2, { op: 'ping' }, new AbortController().signal).catch((x: FlowError) => x);
    expect(e).toMatchObject({ code: 'NO_SESSION', message: expect.stringMatching(/Reload the Google Flow tab/) });
  });
});

describe('FlowAssistAdapter single-keystroke mode', () => {
  const PREP = { ok: true as const, data: { project: P, before: [], preparedAt: 9 } };
  const enterReq = () => req({ options: { jobLabel: 'prompt 1', submitMode: 'enter' } });

  it('prepares in Enter mode, then brings the tab forward and focuses the prompt box; the reference remembers the mode', async () => {
    const { b, sent } = bridge({ prepare: PREP, focus: { ok: true, data: { focused: true } } });
    const order: string[] = [];
    b.focusTab = async id => { order.push(`tab ${id}`); };
    const send = b.send.bind(b);
    b.send = async (t, r, s) => { order.push(r.op); return send(t, r, s); };
    const out = await new FlowAssistAdapter(b).submit(enterReq(), ctx());
    expect(sent[0]).toMatchObject({ op: 'prepare', mode: 'enter' });
    expect(order).toEqual(['prepare', 'tab 3', 'focus']);
    expect(decodeRef(out.kind === 'accepted' ? out.remoteRef : '')?.e).toBe(1);
  });

  it('a failure to focus never fails the (already prepared) job', async () => {
    const { b } = bridge({ prepare: PREP, focus: { ok: false, code: 'UI_CHANGED', message: 'x' } });
    b.focusTab = async () => { throw new Error('No tab with id: 3'); };
    await expect(new FlowAssistAdapter(b).submit(enterReq(), ctx())).resolves.toMatchObject({ kind: 'accepted' });
  });

  it('without the option nothing is focused and the prepare request is unchanged (Generate-button fallback)', async () => {
    const { b, sent } = bridge({ prepare: PREP });
    let focused = 0;
    b.focusTab = async () => { focused++; };
    const out = await new FlowAssistAdapter(b).submit(req(), ctx());
    expect(sent.map(s => s.op)).toEqual(['prepare']);
    expect(sent[0]).not.toHaveProperty('mode');
    expect(focused).toBe(0);
    expect(decodeRef(out.kind === 'accepted' ? out.remoteRef : '')?.e).toBeUndefined();
  });

  it('poll labels and the restore after a lost prompt follow the mode', async () => {
    const { b, sent } = bridge({ status: { ok: true, data: { state: 'waiting_user' } }, prepare: PREP, focus: { ok: true, data: { focused: true } } });
    const a = new FlowAssistAdapter(b);
    await expect(a.poll(ref({ e: 1 }), ctx())).resolves.toMatchObject({ progress: { label: 'Press Enter in the Flow tab' } });
    const lost = bridge({ status: { ok: true, data: { state: 'lost' } }, prepare: PREP, focus: { ok: true, data: { focused: true } } });
    await expect(new FlowAssistAdapter(lost.b).poll(ref({ e: 1 }), ctx())).resolves.toMatchObject({ progress: { label: /Press Enter/ } });
    expect(lost.sent.map(s => s.op)).toEqual(['status', 'prepare', 'focus']);
    expect(lost.sent[1]).toMatchObject({ mode: 'enter' });
    void sent;
  });
});
