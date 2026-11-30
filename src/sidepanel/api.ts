/**
 * Panel side of the contract: commands go to the worker (never mutates state itself, TD-02); reads come straight from
 * IndexedDB and are refreshed on the `tat-changes` broadcast, on visibility change, and on a slow self-healing timer.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import { Store } from '../infra/idb/store';
import type { CommandArgs, CommandName, Reply } from '../shared/protocol';
import { CHANGES_CHANNEL, CMD_MESSAGE } from '../shared/protocol';
import type { Batch, BatchId, BlobKey, DownloadTask, HistoryRecord, Job, Settings } from '../core/types';
import { normalizeSettings } from '../background/settings';

let storeP: Promise<Store> | undefined;
export function store(): Promise<Store> { return (storeP ??= Store.open(indexedDB)); }

export async function send<N extends CommandName>(name: N, args: CommandArgs[N]): Promise<Reply> {
  try {
    const r = await chrome.runtime.sendMessage({ type: CMD_MESSAGE, name, commandId: crypto.randomUUID(), args }) as Reply | undefined;
    return r ?? { ok: false, error: { code: 'INTERNAL', message: 'no reply' } };
  } catch (e) {
    return { ok: false, error: { code: 'INTERNAL', message: e instanceof Error ? e.message : String(e) } };
  }
}

/** Re-render trigger: increments on every change broadcast, visibility change, and every 5 s. */
export function useChangeTick(): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    const bump = (): void => setN(x => x + 1);
    const ch = new BroadcastChannel(CHANGES_CHANNEL);
    let pending = false;
    ch.onmessage = () => { if (!pending) { pending = true; setTimeout(() => { pending = false; bump(); }, 150); } };
    const vis = (): void => { if (document.visibilityState === 'visible') bump(); };
    document.addEventListener('visibilitychange', vis);
    // self-healing refresh only while the panel is visible (a hidden panel re-reads everything on becoming visible)
    const iv = setInterval(() => { if (document.visibilityState === 'visible') bump(); }, 5000);
    return () => { ch.close(); document.removeEventListener('visibilitychange', vis); clearInterval(iv); };
  }, []);
  return n;
}

export function useAsync<T>(fn: () => Promise<T>, deps: unknown[]): T | undefined {
  const [v, setV] = useState<T | undefined>(undefined);
  useEffect(() => {
    let live = true;
    fn().then(x => { if (live) setV(x); }).catch(() => undefined);
    return () => { live = false; };
  }, deps);
  return v;
}

export async function loadBatches(): Promise<Batch[]> {
  return (await (await store()).listBatches()).sort((a, b) => b.createdAt - a.createdAt);
}

export async function loadBatchDetail(id: BatchId): Promise<{ jobs: Job[]; tasks: DownloadTask[] }> {
  const s = await store();
  const [jobs, tasks] = await Promise.all([s.jobsOf(id), s.tasksOf(id)]);
  jobs.sort((a, b) => a.promptIndex - b.promptIndex || a.variant - b.variant);
  return { jobs, tasks };
}

export async function loadHistory(): Promise<HistoryRecord[]> {
  return (await (await store()).listHistory()).sort((a, b) => b.createdAt - a.createdAt);
}

export async function loadSettings(): Promise<Settings> {
  return normalizeSettings((await chrome.storage.local.get('settings')).settings);
}

export async function loadHealth(): Promise<{ lastTickAt?: number }> {
  const v = await (await store()).getMeta<number>('lastTickAt');
  return v !== undefined ? { lastTickAt: v } : {};
}

/** Object URLs for stored output thumbnails; revoked when the component unmounts. */
export function useBlobUrls(keys: (BlobKey | undefined)[]): Map<string, string> {
  const cache = useRef(new Map<string, string>());
  const [, force] = useState(0);
  const sig = keys.filter(Boolean).join('|');
  useEffect(() => {
    let live = true;
    void (async () => {
      const s = await store();
      let added = false;
      for (const k of keys) {
        if (!k || cache.current.has(k)) continue;
        const row = await s.getBlob(k);
        if (!row || !row.mime.startsWith('image/')) continue;
        cache.current.set(k, URL.createObjectURL(row.blob));
        added = true;
      }
      if (live && added) force(x => x + 1);
    })();
    return () => { live = false; };
  }, [sig]);
  useEffect(() => () => { for (const u of cache.current.values()) URL.revokeObjectURL(u); cache.current.clear(); }, []);
  return cache.current;
}

/** F3: save a stored output from the panel (user gesture), then tell the worker. */
export async function saveFromPanel(task: DownloadTask): Promise<Reply> {
  if (task.source.type !== 'stored') return { ok: false, error: { code: 'BAD_REQUEST', message: 'not a stored file' } };
  const row = await (await store()).getBlob(task.source.blobKey);
  if (!row) return { ok: false, error: { code: 'NOT_FOUND', message: 'The stored bytes are gone.' } };
  const name = task.filename.split('/').pop() ?? 'output';
  const picker = (window as unknown as { showSaveFilePicker?: (o: { suggestedName: string }) => Promise<FileSystemFileHandle> }).showSaveFilePicker;
  if (picker) {
    try {
      const handle = await picker({ suggestedName: name });
      const w = await handle.createWritable();
      await w.write(row.blob);
      await w.close();
      return send('markSaved', { taskId: task.id, filename: handle.name, bytes: row.size });
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') return { ok: false, error: { code: 'BAD_REQUEST', message: 'cancelled' } };
    }
  }
  const url = URL.createObjectURL(row.blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return send('markSaved', { taskId: task.id, filename: name, bytes: row.size });
}
