/**
 * RoutingAdapter: the service worker wires ONE FlowAdapter; this one forwards each call to the adapter that owns it.
 *  - submit by model id (`flow-*` → Google Flow assisted, anything else → demo),
 *  - poll / cancel by job reference prefix, fetchAsset by media reference prefix,
 *  - connect (used only to resume NEEDS_SESSION pauses, which only Flow raises) → Flow,
 *  - needsSessionFor by model id: the session requirement belongs to the job's own adapter. The merged
 *    `capabilities().needsSession` stays false because not EVERY job needs one; recovery asks per job (orchestrator R6).
 * Both adapters are non-idempotent and abortable, so the merged contract is exact for both.
 */
import type { AssetRef } from '../core/types';
import type { AdapterCapabilities, CallContext, FlowAdapter, GenerationRequest, PollOutcome, SessionInfo, SubmitOutcome } from './flow/FlowAdapter';
import { MEDIA_PREFIX, REF_PREFIX, isFlowModel } from './flow-assist/shared';

export const ROUTER_ID = 'flow+demo';

export class RoutingAdapter implements FlowAdapter {
  constructor(private readonly flow: FlowAdapter, private readonly demo: FlowAdapter) {}

  capabilities(): AdapterCapabilities {
    const d = this.demo.capabilities();
    const f = this.flow.capabilities();
    return {
      ...d, id: ROUTER_ID, needsSession: false, submitIsIdempotent: false, supportsAbort: d.supportsAbort && f.supportsAbort,
      models: [...f.models, ...d.models],
    };
  }

  connect(ctx: CallContext): Promise<SessionInfo> { return this.flow.connect(ctx); }
  listAssets(ctx: CallContext): Promise<AssetRef[]> { return this.demo.listAssets(ctx); }
  uploadAsset(file: { name: string; mime: string; data: Blob }, ctx: CallContext): Promise<AssetRef> { return this.demo.uploadAsset(file, ctx); }

  private byModel(model: string): FlowAdapter { return isFlowModel(model) ? this.flow : this.demo; }

  submit(req: GenerationRequest, ctx: CallContext): Promise<SubmitOutcome> { return this.byModel(req.model).submit(req, ctx); }

  needsSessionFor(model: string): boolean {
    const a = this.byModel(model);
    return a.needsSessionFor ? a.needsSessionFor(model) : a.capabilities().needsSession;
  }

  checkNamedAssets(names: string[], ctx: CallContext): Promise<{ missing: string[] } | undefined> {
    return this.flow.checkNamedAssets ? this.flow.checkNamedAssets(names, ctx) : Promise.resolve(undefined);
  }

  uploadNamedAsset(file: { name: string; mime: string; data: Blob; replace?: boolean }, ctx: CallContext): Promise<{ status: 'uploaded' | 'exists'; title: string; project: string }> {
    if (!this.flow.uploadNamedAsset) return Promise.reject({ code: 'INVALID_REQUEST', message: 'Uploading reference images needs Google Flow.' });
    return this.flow.uploadNamedAsset(file, ctx);
  }

  private byRef(ref: string): FlowAdapter { return ref.startsWith(REF_PREFIX) ? this.flow : this.demo; }

  poll(remoteRef: string, ctx: CallContext): Promise<PollOutcome> { return this.byRef(remoteRef).poll(remoteRef, ctx); }

  fetchAsset(output: { mediaRef: string; directUrl?: string }, ctx: CallContext): Promise<Blob> {
    return (output.mediaRef.startsWith(MEDIA_PREFIX) ? this.flow : this.demo).fetchAsset(output, ctx);
  }

  async cancel(remoteRef: string, ctx: CallContext): Promise<void> {
    const a = this.byRef(remoteRef);
    if (!a.cancel) throw { code: 'INVALID_REQUEST', message: 'adapter cannot cancel' };
    await a.cancel(remoteRef, ctx);
  }
}
