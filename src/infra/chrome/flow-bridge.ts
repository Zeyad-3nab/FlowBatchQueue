/**
 * Chrome implementation of FlowBridge (service worker side of Google Flow assisted mode).
 *  - findTab: the user's open Flow project tabs (host permission https://flow.google.com/* gives us their URLs).
 *  - send: chrome.tabs.sendMessage to our content script.
 *  - captureDownload: Flow's Download button makes the PAGE download a `blob:` URL of the original file. While Chrome waits
 *    for our onDeterminingFilename answer, the content script (same origin) reads that blob; we then cancel and erase the
 *    page's own download so the file is saved once, by the Download Manager, under the batch's naming. If the blob cannot be
 *    read, the page's download simply continues to the default Downloads folder and the adapter falls back to the preview.
 */
import type { FlowBridge, FlowTab } from '../../adapters/flow-assist/adapter';
import {
  FLOW_MESSAGE, FLOW_ORIGIN, FLOW_PROJECT_MATCH, mediaKey, projectOfUrl, type BytesReply, type CsReply, type CsRequest, type FlowEnvelope,
} from '../../adapters/flow-assist/shared';
import type { FlowError } from '../../core/types';

interface Waiter { tabId: number; mediaId: string; key: string; resolve(b: BytesReply): void; reject(e: unknown): void; done: boolean }

export const CAPTURE_TIMEOUT_MS = 20_000;

const noSession = (message: string): FlowError => ({ code: 'NO_SESSION', message });

export class ChromeFlowBridge implements FlowBridge {
  private waiters: Waiter[] = [];

  async findTab(project?: string): Promise<FlowTab | undefined> {
    const tabs = await chrome.tabs.query({ url: FLOW_PROJECT_MATCH });
    const cands = tabs
      .map(t => ({ t, project: projectOfUrl(t.url) }))
      .filter((x): x is { t: chrome.tabs.Tab & { id: number }; project: string } => x.t.id !== undefined && !!x.project);
    const pick = project
      ? cands.find(x => x.project === project)
      : cands.find(x => x.t.active) ?? [...cands].sort((a, b) => (b.t.lastAccessed ?? 0) - (a.t.lastAccessed ?? 0))[0];
    return pick ? { tabId: pick.t.id, project: pick.project } : undefined;
  }

  /** Single-keystroke mode: select the Flow tab and raise its window (no permission needed; the OS may only flash it). */
  async focusTab(tabId: number): Promise<void> {
    const tab = await chrome.tabs.update(tabId, { active: true });
    if (tab?.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true });
  }

  async send(tabId: number, req: CsRequest, signal: AbortSignal): Promise<CsReply> {
    if (signal.aborted) throw new Error('aborted');
    const msg: FlowEnvelope = { type: FLOW_MESSAGE, req };
    const call = chrome.tabs.sendMessage(tabId, msg).then((r: unknown) => {
      if (r === undefined) throw noSession('The Flow tab did not answer. Reload the Flow tab.');
      return r as CsReply;
    }, (e: unknown) => {
      const m = e instanceof Error ? e.message : String(e);
      throw noSession(/Receiving end does not exist|Could not establish connection/i.test(m)
        ? 'Reload the Google Flow tab (it was opened before the extension was installed or updated).'
        : `The Flow tab is unavailable: ${m}`);
    });
    const aborted = new Promise<never>((_, rej) => signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true }));
    return Promise.race([call, aborted]);
  }

  captureDownload(tabId: number, mediaId: string, trigger: () => Promise<void>, signal: AbortSignal): Promise<BytesReply> {
    return new Promise<BytesReply>((resolve, reject) => {
      const w: Waiter = { tabId, mediaId, key: mediaKey(mediaId), done: false, resolve: () => undefined, reject: () => undefined };
      const finish = (f: () => void) => { if (w.done) return; w.done = true; clearTimeout(timer); this.waiters = this.waiters.filter(x => x !== w); f(); };
      w.resolve = b => finish(() => resolve(b));
      w.reject = e => finish(() => reject(e));
      const timer = setTimeout(() => w.reject(new Error('Flow did not start a download')), CAPTURE_TIMEOUT_MS);
      signal.addEventListener('abort', () => w.reject(new Error('aborted')), { once: true });
      this.waiters.push(w);
      trigger().catch(e => w.reject(e));
    });
  }

  private async drop(id: number, suggest: (s?: chrome.downloads.DownloadFilenameSuggestion) => void): Promise<void> {
    await chrome.downloads.cancel(id).catch(() => undefined);
    suggest();
    await chrome.downloads.erase({ id }).catch(() => undefined);
  }

  /** Returns true when the download belongs to a pending capture (the answer is then given asynchronously). */
  onDeterminingFilename(item: chrome.downloads.DownloadItem, suggest: (s?: chrome.downloads.DownloadFilenameSuggestion) => void): boolean {
    const url = item.url ?? '';
    if (item.byExtensionId || !url.startsWith(`blob:${FLOW_ORIGIN}/`)) return false;
    // Flow names the file after the result ("…_a7d9913b.jpg", the first 8 characters of its media id): a file named for this
    // result IS it, so the picture check is only for a file whose name does not say (live 2026-12-03: the check rejected
    // Flow's own original of flat doodle art, and every rejected try left a copy in the Downloads folder).
    const byName = this.waiters.find(x => (item.filename ?? '').includes(x.key));
    const w = byName ?? (this.waiters.length === 1 ? this.waiters[0] : undefined);
    if (!w) return false;
    const verify = byName ? {} : { mediaId: w.mediaId };
    void (async () => {
      try {
        const r = (await chrome.tabs.sendMessage(w.tabId, { type: FLOW_MESSAGE, req: { op: 'fetchBlob', url, ...verify } } satisfies FlowEnvelope)) as CsReply<BytesReply> | undefined;
        if (r?.ok) {
          await chrome.downloads.cancel(item.id).catch(() => undefined);
          suggest();
          await chrome.downloads.erase({ id: item.id }).catch(() => undefined);
          w.resolve(r.data);
        } else {
          await this.drop(item.id, suggest);           // no copy in Downloads: the extension retries or uses the preview
          w.reject(new Error(r && !r.ok ? r.message : 'The Flow download could not be read.'));
        }
      } catch (e) {
        await this.drop(item.id, suggest);
        w.reject(e);
      }
    })();
    return true;
  }
}
