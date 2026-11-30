/**
 * Ports: every external effect sits behind one of these so the whole system runs in Node tests with fakes.
 * The Store port (IndexedDB repositories with CAS) is specified in P3 and intentionally not declared yet.
 */
import type { EpochMs } from '../core/types';

export interface Clock { now(): EpochMs }

export interface Rng { next(): number }

export interface IdGen { next(kind: string): string }

/** Wake-ups: finer-grained timer while awake plus a 30 s alarm safety net (background-lifecycle §3). */
export interface WakePort {
  /** Schedule `tick` at or after `at`. Replaces any earlier schedule with the same name. */
  scheduleAt(name: string, at: EpochMs): void;
  cancel(name: string): void;
  /** Ensure the periodic safety-net alarm exists (period in minutes, >= 0.5). */
  ensurePeriodic(name: string, periodMinutes: number): Promise<void>;
  clearPeriodic(name: string): Promise<void>;
}

export interface LockPort {
  /** Run `fn` while holding the named lock; resolves `undefined` without running when `ifAvailable` and taken. */
  withLock<T>(name: string, opts: { ifAvailable: boolean }, fn: () => Promise<T>): Promise<T | undefined>;
}

export interface BroadcastPort {
  post(msg: { store: string; ids: string[]; rev?: number }): void;
  subscribe(handler: (msg: { store: string; ids: string[]; rev?: number }) => void): () => void;
}

export interface DownloadItemState {
  id: number;
  state: 'in_progress' | 'interrupted' | 'complete';
  bytesReceived: number;
  totalBytes: number;
  exists: boolean;
  filename: string;
  url: string;
  canResume: boolean;
  error?: string;
}

export interface DownloadsPort {
  download(opts: { url: string; filename: string; conflictAction: 'uniquify' }): Promise<number>;
  search(q: { id?: number; url?: string }): Promise<DownloadItemState[]>;
  cancel(id: number): Promise<void>;
  erase(id: number): Promise<void>;
  resume(id: number): Promise<void>;
}

/** Disposable blob/data URL views over bytes that live in IndexedDB (background-lifecycle §6.5). */
export interface BlobHostPort {
  hasHost(): Promise<boolean>;
  ensureHost(): Promise<void>;
  closeHost(): Promise<void>;
  makeUrl(blobKey: string, generation: number): Promise<string>;
  /** F2 rung: a `data:` URL built from the stored bytes (only for small blobs). */
  makeDataUrl(blobKey: string): Promise<string>;
  revokeUrl(url: string, generation: number): Promise<void>;
}

/** Short in-process timers (call timeouts). Lost when the worker stops; never used for correctness. */
export interface TimerPort {
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(id: number): void;
}

/** Settings live in chrome.storage.local (TD-04). */
export interface SettingsPort {
  get(): Promise<unknown>;
  set(value: unknown): Promise<void>;
}

/** Duck-typed crash injector (tests arm it; production passes a no-op). */
export interface CrashPort { hit(boundary: string): void }
