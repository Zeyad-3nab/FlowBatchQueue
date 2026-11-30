/**
 * Store: IndexedDB repositories with compare-and-set on `rev` (data-model §6, TD-04). Every multi-entity change is ONE
 * readwrite transaction. Only the service worker calls the write methods; the side panel uses the read methods.
 */
import type {
  Batch, BatchId, BlobKey, DownloadTask, DownloadTaskId, EpochMs, HistoryRecord, Job, JobId, Json, QueueState,
} from '../../core/types';
import type { Change } from '../../core/engine/events';
import { buildDependents } from '../../core/graph/deps';
import { EMPTY_BY_STATUS } from '../../core/engine/build';
import { assignUniqueFilename, filenameKey } from '../../core/naming/naming';
import { historyFromState } from '../../background/history';
import {
  openDb, reqP, txDone, type BlobRow, type CommandReceipt, type JournalRow, type MetaRow, type StoreName,
} from './schema';

export class ConflictError extends Error {
  constructor(what: string) { super(`CAS conflict on ${what}`); this.name = 'ConflictError'; }
}

export const ACTIVE_BATCH: readonly Batch['status'][] = ['running', 'stopping', 'paused', 'paused_system'];
export const NON_TERMINAL_DL: readonly DownloadTask['status'][] = ['pending', 'acquiring', 'ready', 'downloading'];
const JOURNAL_CAP = 5000;
const RECEIPT_TTL_MS = 10 * 60_000;

export class Tx {
  constructor(readonly raw: IDBTransaction) {}
  get<T>(store: StoreName, key: IDBValidKey): Promise<T | undefined> { return reqP(this.raw.objectStore(store).get(key)) as Promise<T | undefined>; }
  async put(store: StoreName, value: unknown): Promise<void> { await reqP(this.raw.objectStore(store).put(value)); }
  async del(store: StoreName, key: IDBValidKey): Promise<void> { await reqP(this.raw.objectStore(store).delete(key)); }
  all<T>(store: StoreName, index?: string, query?: IDBValidKey | IDBKeyRange): Promise<T[]> {
    const s = this.raw.objectStore(store);
    return reqP((index ? s.index(index) : s).getAll(query)) as Promise<T[]>;
  }
  keys(store: StoreName, index?: string, query?: IDBValidKey | IDBKeyRange): Promise<IDBValidKey[]> {
    const s = this.raw.objectStore(store);
    return reqP(index ? s.index(index).getAllKeys(query) : s.getAllKeys(query));
  }
  count(store: StoreName, index?: string, query?: IDBValidKey | IDBKeyRange): Promise<number> {
    const s = this.raw.objectStore(store);
    return reqP((index ? s.index(index) : s).count(query));
  }
}

function rebuild(batch: Batch, jobRows: Job[]): QueueState {
  const jobs: Record<JobId, Job> = {};
  for (const j of jobRows) jobs[j.id] = j;
  const byStatus = EMPTY_BY_STATUS();
  for (const id of batch.jobIds) { const j = jobs[id]; if (j) byStatus[j.status].push(id); }
  return { batch, jobs, dependents: buildDependents(jobs), byStatus };
}

export class Store {
  /** Number of transactions in flight (tests use it to detect quiescence). */
  active = 0;
  constructor(readonly db: IDBDatabase) {}

  static async open(factory: IDBFactory, name?: string): Promise<Store> { return new Store(await openDb(factory, name)); }
  close(): void { this.db.close(); }

  async tx<T>(stores: readonly StoreName[], mode: IDBTransactionMode, fn: (t: Tx) => Promise<T>): Promise<T> {
    this.active++;
    try {
      const raw = this.db.transaction(stores as StoreName[], mode);
      const done = txDone(raw);
      let out: T;
      try {
        out = await fn(new Tx(raw));
      } catch (e) {
        try { raw.abort(); } catch { /* already finished */ }
        await done.catch(() => undefined);
        throw e;
      }
      await done;
      return out;
    } finally {
      this.active--;
    }
  }

  // ───────────── reads ─────────────
  getBatch(id: BatchId): Promise<Batch | undefined> { return this.tx(['batches'], 'readonly', t => t.get<Batch>('batches', id)); }
  listBatches(): Promise<Batch[]> { return this.tx(['batches'], 'readonly', t => t.all<Batch>('batches')); }
  /** Through the `status` index: finished batches kept in history are never read on the tick path. */
  activeBatches(): Promise<Batch[]> {
    return this.tx(['batches'], 'readonly', async t => (await Promise.all(ACTIVE_BATCH.map(s => t.all<Batch>('batches', 'status', s)))).flat());
  }
  jobsOf(batchId: BatchId): Promise<Job[]> { return this.tx(['jobs'], 'readonly', t => t.all<Job>('jobs', 'batchId', batchId)); }

