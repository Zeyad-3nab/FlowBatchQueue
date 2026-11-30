import { log, readLog, clearLog, putBlob, getBlob, delBlob, makeBytes, sha256Hex, sleep } from './common.js';

const $ = id => document.getElementById(id);
const out = (x) => { $('out').textContent = typeof x === 'string' ? x : JSON.stringify(x, null, 2); };
const send = (m) => chrome.runtime.sendMessage(m);
const mbBytes = () => Math.max(1, Number($('mb').value)) * 1024 * 1024;
let lastDownloadId = null, lastUrl = null;

$('env').textContent = `Chrome ${navigator.userAgent.match(/Chrome\/([\d.]+)/)?.[1]} · ${new Date().toISOString()}`;

document.querySelectorAll('[data-a]').forEach(b => b.addEventListener('click', async () => out(await send({ cmd: b.dataset.a }))));

// S2: the page also asks for the lock, from a different context, while the worker holds it.
chrome.runtime.onMessage.addListener((m, _s, reply) => {
  if (m.cmd !== 'S2-probe') return;
  navigator.locks.request('s2', { ifAvailable: true }, lock => reply({ page_got: !!lock }));
  return true;
});
$('s2').onclick = async () => out(await send({ cmd: 'S2-locks' }));

// S3
async function storeTestBlob() {
  const bytes = mbBytes();
  const parts = []; // build in 1 MiB parts so memory stays modest
  for (let i = 0; i < bytes; i += 1 << 20) parts.push(makeBytes(Math.min(1 << 20, bytes - i), i + 1));
  const blob = new Blob(parts, { type: 'application/octet-stream' });
  await putBlob('s3-test', blob);
  const sum = await sha256Hex(blob);
  await log('S3', 'stored', { bytes: blob.size, sha256: sum });
  return { bytes: blob.size, sha256: sum };
}
$('s3-store').onclick = async () => out(await storeTestBlob());

async function startDownload(label) {
  const t0 = performance.now();
  const r = await send({ cmd: 'S3-download-stored', key: 's3-test', filename: `spike/${label}_${Date.now()}.bin` });
  if (r?.ok) { lastDownloadId = r.id; lastUrl = r.url; }
  await log('S3', `start-${label}`, { r, ms: Math.round(performance.now() - t0) });
  return r;
}
$('s3a').onclick = async () => { if (!(await getBlob('s3-test'))) await storeTestBlob(); out(await startDownload('S3a')); };
$('s3b-delay').onclick = async () => {
  if (!(await getBlob('s3-test'))) await storeTestBlob();
  const r0 = await send({ target: 'noop', cmd: 'noop' }).catch(() => null); void r0;
  const made = await send({ cmd: 'S3-download-stored', key: 's3-test', filename: `spike/S3b_probe_${Date.now()}.bin` }); // creates the offscreen doc + URL early
  await log('S3', 'S3b-url-created-early', { made });
  lastUrl = made.url;
  try { await chrome.downloads.cancel(made.id); await chrome.downloads.erase({ id: made.id }); } catch {}
  const s = Number($('delay').value);
  out(`waiting ${s}s; stop the service worker meanwhile (chrome://serviceworker-internals)…`);
  await sleep(s * 1000);
  // After the delay, is the SAME url still downloadable from the page?
  try {
    const id = await chrome.downloads.download({ url: lastUrl, filename: `spike/S3b_${Date.now()}.bin`, conflictAction: 'uniquify' });
    await log('S3', 'S3b-late-download-called', { id, waited_s: s });
    out({ ok: true, id });
  } catch (e) { await log('S3', 'S3b-late-download-rejected', { err: String(e) }); out({ ok: false, err: String(e) }); }
};
$('s3c-destroy').onclick = async () => {
  if (!(await getBlob('s3-test'))) await storeTestBlob();
  const r = await startDownload('S3c_destroy');
  await send({ cmd: 'S3-destroy-offscreen' });
  out(r);
};
$('s3c-revoke').onclick = async () => {
  if (!(await getBlob('s3-test'))) await storeTestBlob();
  const r = await startDownload('S3c_revoke');
  await send({ cmd: 'S3-revoke', url: r.url });
  out(r);
};
$('s3-erase').onclick = async () => out(await send({ cmd: 'S7-cancel-erase', id: lastDownloadId }));

