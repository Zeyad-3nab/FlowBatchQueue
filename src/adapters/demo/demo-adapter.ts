/**
 * DemoAdapter: the adapter shipped in the extension build until gate G1 decides on a real route.
 * It makes NO network request. It is stateless — everything needed to answer `poll` is encoded in the remoteRef — so a
 * service-worker restart mid-job loses nothing. Outputs are PNG images drawn locally (a "storyboard" card for video batches).
 */
import type { AssetRef, FlowError } from '../../core/types';
import type {
  AdapterCapabilities, AdapterResult, CallContext, FlowAdapter, GenerationRequest, PollOutcome, SessionInfo, SubmitOutcome,
} from '../flow/FlowAdapter';

export interface DemoRenderer {
  render(o: { text: string; seed: number; kind: 'image' | 'video'; aspect: string; refs: number }): Promise<Blob>;
}

export const DEMO_MODELS = [
  { id: 'demo-image', kind: 'image' as const, label: 'Demo image (local drawing)' },
  { id: 'demo-video', kind: 'video' as const, label: 'Demo video (storyboard card)' },
];

export function demoCapabilities(): AdapterCapabilities {
  return {
    id: 'demo', kinds: ['image', 'video'], needsSession: false,
    submitIsIdempotent: false, supportsAbort: true, supportsDirectUrl: false,
    maxReferencesPerJob: 100, referenceLimits: { image: { perSlot: 100, total: 100 }, video: { refs: 8 } },
    referenceRoles: ['reference', 'start', 'end'], models: DEMO_MODELS,
  };
}

/** FNV-1a, for deterministic colours per prompt. */
export function hash32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

function b64urlEncode(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(s: string): string {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0)));
}

interface RefPayload { t: string; k: 'image' | 'video'; a: string; c: number; d: number; s: number; r: number }

const err = (code: FlowError['code'], message: string, acceptance?: 'not_accepted' | 'unknown'): FlowError => ({ code, message, ...(acceptance ? { acceptance } : {}) });

export class DemoAdapter implements FlowAdapter {
  constructor(private readonly renderer: DemoRenderer, private readonly now: () => number, private readonly rand: () => number = Math.random) {}

  capabilities(): AdapterCapabilities { return demoCapabilities(); }

  async connect(): Promise<SessionInfo> { return { sessionId: 'demo', accountLabel: 'Demo (offline)' }; }
  async listAssets(): Promise<AssetRef[]> { return []; }
  async uploadAsset(): Promise<AssetRef> { throw err('INVALID_REQUEST', 'The demo adapter has no asset library.'); }

  async submit(req: GenerationRequest, ctx: CallContext): Promise<SubmitOutcome> {
    if (ctx.signal.aborted) throw err('CANCELLED', 'aborted before sending', 'not_accepted');
    const text = req.prompt.map(s => (s.t === 'text' ? s.text : `@${s.name}`)).join('').trim().slice(0, 400);
    const base = req.kind === 'video' ? 12_000 : 3_000;
    const p: RefPayload = { t: text, k: req.kind, a: req.aspect, c: this.now(), d: base + Math.floor(this.rand() * base), s: hash32(`${ctx.idempotencyKey}|${text}`), r: req.references.length };
    return { kind: 'accepted', remoteRef: `demo:${b64urlEncode(JSON.stringify(p))}`, pollAfterMs: 2_000 };
  }

  private decode(remoteRef: string): RefPayload {
    if (!remoteRef.startsWith('demo:')) throw err('REFERENCE_NOT_FOUND', 'not a demo job');
    try { return JSON.parse(b64urlDecode(remoteRef.slice(5))) as RefPayload; } catch { throw err('REFERENCE_NOT_FOUND', 'corrupt demo job reference'); }
  }

  async poll(remoteRef: string): Promise<PollOutcome> {
    const p = this.decode(remoteRef);
    const elapsed = this.now() - p.c;
    if (elapsed < p.d) return { kind: 'pending', progress: { pct: Math.min(99, Math.floor((elapsed / p.d) * 100)) }, pollAfterMs: 2_000 };
    return { kind: 'completed', result: await this.result(p, remoteRef) };
  }

  private async result(p: RefPayload, remoteRef: string): Promise<AdapterResult> {
    const bytes = await this.renderer.render({ text: p.t, seed: p.s, kind: p.k, aspect: p.a, refs: p.r });
    return { outputs: [{ kind: p.k, mime: 'image/png', mediaRef: `${remoteRef}#0`, bytes }] };
  }

  async fetchAsset(output: { mediaRef: string }): Promise<Blob> {
    const p = this.decode(output.mediaRef.split('#')[0] ?? '');
    return this.renderer.render({ text: p.t, seed: p.s, kind: p.k, aspect: p.a, refs: p.r });
  }

  /** Confirmed immediately: nothing is running anywhere. */
  async cancel(): Promise<void> { /* nothing to stop */ }
}
