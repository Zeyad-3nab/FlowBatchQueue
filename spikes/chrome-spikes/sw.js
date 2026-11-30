// Spike service worker. Records everything it observes into IndexedDB ('log').
import { log, sleep, getBlob } from './common.js';

chrome.action.onClicked.addListener(() => chrome.tabs.create({ url: chrome.runtime.getURL('spike.html') }));

// S1/S6: every start and every alarm is logged, so worker stop/restart cycles are visible in the log.
log('boot', 'sw-start', { t: Date.now() });
chrome.alarms.onAlarm.addListener(a => log('S1', 'alarm', { name: a.name, scheduledTime: a.scheduledTime, late_ms: Date.now() - a.scheduledTime }));
chrome.runtime.onStartup.addListener(() => log('S1', 'onStartup', {}));
chrome.runtime.onInstalled.addListener(d => log('S1', 'onInstalled', d));

// S3/S7: record every download event from the browser.
chrome.downloads.onCreated.addListener(i => log('S3', 'dl-created', { id: i.id, url: String(i.url).slice(0, 60), filename: i.filename }));
chrome.downloads.onChanged.addListener(d => log('S3', 'dl-changed', { id: d.id, delta: JSON.parse(JSON.stringify(d)) }));
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  log('S3', 'dl-determining', { id: item.id, filename: item.filename, byExtensionId: item.byExtensionId });
  suggest(); // observe only
});

// Commands from the runner page.
chrome.runtime.onMessage.addListener((m, _s, reply) => {
  (async () => {
    switch (m.cmd) {
      case 'S1-start': {
        await chrome.alarms.clear('s1-periodic'); await chrome.alarms.clear('s1-oneshot-6s');
        await chrome.alarms.create('s1-periodic', { periodInMinutes: 0.5 });
        await chrome.alarms.create('s1-oneshot-6s', { delayInMinutes: 0.1 });   // asks for 6 s; log shows the real delay
        reply({ ok: true }); return;
      }
      case 'S1-stop': { await chrome.alarms.clearAll(); reply({ ok: true }); return; }
      case 'S2-locks': {
        const out = [];
        await navigator.locks.request('s2', { ifAvailable: true }, async lock => {
          out.push({ sw_got: !!lock });
          const probe = await chrome.runtime.sendMessage({ cmd: 'S2-probe' }).catch(e => ({ err: String(e) }));
          out.push({ page_probe: probe });
          await sleep(300);
        });
        await log('S2', 'locks', { out });
        reply({ ok: true, out }); return;
      }
      case 'S6-timers': {
        // setTimeout chain: does the worker survive 20/40/70 s of pure waiting? (expected: stopped ~30 s without events)
        for (const s of [20, 40, 70]) setTimeout(() => log('S6', 'timeout-fired', { s }), s * 1000);
        await log('S6', 'timeouts-armed', { at: Date.now() });
        reply({ ok: true }); return;
      }
      case 'S6-long-event': {
        // One long event with periodic extension-API activity vs. none. m.mode: 'api' | 'silent'
        const end = Date.now() + (m.minutes ?? 4) * 60000;
        await log('S6', 'long-event-begin', { mode: m.mode, until: end });
        while (Date.now() < end) {
          await sleep(10_000);
          if (m.mode === 'api') await chrome.runtime.getPlatformInfo();
          await log('S6', 'long-event-tick', { mode: m.mode });
        }
        await log('S6', 'long-event-end', { mode: m.mode });
        reply({ ok: true }); return;
      }
      case 'S3-download-stored': {
        // Ask offscreen for a blob URL from the stored blob, then download it from here (the SW).
        await ensureOffscreen();
        const r = await chrome.runtime.sendMessage({ target: 'offscreen', cmd: 'makeUrl', key: m.key });
        await log('S3', 'url-made', { key: m.key, ok: !!r?.url, err: r?.err });
        if (!r?.url) { reply({ ok: false, err: r?.err }); return; }
        try {
          const id = await chrome.downloads.download({ url: r.url, filename: m.filename, conflictAction: 'uniquify' });
          await log('S3', 'download-called', { id, filename: m.filename });
          reply({ ok: true, id, url: r.url });
        } catch (e) { await log('S3', 'download-rejected', { err: String(e) }); reply({ ok: false, err: String(e) }); }
        return;
      }
      case 'S3-destroy-offscreen': { await chrome.offscreen.closeDocument().catch(e => log('S3', 'close-err', { e: String(e) })); await log('S3', 'offscreen-closed', {}); reply({ ok: true }); return; }
      case 'S3-revoke': { const r = await chrome.runtime.sendMessage({ target: 'offscreen', cmd: 'revoke', url: m.url }).catch(e => ({ err: String(e) })); await log('S3', 'revoked', r); reply(r); return; }
      case 'S7-search': { const items = await chrome.downloads.search(m.query ?? {}); reply({ ok: true, items }); return; }
      case 'S7-cancel-erase': { await chrome.downloads.cancel(m.id).catch(e => log('S7', 'cancel-err', { e: String(e) })); await chrome.downloads.erase({ id: m.id }); await log('S7', 'cancel-erased', { id: m.id }); reply({ ok: true }); return; }
      case 'S2-probe': return; // answered by the page
      default: reply({ ok: false, err: 'unknown cmd' });
    }
  })().catch(e => reply({ ok: false, err: String(e) }));
  return true;
});

async function ensureOffscreen() {
  const ctxs = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (ctxs.length) return;
  await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['BLOBS'], justification: 'S3 spike: blob URLs for downloads' });
  await log('S3', 'offscreen-created', {});
}
void getBlob;
