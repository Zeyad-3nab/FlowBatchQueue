/**
 * Fake Chrome ports for P3/P4 tests (acceptance-tests §0). Behaviour follows the spec's ASSUMPTIONS (background-lifecycle §1);
 * when spikes S1–S7 are run, update these fakes where Chrome behaves differently.
 */
import type { FakeClock } from './clock';
import type {
  BlobHostPort, BroadcastPort, DownloadItemState, DownloadsPort, LockPort, SettingsPort, TimerPort, WakePort,
} from '../../ports';

export function clockTimers(clock: FakeClock): TimerPort {
  return { setTimeout: (fn, ms) => clock.setTimeout(fn, ms), clearTimeout: id => clock.clearTimeout(id) };
}

/** In-process wakes as fake-clock timers; the periodic alarm fires `onAlarm` every period while it exists. */
export class FakeWake implements WakePort {
  private readonly timers = new Map<string, number>();
  private periodic = new Map<string, number>();
  onAlarm: () => void = () => undefined;
  constructor(private readonly clock: FakeClock, private readonly onFire: () => void) {}
  scheduleAt(name: string, at: number): void {
    this.cancel(name);
    this.timers.set(name, this.clock.setTimeout(() => { this.timers.delete(name); this.onFire(); }, at - this.clock.now()));
  }
  cancel(name: string): void { const id = this.timers.get(name); if (id !== undefined) this.clock.clearTimeout(id); this.timers.delete(name); }
  async ensurePeriodic(name: string, periodMinutes: number): Promise<void> {
    if (this.periodic.has(name)) return;
    const ms = Math.max(30_000, periodMinutes * 60_000);
    const arm = (): void => { this.periodic.set(name, this.clock.setTimeout(() => { arm(); this.onAlarm(); }, ms)); };
    arm();
  }
  async clearPeriodic(name: string): Promise<void> { const id = this.periodic.get(name); if (id !== undefined) this.clock.clearTimeout(id); this.periodic.delete(name); }
  hasPeriodic(name: string): boolean { return this.periodic.has(name); }
  /** Browser restart: alarms may be cleared (S1 assumption). */
  clearAll(): void { for (const n of [...this.timers.keys()]) this.cancel(n); for (const id of this.periodic.values()) this.clock.clearTimeout(id); this.periodic.clear(); }
}

export class FakeLocks implements LockPort {
  private held = new Set<string>();
  private queues = new Map<string, Promise<unknown>>();
  async withLock<T>(name: string, opts: { ifAvailable: boolean }, fn: () => Promise<T>): Promise<T | undefined> {
    if (opts.ifAvailable && this.held.has(name)) return undefined;
    const prev = this.queues.get(name) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(async () => {
      this.held.add(name);
      try { return await fn(); } finally { this.held.delete(name); }
    });
    this.queues.set(name, run.catch(() => undefined));
    return run;
  }
}

export class FakeBroadcast implements BroadcastPort {
  readonly posts: { store: string; ids: string[]; rev?: number }[] = [];
  private handlers = new Set<(m: { store: string; ids: string[]; rev?: number }) => void>();
  post(msg: { store: string; ids: string[]; rev?: number }): void { this.posts.push(msg); for (const h of this.handlers) h(msg); }
  subscribe(h: (m: { store: string; ids: string[]; rev?: number }) => void): () => void { this.handlers.add(h); return () => this.handlers.delete(h); }
}

export class FakeSettings implements SettingsPort {
  value: unknown = undefined;
  async get(): Promise<unknown> { return this.value; }
  async set(v: unknown): Promise<void> { this.value = JSON.parse(JSON.stringify(v)); }
}

/** Blob host (offscreen document). `destroy()` simulates the document being killed; URLs of a dead host stop working. */
export class FakeBlobHost implements BlobHostPort {
  alive = false;
  creations = 0;
  readonly revoked: string[] = [];
  private live = new Set<string>();
  dataUrlFails = false;
  async hasHost(): Promise<boolean> { return this.alive; }
  async ensureHost(): Promise<void> { if (!this.alive) { this.alive = true; this.creations++; } }
  async closeHost(): Promise<void> { this.destroy(); }
  destroy(): void { this.alive = false; this.live.clear(); }
  async makeUrl(blobKey: string, generation: number): Promise<string> {
    if (!this.alive) throw new Error('no offscreen document');
    const url = `blob:chrome-extension://fake/${blobKey}/${generation}`;
    this.live.add(url);
    return url;
  }
  async makeDataUrl(blobKey: string): Promise<string> { return `data:application/octet-stream;fake,${blobKey}`; }
  async revokeUrl(url: string): Promise<void> { this.revoked.push(url); this.live.delete(url); }
  isLive(url: string): boolean { return url.startsWith('data:') || this.live.has(url); }
}

interface FakeItem extends DownloadItemState { timer?: number; startedAt: number; durationMs: number }

