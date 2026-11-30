/**
 * Download Manager (background-lifecycle §6). Each step = one transaction + at most one external call.
 * Bytes of record live in IndexedDB; blob/data URLs are disposable views. A job's success is never rolled back by a download
 * failure (TD-12). The user's files are never deleted (TD-16).
 *
 * Fallback ladder (§6.6): offscreen_blob (F0) → data_url (F2, small files only) → manual_save (F3, user saves from the panel).
 * F1 (panel-hosted blob URL) is not built: it only helps while the panel is open, which F3 covers too (see p3-p6-notes.md).
 */
import type {
  Batch, BatchId, DownloadConfig, DownloadErrorCode, DownloadStrategy, DownloadTask, DownloadTaskId, Job, Json,
} from '../core/types';
import type { FlowAdapter } from '../adapters/flow/FlowAdapter';
import type { BlobHostPort, BroadcastPort, Clock, CrashPort, DownloadItemState, DownloadsPort, Rng } from '../ports';
import { backoffDelay } from '../core/engine/retry';
import type { Store } from '../infra/idb/store';
import type { DownloadDriver } from './orchestrator';

const RECONCILE_EVERY_MS = 5_000;
const HOST_IDLE_CLOSE_MS = 30_000;
const MAX_PARALLEL = 4;
const LADDER: DownloadStrategy[] = ['offscreen_blob', 'data_url', 'manual_save'];

export interface DownloadManagerDeps {
  store: Store;
  clock: Clock;
  rng: Rng;
  downloads: DownloadsPort;
  blobHost: BlobHostPort;
  adapter: FlowAdapter;
  broadcast: BroadcastPort;
  crash?: CrashPort;
  /** Called when a batch row changed outside the orchestrator (download counters). */
  invalidate: (batchId: BatchId) => void;
  /** Ask for a tick soon. */
  requestTick: () => void;
  extensionId?: string;
}

function basename(p: string): string { return p.split(/[\\/]/).pop() ?? p; }

export class DownloadManager implements DownloadDriver {
  busy = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private lastHostUseAt = 0;
  private readonly configs = new Map<BatchId, DownloadConfig>();

  constructor(readonly d: DownloadManagerDeps) {}