  loadQueueState(batchId: BatchId): Promise<QueueState | undefined> {
    return this.tx(['batches', 'jobs'], 'readonly', async t => {
      const b = await t.get<Batch>('batches', batchId);
      if (!b) return undefined;
      return rebuild(b, await t.all<Job>('jobs', 'batchId', batchId));
    });
  }

  getTask(id: DownloadTaskId): Promise<DownloadTask | undefined> { return this.tx(['downloads'], 'readonly', t => t.get<DownloadTask>('downloads', id)); }
  tasksOf(batchId: BatchId): Promise<DownloadTask[]> { return this.tx(['downloads'], 'readonly', t => t.all<DownloadTask>('downloads', 'batchId', batchId)); }
  tasksByStatus(status: DownloadTask['status']): Promise<DownloadTask[]> { return this.tx(['downloads'], 'readonly', t => t.all<DownloadTask>('downloads', 'status', status)); }
  async nonTerminalTasks(): Promise<DownloadTask[]> {
    return this.tx(['downloads'], 'readonly', async t => (await Promise.all(NON_TERMINAL_DL.map(s => t.all<DownloadTask>('downloads', 'status', s)))).flat());
  }
  async taskByChromeId(id: number): Promise<DownloadTask | undefined> {
    return (await this.tx(['downloads'], 'readonly', t => t.all<DownloadTask>('downloads', 'chromeDownloadId', id)))[0];
  }
  async taskByPendingUrl(url: string): Promise<DownloadTask | undefined> {
    return (await this.tx(['downloads'], 'readonly', t => t.all<DownloadTask>('downloads', 'pendingUrl', url)))[0];
  }

  getBlob(key: BlobKey): Promise<BlobRow | undefined> { return this.tx(['blobs'], 'readonly', t => t.get<BlobRow>('blobs', key)); }
  async hasBlob(key: BlobKey): Promise<boolean> { return (await this.tx(['blobs'], 'readonly', t => t.count('blobs', undefined, key))) > 0; }
  putBlob(row: BlobRow): Promise<void> { return this.tx(['blobs'], 'readwrite', t => t.put('blobs', row)); }

  getHistory(id: BatchId): Promise<HistoryRecord | undefined> { return this.tx(['history'], 'readonly', t => t.get<HistoryRecord>('history', id)); }
  listHistory(): Promise<HistoryRecord[]> { return this.tx(['history'], 'readonly', t => t.all<HistoryRecord>('history')); }

  async getMeta<T extends Json>(key: string): Promise<T | undefined> {
    return (await this.tx(['meta'], 'readonly', t => t.get<MetaRow>('meta', key)))?.value as T | undefined;
  }
  setMeta(key: string, value: Json): Promise<void> { return this.tx(['meta'], 'readwrite', t => t.put('meta', { key, value })); }

  recentJournal(limit: number): Promise<JournalRow[]> {
    return this.tx(['journal'], 'readonly', async t => (await t.all<JournalRow>('journal')).slice(-limit));
  }

  // ───────────── writes ─────────────

  /** Create batch: `batches`, `jobs`, `history`, `journal` in one transaction. */
  createBatch(s: QueueState, at: EpochMs): Promise<void> {
    return this.tx(['batches', 'jobs', 'history', 'journal'], 'readwrite', async t => {
      if (await t.get('batches', s.batch.id)) throw new ConflictError(`batch ${s.batch.id} exists`);
      await t.put('batches', s.batch);
      for (const id of s.batch.jobIds) await t.put('jobs', s.jobs[id]);
      await t.put('history', historyFromState(s, []));
      await t.put('journal', { at, batchId: s.batch.id, type: 'batch_created', data: { jobs: s.batch.jobIds.length } } satisfies JournalRow);
    });
  }