/**
 * chrome.downloads: a download takes `durationMs(url)` of fake time and then completes, unless its blob URL died meanwhile
 * (then it is interrupted with NETWORK_FAILED — one of the three S3c outcomes; `onUrlLoss` can choose 'stall' instead).
 */
export class FakeDownloads implements DownloadsPort {
  readonly items = new Map<number, FakeItem>();
  readonly disk = new Set<string>();
  private nextId = 1;
  durationMs: (url: string) => number = () => 2_000;
  /** Schemes rejected by download() (START_FAILED), e.g. 'blob:' to model a missing F0 rung. */
  rejectSchemes: string[] = [];
  onUrlLoss: 'interrupt' | 'stall' | 'complete' = 'interrupt';
  /** Interrupt finished downloads with this error (e.g. NETWORK_FAILED) when it returns a string. */
  failWith?: (url: string) => string | undefined;
  /** Another extension renames files: returns the new basename. */
  renamer?: (filename: string) => string | undefined;
  onChanged: (id: number) => void = () => undefined;
  started: { id: number; url: string; filename: string }[] = [];

  constructor(private readonly clock: FakeClock, private readonly host: FakeBlobHost) {}

  async download(o: { url: string; filename: string; conflictAction: 'uniquify' }): Promise<number> {
    if (this.rejectSchemes.some(s => o.url.startsWith(s))) throw new Error(`Invalid URL scheme for ${o.url.slice(0, 10)}`);
    if (o.url.startsWith('blob:') && !this.host.isLive(o.url)) throw new Error('blob URL is not valid');
    const id = this.nextId++;
    const item: FakeItem = { id, state: 'in_progress', bytesReceived: 0, totalBytes: 1000, exists: true, filename: '', url: o.url, canResume: false, startedAt: this.clock.now(), durationMs: this.durationMs(o.url) };
    this.items.set(id, item);
    this.started.push({ id, url: o.url, filename: o.filename });
    const wanted = o.filename;
    item.timer = this.clock.setTimeout(() => this.finish(item, wanted), item.durationMs);
    return id;
  }

  private finish(item: FakeItem, wanted: string): void {
    if (item.state !== 'in_progress') return;
    if (!this.host.isLive(item.url) && this.onUrlLoss !== 'complete') {
      if (this.onUrlLoss === 'interrupt') { item.state = 'interrupted'; item.error = 'NETWORK_FAILED'; this.onChanged(item.id); }
      return; // 'stall': stays in_progress with no bytes
    }
    const err = this.failWith?.(item.url);
    if (err) { item.state = 'interrupted'; item.error = err; this.onChanged(item.id); return; }
    let name = `C:/Downloads/${wanted}`;
    const renamed = this.renamer?.(wanted);
    if (renamed) name = `C:/Downloads/${wanted.replace(/[^/]+$/, renamed)}`;
    if (this.disk.has(name.toLowerCase())) {
      const dot = name.lastIndexOf('.');
      for (let n = 1; ; n++) { const c = `${name.slice(0, dot)} (${n})${name.slice(dot)}`; if (!this.disk.has(c.toLowerCase())) { name = c; break; } }
    }
    this.disk.add(name.toLowerCase());
    item.state = 'complete'; item.bytesReceived = item.totalBytes; item.filename = name;
    this.onChanged(item.id);
  }

  async search(q: { id?: number; url?: string }): Promise<DownloadItemState[]> {
    const out: DownloadItemState[] = [];
    for (const it of this.items.values()) if ((q.id === undefined || it.id === q.id) && (q.url === undefined || it.url === q.url)) out.push({ ...it, bytesReceived: this.progress(it) });
    return out;
  }
  /** Bytes advance linearly while the source URL is alive and the transfer can finish; a stalled one makes no progress. */
  private progress(it: FakeItem): number {
    if (it.state !== 'in_progress') return it.bytesReceived;
    if (!this.host.isLive(it.url) || it.durationMs > 1e10) return it.bytesReceived;
    return Math.min(it.totalBytes - 1, Math.floor(((this.clock.now() - it.startedAt) / Math.max(1, it.durationMs)) * it.totalBytes));
  }
  async cancel(id: number): Promise<void> { const it = this.items.get(id); if (it && it.state === 'in_progress') { it.state = 'interrupted'; it.error = 'USER_CANCELED'; if (it.timer) this.clock.clearTimeout(it.timer); } }
  async erase(id: number): Promise<void> { this.items.delete(id); }
  async resume(id: number): Promise<void> { const it = this.items.get(id); if (it) it.state = 'in_progress'; }

  /** The user cancels a download from Chrome's UI. */
  userCancel(id: number): void { const it = this.items.get(id); if (it && it.state === 'in_progress') { it.state = 'interrupted'; it.error = 'USER_CANCELED'; if (it.timer) this.clock.clearTimeout(it.timer); this.onChanged(id); } }
  completedFiles(): string[] { return [...this.items.values()].filter(i => i.state === 'complete').map(i => i.filename); }
}
