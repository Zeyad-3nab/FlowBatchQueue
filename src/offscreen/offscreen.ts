/**
 * Offscreen document (reason BLOBS): reads output bytes from IndexedDB and hands out disposable blob:/data: URLs.
 * Never holds the only copy of anything; never closes itself (background-lifecycle §6.5).
 */
import { openDb, reqP } from '../infra/idb/schema';
import type { BlobRow } from '../infra/idb/schema';
import { OFFSCREEN_TARGET } from '../shared/protocol';

const dbP = openDb(indexedDB);
/** url → generation, so an old generation can never revoke a newer URL (AT-OFF-07). */
const live = new Map<string, number>();

async function readBlob(key: string): Promise<BlobRow> {
  const db = await dbP;
  const row = await reqP(db.transaction('blobs', 'readonly').objectStore('blobs').get(key)) as BlobRow | undefined;
  if (!row) throw new Error(`blob ${key} not found`);
  return row;
}

function toDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error ?? new Error('read failed'));
    r.readAsDataURL(blob);
  });
}

chrome.runtime.onMessage.addListener((m: { target?: string; op?: string; blobKey?: string; generation?: number; url?: string }, _s, reply) => {
  if (m?.target !== OFFSCREEN_TARGET) return false;
  void (async () => {
    try {
      switch (m.op) {
        case 'makeUrl': {
          const row = await readBlob(String(m.blobKey));
          const url = URL.createObjectURL(new Blob([row.blob], { type: row.mime }));
          live.set(url, m.generation ?? 0);
          reply({ ok: true, value: url });
          return;
        }
        case 'makeDataUrl': {
          const row = await readBlob(String(m.blobKey));
          reply({ ok: true, value: await toDataUrl(new Blob([row.blob], { type: row.mime })) });
          return;
        }
        case 'revoke': {
          const url = String(m.url);
          const gen = live.get(url);
          if (gen !== undefined && gen === (m.generation ?? gen)) { URL.revokeObjectURL(url); live.delete(url); }
          reply({ ok: true, value: true });
          return;
        }
        default: reply({ ok: false, error: `unknown op ${m.op}` });
      }
    } catch (e) {
      reply({ ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  })();
  return true;
});