  /**
   * Persist one reduce result atomically with CAS on every touched row. Output blobs (when the adapter returned bytes) are written
   * in the same transaction as the job completion (data-model transaction table). Returns the state with the new revs.
   * Throws ConflictError when a row changed since it was loaded.
   */
  commitReduce(next: QueueState, changes: readonly Change[], at: EpochMs, blobs: readonly BlobRow[] = []): Promise<QueueState> {
    const batchId = next.batch.id;
    return this.tx(['batches', 'jobs', 'downloads', 'blobs', 'history', 'journal'], 'readwrite', async t => {
      const jobs: Record<JobId, Job> = { ...next.jobs };
      let batch = next.batch;
      let tasks: DownloadTask[] | undefined;
      let touched = false;
      for (const c of changes) {
        switch (c.entity) {
          case 'job': {
            // History shows batch fields, succeeded jobs' outputs and downloads. Poll/progress/lease updates don't change
            // it, so they skip the history rebuild (which reads every download task of the batch).
            if (!c.before || c.before.status !== c.after.status || c.before.result !== c.after.result) touched = true;
            const cur = await t.get<Job>('jobs', c.after.id);
            if (c.before ? (!cur || cur.rev !== c.before.rev) : cur !== undefined) throw new ConflictError(`job ${c.after.id}`);
            const row: Job = { ...c.after, rev: c.before ? c.before.rev + 1 : c.after.rev };
            await t.put('jobs', row);
            jobs[row.id] = row;
            break;
          }
          case 'batch': {
            touched = true;
            const cur = await t.get<Batch>('batches', c.after.id);
            if (!cur || cur.rev !== c.before.rev) throw new ConflictError(`batch ${c.after.id}`);
            batch = { ...c.after, rev: c.before.rev + 1 };
            await t.put('batches', batch);
            break;
          }
          case 'download': {
            touched = true;
            tasks ??= await t.all<DownloadTask>('downloads', 'batchId', batchId);
            // AD-6: the Download Manager owns filename uniqueness, over every task of the batch in any status
            const taken = new Set(tasks.map(x => filenameKey(x.filename)));
            const task: DownloadTask = { ...c.create, filename: assignUniqueFilename(c.create.requestedFilename, taken) };
            await t.put('downloads', task);
            tasks.push(task);
            break;
          }
          case 'journal':
            await t.put('journal', { at, batchId, type: c.type, data: c.data } satisfies JournalRow);
            break;
        }
      }
      for (const b of blobs) await t.put('blobs', b);
      const state: QueueState = { ...next, batch, jobs };
      if (touched) {
        tasks ??= await t.all<DownloadTask>('downloads', 'batchId', batchId);
        const prev = await t.get<HistoryRecord>('history', batchId);
        await t.put('history', historyFromState(state, tasks, prev));
      }
      return state;
    });
  }

  /**
   * Download step: CAS update of one task plus `Batch.downloads` counters and the history entry, in one transaction (§6.7).
   * `fn` returns the new task, or undefined for "no change". Returns the stored task (or undefined when missing/no change).
   */
  updateTask(id: DownloadTaskId, fn: (t: DownloadTask) => DownloadTask | undefined, at: EpochMs, journal?: { type: string; data: Json }): Promise<DownloadTask | undefined> {
    return this.tx(['downloads', 'batches', 'history', 'journal'], 'readwrite', async t => {
      const cur = await t.get<DownloadTask>('downloads', id);
      if (!cur) return undefined;
      const nextT = fn(cur);
      if (!nextT) return undefined;
      const row: DownloadTask = { ...nextT, rev: cur.rev + 1, updatedAt: at };
      await t.put('downloads', row);
      if (cur.status !== row.status) {
        const b = await t.get<Batch>('batches', row.batchId);
        if (b) {
          const d = { ...b.downloads };
          if (row.status === 'completed') d.completed++;
          if (row.status === 'failed') d.failed++;
          if (cur.status === 'failed') d.failed = Math.max(0, d.failed - 1);
          await t.put('batches', { ...b, downloads: d, rev: b.rev + 1, updatedAt: at });
        }
      }
      if (row.kind === 'output' && row.outputId) {
        const h = await t.get<HistoryRecord>('history', row.batchId);
        if (h) {
          const outputs = h.outputs.map(o => (o.outputId === row.outputId
            ? { ...o, filename: row.finalPath ?? row.filename, downloadStatus: row.status, ...(row.bytes !== undefined ? { bytes: row.bytes } : {}) }
            : o));
          const b = await t.get<Batch>('batches', row.batchId);
          await t.put('history', { ...h, outputs, ...(b ? { downloads: b.downloads } : {}) });
        }
      }
      if (journal) await t.put('journal', { at, batchId: row.batchId, type: journal.type, data: journal.data } satisfies JournalRow);
      return row;
    });
  }