// S3d: binary search the largest data: URL that chrome.downloads accepts (called from this extension page).
$('s3d').onclick = async () => {
  const toDataUrl = (n) => new Promise((res, rej) => {
    const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = () => rej(fr.error);
    fr.readAsDataURL(new Blob([makeBytes(n, 9)], { type: 'application/octet-stream' }));
  });
  const works = async (n) => {
    try {
      const id = await chrome.downloads.download({ url: await toDataUrl(n), filename: `spike/S3d_${n}.bin`, conflictAction: 'uniquify' });
      await sleep(1500);
      const [it] = await chrome.downloads.search({ id });
      const ok = it && it.state === 'complete' && it.fileSize === n;
      await chrome.downloads.erase({ id }); return !!ok;
    } catch (e) { await log('S3', 'S3d-reject', { n, err: String(e) }); return false; }
  };
  let lo = 64 * 1024, hi = 64 * 1024 * 1024; // find largest good size in [64 KiB, 64 MiB]
  if (!(await works(lo))) return out('even 64 KiB failed');
  while (hi - lo > 256 * 1024) { const mid = (lo + hi) >> 1; if (await works(mid)) lo = mid; else hi = mid; out({ lo, hi }); }
  await log('S3', 'S3d-result', { largest_ok_bytes: lo });
  out({ largest_ok_bytes: lo });
};

// S3e: stream a stored blob to a user-chosen file (needs a click: user gesture).
$('s3e').onclick = async () => {
  if (!(await getBlob('s3-test'))) await storeTestBlob();
  try {
    const h = await showSaveFilePicker({ suggestedName: 's3e.bin' });
    const w = await h.createWritable();
    const blob = await getBlob('s3-test');
    const t0 = performance.now();
    await blob.stream().pipeTo(w);
    await log('S3', 'S3e-ok', { bytes: blob.size, ms: Math.round(performance.now() - t0) });
    out({ ok: true, bytes: blob.size });
  } catch (e) { await log('S3', 'S3e-failed', { err: String(e) }); out({ ok: false, err: String(e) }); }
};

// S5: staged cumulative storage; each stage adds blobs, verifies a sample, records quota and timings.
const STAGES_MB = [64, 128, 256, 512, 768, 1024];
$('s5').onclick = async () => {
  const done = Number(localStorage.getItem('s5-stage') ?? 0);
  if (done >= STAGES_MB.length) return out('all stages done');
  const target = STAGES_MB[done] * 1024 * 1024;
  let have = Number(localStorage.getItem('s5-bytes') ?? 0), n = Number(localStorage.getItem('s5-n') ?? 0);
  const t0 = performance.now(); let verifiedOk = true;
  while (have < target) {
    const size = (n % 8 === 0) ? 16 * 1024 * 1024 : 1024 * 1024; // mix: many 1 MiB, some 16 MiB
    const blob = new Blob([makeBytes(size, n + 1)]);
    const sum = await sha256Hex(blob);
    await putBlob(`s5-${n}`, blob);
    if (n % 5 === 0) { const back = await getBlob(`s5-${n}`); if ((await sha256Hex(back)) !== sum) verifiedOk = false; }
    have += size; n += 1;
  }
  const writeMs = Math.round(performance.now() - t0);
  const est = await navigator.storage.estimate();
  const mem = performance.memory ? { usedJS: performance.memory.usedJSHeapSize, totalJS: performance.memory.totalJSHeapSize } : null;
  const t1 = performance.now(); const rb = await getBlob('s5-0'); await sha256Hex(rb); const readMs = Math.round(performance.now() - t1);
  const row = { stageMB: STAGES_MB[done], blobs: n, bytes: have, writeMs, firstBlobReadMs: readMs, verifiedOk, usage: est.usage, quota: est.quota, mem, persisted: await navigator.storage.persisted?.() };
  await log('S5', 'stage', row);
  localStorage.setItem('s5-stage', String(done + 1)); localStorage.setItem('s5-bytes', String(have)); localStorage.setItem('s5-n', String(n));
  $('s5state').textContent = `stages done: ${done + 1}/${STAGES_MB.length}`;
  out(row);
};
$('s5-reset').onclick = async () => {
  const n = Number(localStorage.getItem('s5-n') ?? 0);
  for (let i = 0; i < n; i++) await delBlob(`s5-${i}`);
  ['s5-stage', 's5-bytes', 's5-n'].forEach(k => localStorage.removeItem(k));
  await log('S5', 'reset', { deleted: n }); out({ deleted: n }); $('s5state').textContent = '';
};

// S6
$('s6-api').onclick = async () => out(await send({ cmd: 'S6-long-event', mode: 'api', minutes: 4 }));
$('s6-silent').onclick = async () => out(await send({ cmd: 'S6-long-event', mode: 'silent', minutes: 4 }));

// S7
$('s7').onclick = async () => out((await send({ cmd: 'S7-search', query: { orderBy: ['-startTime'], limit: 10 } })).items?.map(i => ({ id: i.id, state: i.state, bytesReceived: i.bytesReceived, totalBytes: i.totalBytes, exists: i.exists, canResume: i.canResume, error: i.error, filename: i.filename })));

// Log
$('show').onclick = async () => out((await readLog()).map(r => `${r.iso} ${r.spike} ${r.event} ${JSON.stringify(r.data)}`).join('\n'));
$('export').onclick = async () => {
  const blob = new Blob([JSON.stringify(await readLog(), null, 2)], { type: 'application/json' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `spike-log-${Date.now()}.json`; a.click();
};
$('clear').onclick = async () => { await clearLog(); out('cleared'); };