  private get now(): number { return this.d.clock.now(); }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    this.busy++;
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run.finally(() => { this.busy--; });
  }

  kick(): void { this.d.requestTick(); }

  private async config(batchId: BatchId): Promise<DownloadConfig | undefined> {
    const c = this.configs.get(batchId);
    if (c) return c;
    const b: Batch | undefined = await this.d.store.getBatch(batchId);
    if (b) this.configs.set(batchId, b.config.download);
    return b?.config.download;
  }

  private async update(t: DownloadTask, fn: (x: DownloadTask) => DownloadTask | undefined, journal?: { type: string; data: Json }): Promise<DownloadTask | undefined> {
    const out = await this.d.store.updateTask(t.id, fn, this.now, journal);
    if (out) {
      if (out.status !== t.status) this.d.invalidate(t.batchId);
      this.d.broadcast.post({ store: 'downloads', ids: [t.batchId] });
    }
    return out;
  }

  // ───────────── tick ─────────────

  /** One pass over every due task. Returns true when anything changed. */
  tick(): Promise<boolean> {
    return this.serialize(async () => {
      let progressed = false;
      const tasks = await this.d.store.nonTerminalTasks();
      let downloading = tasks.filter(t => t.status === 'downloading').length;
      for (const t of tasks) {
        const before = t.rev;
        let after: DownloadTask | undefined;
        try {
          if (t.status === 'downloading') after = await this.reconcile(t);
          else if ((t.status === 'pending' || t.status === 'acquiring') && t.notBefore <= this.now) after = await this.acquire(t);
          else if (t.status === 'ready' && !t.needsUserAction && t.notBefore <= this.now) {
            if (t.pendingUrl && t.chromeDownloadId === undefined) after = await this.adoptOrClear(t);
            else if (downloading < MAX_PARALLEL) { after = await this.start(t); if (after?.status === 'downloading') downloading++; }
          }
        } catch (e) {
          if (e instanceof Error && e.name === 'SimulatedCrash') throw e;
          await this.d.store.appendJournal({ at: this.now, batchId: t.batchId, type: 'download_step_error', data: { task: t.id, message: e instanceof Error ? e.message : String(e) } });
        }
        if (after && after.rev !== before) progressed = true;
      }
      await this.closeIfIdle();
      return progressed;
    });
  }

  async nextDueAt(): Promise<number | undefined> {
    let at: number | undefined;
    const tasks = await this.d.store.nonTerminalTasks();
    // A ready task that cannot start because MAX_PARALLEL downloads are running is not due "now": waking at once would tick
    // again and again at the same instant (a busy loop once more than MAX_PARALLEL results are ready together, e.g. a Flow
    // Agent batch). A finishing download kicks a tick through onChanged; the reconcile interval is the fallback.
    const full = tasks.filter(t => t.status === 'downloading').length >= MAX_PARALLEL;
    for (const t of tasks) {
      const due = t.status === 'downloading' ? this.now + RECONCILE_EVERY_MS
        : t.status === 'ready' && t.needsUserAction ? undefined
        : t.status === 'ready' && full && !(t.pendingUrl && t.chromeDownloadId === undefined) ? Math.max(this.now + RECONCILE_EVERY_MS, t.notBefore)
        : Math.max(this.now, t.notBefore);
      if (due !== undefined && (at === undefined || due < at)) at = due;
    }
    return at;
  }

  // ───────────── pending → ready (§6.2 step 1) ─────────────

  private async acquire(t: DownloadTask): Promise<DownloadTask | undefined> {
    if (t.source.type === 'directUrl') return this.update(t, x => ({ ...x, status: 'ready' }));
    const blob = await this.d.store.getBlob(t.source.blobKey);
    if (blob) return this.update(t, x => ({ ...x, status: 'ready', bytes: blob.size }));
    if (t.kind === 'export') return this.fail(t, 'BLOB_MISSING', 'export part bytes are missing');
    // bytes not stored: re-acquire through the adapter
    const job = (await this.d.store.jobsOf(t.batchId)).find((j: Job) => j.id === t.jobId);
    const output = job?.result?.outputs.find(o => o.id === t.outputId);
    if (!output) return this.fail(t, 'BLOB_MISSING', 'output record is missing');
    const acq = t.status === 'acquiring' ? t : await this.update(t, x => ({ ...x, status: 'acquiring' }));
    if (!acq) return undefined;
    try {
      const ac = new AbortController();
      const bytes = await this.d.adapter.fetchAsset({ mediaRef: output.mediaRef, ...(output.directUrl ? { directUrl: output.directUrl } : {}) }, { signal: ac.signal, idempotencyKey: `fetch:${t.id}`, now: () => this.now });
      await this.d.store.putBlob({ key: t.source.blobKey, kind: 'output', blob: bytes, size: bytes.size, mime: output.mime, batchId: t.batchId, ...(t.outputId ? { outputId: t.outputId } : {}), createdAt: this.now, lastAccessAt: this.now });
      return this.update(acq, x => ({ ...x, status: 'ready', bytes: bytes.size }));
    } catch (e) {
      return this.retryOrFail(acq, 'ACQUIRE_FAILED', e instanceof Error ? e.message : String((e as { message?: string }).message ?? e));
    }
  }

  // ───────────── ready → downloading (§6.2 step 2) ─────────────

  private async start(t: DownloadTask): Promise<DownloadTask | undefined> {
    const cfg = await this.config(t.batchId);
    if (!cfg) return undefined;
    const gen = t.urlGeneration + 1;
    let url: string;
    let pendingUrl: string | undefined;
    if (t.source.type === 'directUrl') {
      url = t.source.url;
    } else if (t.strategy === 'offscreen_blob') {
      await this.d.blobHost.ensureHost();
      this.lastHostUseAt = this.now;
      url = await this.d.blobHost.makeUrl(t.source.blobKey, gen);
      pendingUrl = url;
    } else if (t.strategy === 'data_url') {
      const size = t.bytes ?? (await this.d.store.getBlob(t.source.blobKey))?.size ?? Infinity;
      if (size > cfg.dataUrlMaxBytes) return this.demote(t, 'file too large for a data: URL');
      await this.d.blobHost.ensureHost();
      this.lastHostUseAt = this.now;
      url = await this.d.blobHost.makeDataUrl(t.source.blobKey);
    } else {
      return this.update(t, x => ({ ...x, needsUserAction: 'SAVE_FROM_PANEL' }), { type: 'download_needs_user', data: { task: t.id } });
    }
    // persist the URL BEFORE asking Chrome, so a crash in between can be reconciled by URL (§6.3 step 2)
    let cur = t;
    if (pendingUrl) {
      const u = await this.update(t, x => ({ ...x, pendingUrl, urlGeneration: gen }));
      if (!u) return undefined;
      cur = u;
    }
    this.d.crash?.hit('afterUrlCreated');
    let id: number;
    try {
      id = await this.d.downloads.download({ url, filename: t.filename, conflictAction: 'uniquify' });
    } catch (e) {
      if (pendingUrl) await this.d.blobHost.revokeUrl(pendingUrl, gen).catch(() => undefined);
      const msg = e instanceof Error ? e.message : String(e);
      if (t.source.type === 'directUrl') return this.retryOrFail(cur, 'START_FAILED', msg, x => { delete x.pendingUrl; });
      return this.demote(cur, `START_FAILED: ${msg}`);
    }
    this.d.crash?.hit('afterDownloadCallBeforePersist');
    const out = await this.update(cur, x => ({ ...x, status: 'downloading', chromeDownloadId: id, urlGeneration: gen, lastProgressAt: this.now, lastBytesReceived: 0 }));
    this.d.crash?.hit('afterDownloadIdPersist');
    return out;
  }

  /** Killed between persisting `pendingUrl` and persisting the Chrome id: find the download by URL first, never start twice. */
  private async adoptOrClear(t: DownloadTask): Promise<DownloadTask | undefined> {
    const found = t.pendingUrl ? (await this.d.downloads.search({ url: t.pendingUrl }))[0] : undefined;
    if (found) {
      const u = await this.update(t, x => ({ ...x, status: 'downloading', chromeDownloadId: found.id, lastProgressAt: this.now, lastBytesReceived: found.bytesReceived }), { type: 'download_adopted', data: { task: t.id } });
      return u ? this.reconcile(u) : undefined;
    }
    if (t.pendingUrl) await this.d.blobHost.revokeUrl(t.pendingUrl, t.urlGeneration).catch(() => undefined);
    return this.update(t, x => { const n = { ...x }; delete n.pendingUrl; return n; });
  }

  // ───────────── downloading (§6.2 step 4, §6.3, §6.4) ─────────────

  private async reconcile(t: DownloadTask): Promise<DownloadTask | undefined> {
    const cfg = await this.config(t.batchId);
    if (!cfg || t.chromeDownloadId === undefined) return this.recreate(t, 'no download id');
    const item = (await this.d.downloads.search({ id: t.chromeDownloadId }))[0];
    if (!item) return this.recreate(t, 'download not found');
    if (item.state === 'complete') return this.complete(t, item);
    if (item.state === 'interrupted') {
      if (item.error === 'USER_CANCELED') return this.finish(t, 'cancelled', { code: 'USER_CANCELED', message: 'cancelled by the user', interruptReason: item.error });
      if (t.source.type === 'directUrl') {
        if (item.canResume) { await this.d.downloads.resume(item.id); return this.update(t, x => ({ ...x, lastProgressAt: this.now })); }
        return this.retryOrFail(t, 'INTERRUPTED', item.error ?? 'interrupted', x => { delete x.chromeDownloadId; }, item.error);
      }
      return this.recreate(t, `interrupted: ${item.error ?? 'unknown'}`); // blob/data sources cannot resume (§6.4)
    }
    // in progress: byte progress resets the stall clock; blob downloads also need their host document alive
    if (t.source.type === 'stored' && t.strategy === 'offscreen_blob' && !(await this.d.blobHost.hasHost())) return this.recreate(t, 'offscreen document lost');
    if (item.bytesReceived > (t.lastBytesReceived ?? -1)) {
      if (t.strategy === 'offscreen_blob') this.lastHostUseAt = this.now;
      return this.update(t, x => ({ ...x, lastBytesReceived: item.bytesReceived, lastProgressAt: this.now }));
    }
    if (this.now - (t.lastProgressAt ?? this.now) > cfg.stallTimeoutMs) return this.recreate(t, 'stalled');
    return t;
  }

  /** URL loss and recreation (§6.4): cancel + erase the old download, restart from the stored bytes. Not an attempt. */
  private async recreate(t: DownloadTask, why: string): Promise<DownloadTask | undefined> {
    const cfg = await this.config(t.batchId);
    if (t.chromeDownloadId !== undefined) {
      const again = (await this.d.downloads.search({ id: t.chromeDownloadId }))[0];
      if (again?.state === 'complete') return this.complete(t, again);
      await this.d.downloads.cancel(t.chromeDownloadId).catch(() => undefined);
      await this.d.downloads.erase(t.chromeDownloadId).catch(() => undefined);
    }
    if (t.pendingUrl) await this.d.blobHost.revokeUrl(t.pendingUrl, t.urlGeneration).catch(() => undefined);
    if (t.source.type === 'directUrl') return this.retryOrFail(t, 'URL_LOST', why, x => { delete x.chromeDownloadId; delete x.pendingUrl; });
    const n = t.urlRecreations + 1;
    if (n > (cfg?.maxUrlRecreations ?? 5)) return this.demote(t, `recreations exhausted (${why})`);
    return this.update(t, x => {
      const y: DownloadTask = { ...x, status: 'ready', urlRecreations: n, error: { code: 'URL_LOST', message: why, at: this.now } };
      delete y.chromeDownloadId; delete y.pendingUrl;
      return y;
    }, { type: 'url_recreated', data: { task: t.id, why, n } });
  }

  /** Move the task one rung down the ladder (§6.6). Never fails a task: the last rung waits for the user. */
  private async demote(t: DownloadTask, why: string): Promise<DownloadTask | undefined> {
    const idx = LADDER.indexOf(t.strategy);
    const next = LADDER[Math.min(LADDER.length - 1, idx + 1)] as DownloadStrategy;
    return this.update(t, x => {
      const y: DownloadTask = { ...x, status: 'ready', strategy: next, urlRecreations: 0 };
      delete y.chromeDownloadId; delete y.pendingUrl;
      if (next === 'manual_save') y.needsUserAction = 'SAVE_FROM_PANEL';
      return y;
    }, { type: 'strategy_demoted', data: { task: t.id, from: t.strategy, to: next, why } });
  }

  private async complete(t: DownloadTask, item: DownloadItemState): Promise<DownloadTask | undefined> {
    if (t.pendingUrl) await this.d.blobHost.revokeUrl(t.pendingUrl, t.urlGeneration).catch(() => undefined);
    const wanted = basename(t.filename);
    const got = basename(item.filename || t.filename);
    let warning: DownloadTask['warning'];
    if (got !== wanted) {
      const dot = wanted.lastIndexOf('.');
      const stem = dot > 0 ? wanted.slice(0, dot) : wanted;
      const ext = dot > 0 ? wanted.slice(dot) : '';
      warning = got.startsWith(`${stem} (`) && got.endsWith(ext) ? 'UNIQUIFIED' : 'RENAMED_BY_OTHER'; // file kept either way (TD-16)
    }
    return this.update(t, x => {
      const y: DownloadTask = { ...x, status: 'completed', finalPath: item.filename || t.filename, bytes: item.totalBytes > 0 ? item.totalBytes : item.bytesReceived };
      if (warning) y.warning = warning;
      delete y.pendingUrl; delete y.lease; delete y.needsUserAction;
      return y;
    });
  }

  private finish(t: DownloadTask, status: 'cancelled' | 'failed', error: { code: DownloadErrorCode; message: string; interruptReason?: string }): Promise<DownloadTask | undefined> {
    if (t.pendingUrl) void this.d.blobHost.revokeUrl(t.pendingUrl, t.urlGeneration).catch(() => undefined);
    return this.update(t, x => {
      const y: DownloadTask = { ...x, status, error: { ...error, at: this.now } };
      delete y.pendingUrl;
      return y;
    });
  }

  private fail(t: DownloadTask, code: DownloadErrorCode, message: string): Promise<DownloadTask | undefined> {
    return this.finish(t, 'failed', { code, message });
  }

  /** Consumes an attempt: back to `pending` with backoff, or `failed` when attempts are exhausted. */
  private async retryOrFail(t: DownloadTask, code: DownloadErrorCode, message: string, patch?: (x: DownloadTask) => void, interruptReason?: string): Promise<DownloadTask | undefined> {
    const cfg = await this.config(t.batchId);
    const attempts = t.attempts + 1;
    if (attempts >= t.maxAttempts) return this.finish(t, 'failed', { code, message, ...(interruptReason ? { interruptReason } : {}) });
    const delay = cfg ? backoffDelay(cfg.backoff, attempts - 1, () => this.d.rng.next()) : 2000;
    return this.update(t, x => {
      const y: DownloadTask = { ...x, status: 'pending', attempts, notBefore: this.now + delay, error: { code, message, at: this.now, ...(interruptReason ? { interruptReason } : {}) } };
      patch?.(y);
      return y;
    });
  }

  private async closeIfIdle(): Promise<void> {
    if (this.now - this.lastHostUseAt < HOST_IDLE_CLOSE_MS) return;
    const tasks = await this.d.store.nonTerminalTasks();
    const needsHost = tasks.some(t => t.source.type === 'stored' && (t.status === 'downloading' || (t.status === 'ready' && !t.needsUserAction) || t.pendingUrl !== undefined));
    if (!needsHost && await this.d.blobHost.hasHost()) await this.d.blobHost.closeHost();
  }

  // ───────────── events and commands ─────────────

  /** `chrome.downloads.onChanged` for one of our downloads. */
  onChanged(chromeId: number): Promise<void> {
    return this.serialize(async () => {
      const t = await this.d.store.taskByChromeId(chromeId);
      if (t && t.status === 'downloading') await this.reconcile(t);
    }).then(() => this.kick());
  }

  /** Startup reconciliation (R5, §6.3). */
  recover(): Promise<void> {
    return this.serialize(async () => {
      this.configs.clear();
      for (const t of await this.d.store.nonTerminalTasks()) {
        if (t.status === 'downloading') await this.reconcile(t);
        else if (t.status === 'ready' && t.pendingUrl && t.chromeDownloadId === undefined) await this.adoptOrClear(t);
      }
    });
  }

  /**
   * `chrome.downloads.onDeterminingFilename`: only our own downloads get the task's filename; everything else is left to Chrome.
   * Returns true when `suggest` will be called asynchronously.
   */
  onDeterminingFilename(item: { byExtensionId?: string; url: string; finalUrl?: string }, suggest: (s?: { filename: string; conflictAction: 'uniquify' }) => void): boolean {
    if (!this.d.extensionId || item.byExtensionId !== this.d.extensionId) { suggest(); return false; }
    void (async () => {
      const t = (await this.d.store.taskByPendingUrl(item.url)) ?? (item.finalUrl ? await this.d.store.taskByPendingUrl(item.finalUrl) : undefined);
      if (t) suggest({ filename: t.filename, conflictAction: 'uniquify' }); else suggest();
    })().catch(() => suggest());
    return true;
  }

  /** "Retry downloads": failed tasks of a batch go back to pending with a fresh budget and the top rung. */
  retryFailed(batchId: BatchId): Promise<number> {
    return this.serialize(async () => {
      let n = 0;
      for (const t of await this.d.store.tasksOf(batchId)) {
        if (t.status !== 'failed') continue;
        await this.update(t, x => { const y: DownloadTask = { ...x, status: 'pending', attempts: 0, urlRecreations: 0, notBefore: 0, strategy: 'offscreen_blob' }; delete y.error; delete y.needsUserAction; delete y.chromeDownloadId; return y; });
        n++;
      }
      return n;
    }).then(n => { this.kick(); return n; });
  }

  /** F3 finished: the panel saved the bytes itself. */
  markSaved(taskId: DownloadTaskId, filename: string, bytes: number): Promise<DownloadTask | undefined> {
    return this.serialize(async () => {
      const t = await this.d.store.getTask(taskId);
      if (!t || t.status !== 'ready' || !t.needsUserAction) return undefined;
      return this.update(t, x => { const y: DownloadTask = { ...x, status: 'completed', finalPath: filename || x.filename, bytes }; delete y.needsUserAction; return y; }, { type: 'download_saved_by_user', data: { task: t.id } });
    });
  }
}