  /** Export (ZIP) parts: blob rows + export download tasks + the history export entry, in one transaction. */
  createExport(batchId: BatchId, parts: { blob: BlobRow; task: DownloadTask }[], entry: HistoryRecord['exports'][number], at: EpochMs): Promise<void> {
    return this.tx(['blobs', 'downloads', 'batches', 'history', 'journal'], 'readwrite', async t => {
      const existing = await t.all<DownloadTask>('downloads', 'batchId', batchId);
      const taken = new Set(existing.map(x => filenameKey(x.filename)));
      for (const p of parts) {
        await t.put('blobs', p.blob);
        const filename = assignUniqueFilename(p.task.requestedFilename, taken);
        taken.add(filenameKey(filename));
        await t.put('downloads', { ...p.task, filename });
      }
      const b = await t.get<Batch>('batches', batchId);
      if (b) await t.put('batches', { ...b, downloads: { ...b.downloads, total: b.downloads.total + parts.length }, rev: b.rev + 1, updatedAt: at });
      const h = await t.get<HistoryRecord>('history', batchId);
      if (h) await t.put('history', { ...h, exports: [...h.exports, entry] });
      await t.put('journal', { at, batchId, type: 'export_created', data: { parts: parts.length, files: entry.files } } satisfies JournalRow);
    });
  }

  /** Delete every row of a batch (retention / user delete). Never called for active batches. */
  deleteBatch(batchId: BatchId, keepHistory = false): Promise<void> {
    return this.tx(['batches', 'jobs', 'downloads', 'blobs', 'history'], 'readwrite', async t => {
      for (const k of await t.keys('jobs', 'batchId', batchId)) await t.del('jobs', k);
      for (const k of await t.keys('downloads', 'batchId', batchId)) await t.del('downloads', k);
      for (const k of await t.keys('blobs', 'batchId', batchId)) await t.del('blobs', k);
      await t.del('batches', batchId);
      if (!keepHistory) await t.del('history', batchId);
    });
  }

  /**
   * LRU blob eviction down to `maxBytes`, skipping blobs referenced by a non-terminal task (invariant 12). Marks the history
   * outputs `stored:false`. Returns the evicted keys.
   */
  evictBlobs(maxBytes: number): Promise<BlobKey[]> {
    return this.tx(['blobs', 'downloads', 'history'], 'readwrite', async t => {
      const rows = (await t.all<BlobRow>('blobs', 'lastAccessAt'));
      let total = rows.reduce((s, r) => s + r.size, 0);
      if (total <= maxBytes) return [];
      const protectedKeys = new Set<string>();
      for (const s of NON_TERMINAL_DL) for (const task of await t.all<DownloadTask>('downloads', 'status', s)) if (task.source.type === 'stored') protectedKeys.add(task.source.blobKey);
      const evicted: BlobKey[] = [];
      for (const r of rows) {
        if (total <= maxBytes) break;
        if (protectedKeys.has(r.key)) continue;
        await t.del('blobs', r.key);
        total -= r.size;
        evicted.push(r.key);
        if (r.outputId) {
          const h = await t.get<HistoryRecord>('history', r.batchId);
          if (h) await t.put('history', { ...h, outputs: h.outputs.map(o => (o.outputId === r.outputId ? { ...o, stored: false } : o)) });
        }
      }
      return evicted;
    });
  }

  touchBlob(key: BlobKey, at: EpochMs): Promise<void> {
    return this.tx(['blobs'], 'readwrite', async t => {
      const r = await t.get<BlobRow>('blobs', key);
      if (r) await t.put('blobs', { ...r, lastAccessAt: at });
    });
  }

  appendJournal(row: JournalRow): Promise<void> { return this.tx(['journal'], 'readwrite', t => t.put('journal', row)); }

  pruneJournal(): Promise<void> {
    return this.tx(['journal'], 'readwrite', async t => {
      const keys = await t.keys('journal');
      for (const k of keys.slice(0, Math.max(0, keys.length - JOURNAL_CAP))) await t.del('journal', k);
    });
  }

  getReceipt(commandId: string): Promise<CommandReceipt | undefined> { return this.tx(['commands'], 'readonly', t => t.get<CommandReceipt>('commands', commandId)); }
  putReceipt(r: CommandReceipt): Promise<void> { return this.tx(['commands'], 'readwrite', t => t.put('commands', r)); }
  pruneReceipts(now: EpochMs): Promise<void> {
    return this.tx(['commands'], 'readwrite', async t => {
      for (const r of await t.all<CommandReceipt>('commands')) if (r.at < now - RECEIPT_TTL_MS) await t.del('commands', r.commandId);
    });
  }
}
