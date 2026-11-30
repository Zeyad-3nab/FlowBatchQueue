/**
 * IndexedDB schema (data-model §6, database `flowbatch`, version 1) and promise helpers.
 * Shared by the service worker (single writer), the offscreen document and the side panel (read-only).
 */
import type { BatchId, BlobKey, EpochMs, Json, OutputId } from '../../core/types';

export const DB_NAME = 'flowbatch';
export const DB_VERSION = 1;

export type StoreName = 'meta' | 'batches' | 'jobs' | 'downloads' | 'blobs' | 'history' | 'journal' | 'commands';
export const ALL_STORES: readonly StoreName[] = ['meta', 'batches', 'jobs', 'downloads', 'blobs', 'history', 'journal', 'commands'];

export interface BlobRow {
  key: BlobKey;
  kind: 'output' | 'export';
  blob: Blob;
  size: number;
  mime: string;
  batchId: BatchId;
  outputId?: OutputId;
  createdAt: EpochMs;
  lastAccessAt: EpochMs;
}

export interface JournalRow { seq?: number; at: EpochMs; batchId?: BatchId; type: string; data: Json }
export interface CommandReceipt { commandId: string; at: EpochMs; result: Json }
export interface MetaRow { key: string; value: Json }

/** Ordered, idempotent upgrade steps (AT-SW-13). Index i upgrades from version i to i + 1. */
const MIGRATIONS: ((db: IDBDatabase, tx: IDBTransaction) => void)[] = [
  db => {
    db.createObjectStore('meta', { keyPath: 'key' });
    const batches = db.createObjectStore('batches', { keyPath: 'id' });
    batches.createIndex('status', 'status');
    batches.createIndex('createdAt', 'createdAt');
    const jobs = db.createObjectStore('jobs', { keyPath: 'id' });
    jobs.createIndex('batchId', 'batchId');
    jobs.createIndex('batchId_status', ['batchId', 'status']);
    jobs.createIndex('status_notBefore', ['status', 'notBefore']);
    const dl = db.createObjectStore('downloads', { keyPath: 'id' });
    dl.createIndex('batchId', 'batchId');
    dl.createIndex('status', 'status');
    dl.createIndex('pendingUrl', 'pendingUrl', { unique: true }); // sparse: rows without pendingUrl are not indexed
    dl.createIndex('chromeDownloadId', 'chromeDownloadId');
    const blobs = db.createObjectStore('blobs', { keyPath: 'key' });
    blobs.createIndex('batchId', 'batchId');
    blobs.createIndex('lastAccessAt', 'lastAccessAt');
    const history = db.createObjectStore('history', { keyPath: 'id' });
    history.createIndex('createdAt', 'createdAt');
    history.createIndex('kind', 'kind');
    const journal = db.createObjectStore('journal', { keyPath: 'seq', autoIncrement: true });
    journal.createIndex('batchId', 'batchId');
    const commands = db.createObjectStore('commands', { keyPath: 'commandId' });
    commands.createIndex('at', 'at');
  },
];

export class FutureVersionError extends Error {
  constructor(found: number) { super(`database version ${found} is newer than this build (${DB_VERSION}); update the extension`); this.name = 'FutureVersionError'; }
}

export function openDb(factory: IDBFactory, name = DB_NAME): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(name, DB_VERSION);
    req.onupgradeneeded = ev => {
      const db = req.result;
      const tx = req.transaction as IDBTransaction;
      for (let v = ev.oldVersion; v < DB_VERSION; v++) MIGRATIONS[v]?.(db, tx);
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => {
      const err = req.error;
      // R1: an unknown future version ⇒ read-only "update required" mode, never corrupt data
      if (err && err.name === 'VersionError') reject(new FutureVersionError(-1));
      else reject(err ?? new Error('indexedDB open failed'));
    };
    req.onblocked = () => reject(new Error('indexedDB open blocked by another connection'));
  });
}

export function reqP<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error('IDB request failed'));
  });
}

export function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new AbortedTx());
  });
}

export class AbortedTx extends Error { constructor() { super('transaction aborted'); this.name = 'AbortedTx'; } }

export function isQuotaError(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { name?: string }).name === 'QuotaExceededError';
}
