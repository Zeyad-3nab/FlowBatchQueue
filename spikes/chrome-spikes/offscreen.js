// Offscreen document: derives disposable blob: URLs from bytes of record stored in IndexedDB.
import { getBlob, log } from './common.js';

const urls = new Set();
log('S3', 'offscreen-boot', {});
chrome.runtime.onMessage.addListener((m, _s, reply) => {
  if (m.target !== 'offscreen') return;
  (async () => {
    if (m.cmd === 'makeUrl') {
      const blob = await getBlob(m.key);
      if (!blob) { reply({ err: 'blob missing' }); return; }
      const url = URL.createObjectURL(blob);
      urls.add(url);
      reply({ url, size: blob.size });
    } else if (m.cmd === 'revoke') {
      URL.revokeObjectURL(m.url); urls.delete(m.url); reply({ ok: true });
    } else reply({ err: 'unknown' });
  })().catch(e => reply({ err: String(e) }));
  return true;
});
