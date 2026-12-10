/**
 * Command router (architecture §6, background-lifecycle §5 L3/L7): idempotent by `commandId` (receipts kept 10 min),
 * never trusts the panel (re-parses and re-validates), answers INVALID_STATE for events the reducer rejects.
 * Also hosts the batch services that are not reducer events: create, export ZIP, restore, delete, retention.
 */
import type {
  BatchId, Diagnostic, DownloadTask, DownloadTaskId, HistoryRecord, Json, QueueState, Settings,
} from '../core/types';
import type { EngineEvent } from '../core/engine/events';
import { analyze } from '../core/prompt/validate';
import { buildQueueState } from '../core/engine/build';
import { referenceListCap, validateConfig } from '../core/engine/config';
import { batchFolder } from '../core/naming/naming';
import { buildZip, partName, ZipError } from '../core/zip/zip-writer';
import type { FlowAdapter } from '../adapters/flow/FlowAdapter';
import type { Clock, IdGen, SettingsPort } from '../ports';
import type { Store } from '../infra/idb/store';
import { ACTIVE_BATCH } from '../infra/idb/store';
import type { BlobRow } from '../infra/idb/schema';
import type { Orchestrator } from './orchestrator';
import type { DownloadManager } from './download-manager';
import { configFromSettings, normalizeSettings } from './settings';
import type { CommandArgs, CommandMessage, CommandName, ErrorCode, Health, Reply } from '../shared/protocol';
import { CMD_MESSAGE } from '../shared/protocol';
import { FLOW_ASPECTS, FLOW_MAX_REFS, base64ToBlob, isFlowModel } from '../adapters/flow-assist/shared';
import { flowNamedAssets } from '../adapters/flow-assist/named-assets';
import { flowScheduling } from './settings';

export interface CommandDeps {
  store: Store;
  clock: Clock;
  ids: IdGen;
  adapter: FlowAdapter;
  settings: SettingsPort;
  orchestrator: Orchestrator;
  downloads: DownloadManager;
  /** Local time stamp for folder names (`YYYYMMDD-HHMMSS`). */
  stamp?: (at: number) => string;
  hasAlarm?: () => Promise<boolean>;
  readOnly?: boolean;
}

class CmdError extends Error {
  constructor(readonly code: ErrorCode, message: string, readonly extra: Partial<Extract<Reply, { ok: false }>['error']> = {}) { super(message); }
}

