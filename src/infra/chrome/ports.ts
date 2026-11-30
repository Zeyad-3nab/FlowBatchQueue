/** Real Chrome implementations of the ports (service worker side). */
import type {
  BlobHostPort, BroadcastPort, Clock, DownloadItemState, DownloadsPort, IdGen, LockPort, Rng, SettingsPort, TimerPort, WakePort,
} from '../../ports';
import { CHANGES_CHANNEL, OFFSCREEN_TARGET } from '../../shared/protocol';

export const systemClock: Clock = { now: () => Date.now() };
export const mathRng: Rng = { next: () => Math.random() };
export const uuidIds: IdGen = { next: kind => `${kind}_${crypto.randomUUID()}` };
export const realTimers: TimerPort = {
  setTimeout: (fn, ms) => setTimeout(fn, ms) as unknown as number,
  clearTimeout: id => clearTimeout(id),
};

/** In-process timers while awake + a chrome.alarms safety net (background-lifecycle §3, TD-07). */
export class ChromeWake implements WakePort {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  constructor(private readonly onFire: () => void) {}
  scheduleAt(name: string, at: number): void {
    this.cancel(name);
    this.timers.set(name, setTimeout(() => { this.timers.delete(name); this.onFire(); }, Math.max(0, at - Date.now())));
  }
  cancel(name: string): void { const t = this.timers.get(name); if (t !== undefined) clearTimeout(t); this.timers.delete(name); }
  async ensurePeriodic(name: string, periodMinutes: number): Promise<void> {
    const existing = await chrome.alarms.get(name);
    if (!existing) await chrome.alarms.create(name, { periodInMinutes: Math.max(0.5, periodMinutes), delayInMinutes: 0.5 });
  }
  async clearPeriodic(name: string): Promise<void> { await chrome.alarms.clear(name); }
}

export const webLocks: LockPort = {
  async withLock(name, opts, fn) {
    return navigator.locks.request(name, { ifAvailable: opts.ifAvailable }, async lock => (lock ? fn() : undefined));
  },
};

export class ChannelBroadcast implements BroadcastPort {
  private readonly ch = new BroadcastChannel(CHANGES_CHANNEL);
  post(msg: { store: string; ids: string[]; rev?: number }): void { try { this.ch.postMessage(msg); } catch { /* panel closed */ } }
  subscribe(handler: (msg: { store: string; ids: string[]; rev?: number }) => void): () => void {
    const h = (e: MessageEvent): void => handler(e.data as { store: string; ids: string[]; rev?: number });
    this.ch.addEventListener('message', h);
    return () => this.ch.removeEventListener('message', h);
  }
}

function toState(d: chrome.downloads.DownloadItem): DownloadItemState {
  return {
    id: d.id, state: d.state as DownloadItemState['state'], bytesReceived: d.bytesReceived, totalBytes: d.totalBytes,
    exists: d.exists, filename: d.filename, url: d.url, canResume: d.canResume, ...(d.error ? { error: d.error } : {}),
  };
}

export const chromeDownloads: DownloadsPort = {
  download: o => chrome.downloads.download({ url: o.url, filename: o.filename, conflictAction: o.conflictAction, saveAs: false }),
  search: async q => (await chrome.downloads.search({ ...(q.id !== undefined ? { id: q.id } : {}), ...(q.url !== undefined ? { url: q.url } : {}) })).map(toState),
  cancel: id => chrome.downloads.cancel(id),
  erase: async id => { await chrome.downloads.erase({ id }); },
  resume: id => chrome.downloads.resume(id),
};

/** Offscreen document (reason BLOBS) that turns IndexedDB blobs into disposable blob:/data: URLs (§6.5). */
export class OffscreenBlobHost implements BlobHostPort {
  private creating?: Promise<void>;
  async hasHost(): Promise<boolean> {
    const ctxs = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] });
    return ctxs.length > 0;
  }
  async ensureHost(): Promise<void> {
    if (await this.hasHost()) return;
    // AT-OFF-17: concurrent callers share one creation
    this.creating ??= chrome.offscreen.createDocument({
      url: 'offscreen.html', reasons: [chrome.offscreen.Reason.BLOBS],
      justification: 'Create blob URLs from stored generation outputs so they can be saved with chrome.downloads.',
    }).catch(e => { if (!String(e).includes('single offscreen')) throw e; }).finally(() => { this.creating = undefined; });
    await this.creating;
  }
  async closeHost(): Promise<void> { if (await this.hasHost()) await chrome.offscreen.closeDocument().catch(() => undefined); }
  private async send<T>(msg: Record<string, unknown>): Promise<T> {
    const r = await chrome.runtime.sendMessage({ target: OFFSCREEN_TARGET, ...msg }) as { ok: boolean; value?: T; error?: string } | undefined;
    if (!r || !r.ok) throw new Error(r?.error ?? 'offscreen document did not answer');
    return r.value as T;
  }
  makeUrl(blobKey: string, generation: number): Promise<string> { return this.send({ op: 'makeUrl', blobKey, generation }); }
  makeDataUrl(blobKey: string): Promise<string> { return this.send({ op: 'makeDataUrl', blobKey }); }
  async revokeUrl(url: string, generation: number): Promise<void> {
    if (!(await this.hasHost())) return;
    await this.send({ op: 'revoke', url, generation });
  }
}

export const chromeSettings: SettingsPort = {
  async get() { return (await chrome.storage.local.get('settings')).settings; },
  async set(value) { await chrome.storage.local.set({ settings: value }); },
};
