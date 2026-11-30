// Shared helpers for the spike extension (plain JS, no build). No network access anywhere in this extension.
const DB = 'spikes';
let dbp;
export function db() {
  if (!dbp) {
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => {
        r.result.createObjectStore('log', { autoIncrement: true });
        r.result.createObjectStore('blobs');
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }
  return dbp;
}
const tx = async (store, mode, fn) => {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode);
    const out = fn(t.objectStore(store));
    t.oncomplete = () => res(out && 'result' in out ? out.result : undefined);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error);
  });
};
export const log = (spike, event, data = {}) =>
  tx('log', 'readwrite', s => s.add({ at: Date.now(), iso: new Date().toISOString(), spike, event, data, ctx: self.constructor?.name }));
export const readLog = () => tx('log', 'readonly', s => s.getAll());
export const clearLog = () => tx('log', 'readwrite', s => s.clear());
export const putBlob = (key, blob) => tx('blobs', 'readwrite', s => s.put(blob, key));
export const getBlob = (key) => tx('blobs', 'readonly', s => s.get(key));
export const delBlob = (key) => tx('blobs', 'readwrite', s => s.delete(key));
export const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Deterministic pseudo-random bytes (so sizes/checksums are reproducible, and incompressible-ish). */
export function makeBytes(n, seed = 1) {
  const out = new Uint8Array(n);
  let s = seed >>> 0;
  for (let i = 0; i < n; i++) { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; out[i] = s >>> 24; }
  return out;
}
export async function sha256Hex(blob) {
  const buf = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