function defaultStamp(at: number): string {
  const d = new Date(at);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

const MAINTENANCE_EVERY_MS = 60_000;
/** Status queries: answered fresh every time, never stored as receipts. */
const UNRECORDED = new Set<CommandName>(['ping', 'flowStatus', 'flowReferences']);

export class CommandRouter {
  private lastMaintenance = -Infinity;
  constructor(readonly d: CommandDeps) {}
  private get now(): number { return this.d.clock.now(); }

  isCommand(m: unknown): m is CommandMessage {
    return typeof m === 'object' && m !== null && (m as CommandMessage).type === CMD_MESSAGE && typeof (m as CommandMessage).name === 'string' && typeof (m as CommandMessage).commandId === 'string';
  }

  async handle(m: CommandMessage): Promise<Reply> {
    return this.d.orchestrator.track(async () => {
      if (!UNRECORDED.has(m.name)) {
        const seen = await this.d.store.getReceipt(m.commandId);
        if (seen) return seen.result as unknown as Reply; // L3: duplicate command ⇒ same answer, no second effect
      }
      let reply: Reply;
      try {
        if (this.d.readOnly && !UNRECORDED.has(m.name)) throw new CmdError('READ_ONLY', 'The database was written by a newer version. Update the extension.');
        reply = { ok: true, data: await this.dispatch(m.name, m.args) };
      } catch (e) {
        reply = e instanceof CmdError
          ? { ok: false, error: { code: e.code, message: e.message, ...e.extra } }
          : { ok: false, error: { code: 'INTERNAL', message: e instanceof Error ? e.message : String(e) } };
      }
      if (!UNRECORDED.has(m.name)) await this.d.store.putReceipt({ commandId: m.commandId, at: this.now, result: reply as unknown as Json });
      return reply;
    });
  }

  private async dispatch(name: CommandName, a: CommandArgs[CommandName]): Promise<unknown> {
    switch (name) {
      case 'createBatch': return this.createBatch(a as CommandArgs['createBatch']);
      case 'startBatch': return this.event((a as CommandArgs['startBatch']).batchId, { type: 'StartBatch' });
      case 'pauseBatch': return this.event((a as CommandArgs['pauseBatch']).batchId, { type: 'UserPause' });
      case 'resumeBatch': return this.event((a as CommandArgs['resumeBatch']).batchId, { type: 'UserResume' });
      case 'stopBatch': return this.event((a as CommandArgs['stopBatch']).batchId, { type: 'UserStop' });
      case 'retryJob': { const x = a as CommandArgs['retryJob']; return this.event(x.batchId, { type: 'UserRetryJob', jobId: x.jobId }); }
      case 'retryFailed': return this.event((a as CommandArgs['retryFailed']).batchId, { type: 'UserRetryFailed' });
      case 'regenerateJob': { const x = a as CommandArgs['regenerateJob']; return this.event(x.batchId, { type: 'UserRegenerate', jobId: x.jobId }); }
      case 'resolveIndeterminate': {
        const x = a as CommandArgs['resolveIndeterminate'];
        return this.event(x.batchId, { type: 'ResolveIndeterminate', jobId: x.jobId, action: x.action, ...(x.acknowledgeDuplicateRisk ? { acknowledgeDuplicateRisk: true } : {}) });
      }
      case 'retryDownloads': return { retried: await this.d.downloads.retryFailed((a as CommandArgs['retryDownloads']).batchId) };
      case 'markSaved': {
        const x = a as CommandArgs['markSaved'];
        const t = await this.d.downloads.markSaved(x.taskId as DownloadTaskId, x.filename, x.bytes);
        if (!t) throw new CmdError('INVALID_STATE', 'This file is not waiting to be saved.');
        return { taskId: t.id };
      }
      case 'exportZip': return this.exportZip((a as CommandArgs['exportZip']).batchId);
      case 'restoreFromHistory': return this.restore((a as CommandArgs['restoreFromHistory']).batchId);
      case 'deleteHistory': return this.deleteHistory((a as CommandArgs['deleteHistory']).batchId);
      case 'updateSettings': {
        const s = normalizeSettings((a as CommandArgs['updateSettings']).settings);
        await this.d.settings.set(s);
        return s;
      }
      case 'ping': {
        void this.d.orchestrator.tick();
        const lastTickAt = await this.d.store.getMeta<number>('lastTickAt');
        const h: Health = { now: this.now, alarm: this.d.hasAlarm ? await this.d.hasAlarm() : true, readOnly: this.d.readOnly === true, adapter: this.d.adapter.capabilities().id, ...(lastTickAt !== undefined ? { lastTickAt } : {}) };
        return h;
      }
      case 'flowStatus': return this.flowStatus();
      case 'flowReferences': return this.flowReferences((a as CommandArgs['flowReferences']).names);
      case 'uploadReference': return this.uploadReference(a as CommandArgs['uploadReference']);
    }
  }

  /** Is a signed-in Google Flow project tab open and free? (Compose shows this when a Flow model is selected.) */
  private async flowStatus(): Promise<{ ready: boolean; message?: string; project?: string }> {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 10_000);
    try {
      const s = await this.d.adapter.connect({ signal: ac.signal, idempotencyKey: 'flowStatus', now: () => this.now });
      return { ready: true, ...(s.projectLabel ? { project: s.projectLabel } : {}) };
    } catch (e) {
      const message = typeof e === 'object' && e !== null && 'message' in e ? String((e as { message: unknown }).message) : String(e);
      return { ready: false, message };
    } finally { clearTimeout(t); }
  }

  /** The panel's reference list: which @names are in the open Flow project. */
  private async flowReferences(names: unknown): Promise<{ checked: boolean; missing: string[] }> {
    if (!Array.isArray(names) || names.some(n => typeof n !== 'string')) throw new CmdError('BAD_REQUEST', 'names must be a list of strings.');
    if (!names.length || !this.d.adapter.checkNamedAssets) return { checked: names.length === 0, missing: [] };
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 60_000);
    try {
      const r = await this.d.adapter.checkNamedAssets(names.slice(0, 50) as string[], { signal: ac.signal, idempotencyKey: 'flowReferences', now: () => this.now });
      return r ? { checked: true, missing: r.missing } : { checked: false, missing: [] };
    } finally { clearTimeout(t); }
  }

  /** Upload a reference image into the open Flow project (Flow's own Upload media, in the user's Flow tab). */
  private async uploadReference(a: CommandArgs['uploadReference']): Promise<unknown> {
    if (typeof a?.name !== 'string' || typeof a.mime !== 'string' || typeof a.base64 !== 'string') throw new CmdError('BAD_REQUEST', 'name, mime and base64 are required.');
    if (!this.d.adapter.uploadNamedAsset) throw new CmdError('BAD_REQUEST', 'Uploading reference images needs Google Flow.');
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 180_000);
    try {
      return await this.d.adapter.uploadNamedAsset({ name: a.name, mime: a.mime, data: base64ToBlob(a.base64, a.mime), ...(a.replace ? { replace: true } : {}) },
        { signal: ac.signal, idempotencyKey: 'uploadReference', now: () => this.now });
    } catch (e) {
      const message = typeof e === 'object' && e !== null && 'message' in e ? String((e as { message: unknown }).message) : String(e);
      throw new CmdError('BAD_REQUEST', message);
    } finally { clearTimeout(t); }
  }

  private async event(batchId: BatchId, ev: EngineEvent): Promise<unknown> {
    if (!batchId) throw new CmdError('BAD_REQUEST', 'batchId is required.');
    const r = await this.d.orchestrator.apply(batchId, ev);
    if (!r) throw new CmdError('NOT_FOUND', 'Batch not found.');
    if (r.invalidReason) throw new CmdError('INVALID_STATE', `This action is not possible now (${r.invalidReason}).`);
    void this.d.orchestrator.tick();
    return { batchId, status: r.state.batch.status, rev: r.state.batch.rev };
  }

  async getSettings(): Promise<Settings> { return normalizeSettings(await this.d.settings.get()); }

  private async createBatch(a: CommandArgs['createBatch']): Promise<unknown> {
    if (typeof a?.text !== 'string') throw new CmdError('BAD_REQUEST', 'text is required.');
    const settings = await this.getSettings();
    const caps = this.d.adapter.capabilities();
    const config = configFromSettings(settings, caps.id, a.config ?? {});
    const flowRequested = isFlowModel(config.model);
    if (!caps.kinds.includes(config.kind)) throw new CmdError('INVALID_CONFIG', `The ${caps.id} adapter cannot make ${config.kind}s.`);
    if (!caps.models.some(m => m.id === config.model && m.kind === config.kind)) {
      config.model = caps.models.find(m => m.kind === config.kind)?.id ?? config.model;
    }
    if (flowRequested) {
      if (config.kind !== 'image' || !isFlowModel(config.model)) throw new CmdError('INVALID_CONFIG', 'Google Flow assisted mode makes images only.', { fields: [{ field: 'kind', message: 'Images only' }] });
      if (!(FLOW_ASPECTS as readonly string[]).includes(config.aspect)) {
        throw new CmdError('INVALID_CONFIG', `Google Flow has no ${config.aspect} aspect ratio.`, { fields: [{ field: 'aspect', message: `Use one of ${FLOW_ASPECTS.join(', ')}` }] });
      }
      config.scheduling = flowScheduling(config.scheduling, config.adapterOptions);
    }
    const issues = validateConfig(config, { submitIsIdempotent: caps.submitIsIdempotent, supportsAbort: caps.supportsAbort });
    if (issues.length) throw new CmdError('INVALID_CONFIG', 'The batch settings are invalid.', { fields: issues.map(i => ({ field: i.field, message: i.message })) });

    let assets: Awaited<ReturnType<FlowAdapter['listAssets']>> = [];
    const ctx = () => ({ signal: new AbortController().signal, idempotencyKey: 'listAssets', now: () => this.now });
    // Google Flow: an @name that is not a prompt of the batch is the image of that name in the open Flow project.
    const named = flowRequested ? flowNamedAssets(a.text) : undefined;
    if (named) assets = named.assets;
    else {
      try { assets = await this.d.adapter.listAssets(ctx()); } catch { /* no snapshot: references to library assets will be reported as unresolved */ }
    }

    const limits = caps.referenceLimits;
    const an = analyze(a.text, {
      kind: config.kind, ...(config.video ? { video: config.video } : {}), references: config.references,
      maxReferencesPerJob: flowRequested ? Math.min(FLOW_MAX_REFS, config.maxReferencesPerJob) : referenceListCap(config, limits),
      imageGlobalLimits: limits.image, assets,
    });
    if (an.hasErrors) {
      throw new CmdError('VALIDATION_FAILED', 'The prompts contain errors.', { diagnostics: an.diagnostics });
    }
    if (named?.names.length && this.d.adapter.checkNamedAssets) {
      // Checked in the open Flow tab before anything runs. No tab yet ⇒ not checked; the prompt then reports a missing image.
      const chk = await this.d.adapter.checkNamedAssets(named.names, ctx()).catch(() => undefined);
      if (chk?.missing.length) {
        const diagnostics: Diagnostic[] = chk.missing.map(n => ({
          severity: 'error', code: 'E_UNRESOLVED_REF',
          message: `"@${n}": there is no image named "${n}" in the open Flow project. In Flow, upload the picture into this project and rename it "${n}".`,
        }));
        throw new CmdError('VALIDATION_FAILED', 'Reference images are missing in Flow.', { diagnostics: [...diagnostics, ...an.diagnostics] });
      }
    }
    const orch = this.d.orchestrator;
    const batchId = this.d.ids.next('batch') as BatchId;
    const stamp = (this.d.stamp ?? defaultStamp)(this.now);
    const folder = config.download.subfolders ? batchFolder(config.download.folderRoot, config.kind, `${stamp}-${batchId.slice(-4)}`) : '';
    const state = buildQueueState({ batchId, config, folder, prompts: an.prompts, resolved: an.resolved, assets }, orch.ctx());
    await this.d.store.createBatch(state, this.now);
    let status: string = state.batch.status;
    if (a.start) {
      const r = await orch.apply(batchId, { type: 'StartBatch' });
      status = r?.state.batch.status ?? status;
      void orch.tick();
    }
    return { batchId, status, jobs: state.batch.jobIds.length, diagnostics: an.diagnostics };
  }

  // ───────────── history services ─────────────

  private async exportZip(batchId: BatchId): Promise<unknown> {
    const st = await this.d.store.loadQueueState(batchId);
    if (!st) throw new CmdError('NOT_FOUND', 'Batch not found.');
    const tasks = await this.d.store.tasksOf(batchId);
    const byOutput = new Map<string, DownloadTask>();
    for (const t of tasks) if (t.kind === 'output' && t.outputId) byOutput.set(t.outputId, t);
    const prefix = `${st.batch.folder}/`;
    const inputs: { path: string; data: Blob | null; mtime: number }[] = [];
    const outputIds: string[] = [];
    for (const id of st.batch.jobIds) {
      const j = st.jobs[id];
      if (!j || j.status !== 'succeeded' || !j.result) continue;
      for (const o of j.result.outputs) {
        const t = byOutput.get(o.id);
        const name = (t?.filename ?? `${j.key}.bin`);
        const row = o.blobKey ? await this.d.store.getBlob(o.blobKey) : undefined;
        inputs.push({ path: name.startsWith(prefix) ? name.slice(prefix.length) : name, data: row?.blob ?? null, mtime: j.result.completedAt });
        outputIds.push(o.id);
      }
    }
    let zip;
    try {
      zip = await buildZip(inputs);
    } catch (e) {
      if (e instanceof ZipError) throw new CmdError('INVALID_STATE', e.message);
      throw e;
    }
    const base = st.batch.folder || `FlowBatch_${batchId.slice(-8)}`;   // files saved straight into Downloads: the ZIP still needs a name
    const cfg = st.batch.config.download;
    const parts = zip.parts.map((p, i) => {
      const key = this.d.ids.next('blob') as BlobRow['key'];
      const filename = partName(base, i + 1, zip.parts.length);
      const blob: BlobRow = { key, kind: 'export', blob: p.blob, size: p.bytes, mime: 'application/zip', batchId, createdAt: this.now, lastAccessAt: this.now };
      const task: DownloadTask = {
        id: this.d.ids.next('dl') as DownloadTaskId, rev: 0, kind: 'export', batchId,
        export: { outputIds: outputIds as never, part: i + 1, of: zip.parts.length },
        status: 'pending', requestedFilename: filename, filename, source: { type: 'stored', blobKey: key }, strategy: 'offscreen_blob',
        urlGeneration: 0, urlRecreations: 0, attempts: 0, maxAttempts: cfg.maxAttempts, notBefore: 0, createdAt: this.now, updatedAt: this.now,
      };
      return { blob, task };
    });
    const files = zip.parts.reduce((n, p) => n + p.entries.length, 0);
    await this.d.store.createExport(batchId, parts, { at: this.now, filename: partName(base, 1, zip.parts.length), parts: parts.length, files }, this.now);
    this.d.orchestrator.invalidate(batchId);
    this.d.downloads.kick();
    return { parts: parts.length, files, skipped: zip.skipped, status: zip.status };
  }

  /** Restore = a new batch (status `created`) with the same prompts and settings; the user starts it. */
  private async restore(batchId: BatchId): Promise<unknown> {
    const h: HistoryRecord | undefined = await this.d.store.getHistory(batchId);
    if (!h) throw new CmdError('NOT_FOUND', 'History entry not found.');
    const { adapterId: _a, ...cfg } = h.config;
    void _a;
    // 'custom' keeps the restored scheduling instead of re-applying today's speed preset
    const r = await this.createBatch({ text: h.promptsRaw.join('\n\n'), config: { ...cfg, speed: 'custom' } });
    const created = r as { batchId: BatchId };
    const st = await this.d.store.loadQueueState(created.batchId);
    if (st) {
      const next: QueueState = { ...st, batch: { ...st.batch, restoredFrom: batchId } };
      await this.d.store.commitReduce(next, [{ entity: 'batch', before: st.batch, after: next.batch }], this.now);
      this.d.orchestrator.invalidate(created.batchId);
    }
    return { ...created, restoredFrom: batchId };
  }

  private async deleteHistory(batchId: BatchId): Promise<unknown> {
    const b = await this.d.store.getBatch(batchId);
    if (b && ACTIVE_BATCH.includes(b.status)) throw new CmdError('INVALID_STATE', 'Stop the batch before deleting it.');
    const tasks = await this.d.store.tasksOf(batchId);
    if (tasks.some(t => t.status === 'downloading')) throw new CmdError('INVALID_STATE', 'Files of this batch are still downloading.');
    await this.d.store.deleteBatch(batchId);
    this.d.orchestrator.invalidate(batchId);
    return { deleted: batchId };
  }

  /**
   * Retention (TD-14, data-model §6): keep the newest N finished batches per kind (never active ones, never ones with
   * downloads in progress), then evict blobs LRU above the byte budget (blobs of non-terminal tasks are protected).
   */
  async maintenance(force = false): Promise<void> {
    if (!force && this.now - this.lastMaintenance < MAINTENANCE_EVERY_MS) return;
    this.lastMaintenance = this.now;
    const s = await this.getSettings();
    const finished = (await this.d.store.listBatches()).filter(b => b.status === 'completed' || b.status === 'stopped' || b.status === 'created');
    for (const kind of ['image', 'video'] as const) {
      const list = finished.filter(b => b.config.kind === kind && b.status !== 'created').sort((x, y) => (y.finishedAt ?? y.createdAt) - (x.finishedAt ?? x.createdAt));
      for (const b of list.slice(s.history.maxBatchesPerKind)) {
        const tasks = await this.d.store.tasksOf(b.id);
        if (tasks.some(t => t.status !== 'completed' && t.status !== 'failed' && t.status !== 'cancelled')) continue;
        await this.d.store.deleteBatch(b.id);
        this.d.orchestrator.invalidate(b.id);
      }
    }
    await this.d.store.evictBlobs(s.history.maxStoredBytes);
    await this.d.store.pruneJournal();
    await this.d.store.pruneReceipts(this.now);
  }
}
