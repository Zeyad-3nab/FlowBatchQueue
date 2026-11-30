/**
 * Service-worker entry (background-lifecycle §2). Every listener is registered synchronously at the top level; the system is
 * wired once IndexedDB is open, and recovery (R1–R8) runs on every worker start.
 */
import { Store } from '../infra/idb/store';
import { FutureVersionError } from '../infra/idb/schema';
import {
  ChannelBroadcast, ChromeWake, OffscreenBlobHost, chromeDownloads, chromeSettings, mathRng, realTimers, systemClock, uuidIds, webLocks,
} from '../infra/chrome/ports';
import { DemoAdapter } from '../adapters/demo/demo-adapter';
import { canvasRenderer } from '../adapters/demo/canvas-renderer';
import { FlowAssistAdapter } from '../adapters/flow-assist/adapter';
import { RoutingAdapter } from '../adapters/router';
import { ChromeFlowBridge } from '../infra/chrome/flow-bridge';
import { wire, type System } from './system';
import { TICK_ALARM } from './orchestrator';
import type { Reply } from '../shared/protocol';

let sys: System | undefined;
/** Created at the top level: its download hook must work even before the database is open. */
const flowBridge = new ChromeFlowBridge();
let readOnlyReason: string | undefined;

async function boot(): Promise<System | undefined> {
  let store: Store;
  try {
    store = await Store.open(indexedDB);
  } catch (e) {
    // R1: a newer schema on disk ⇒ read-only "update required" mode; never touch the data
    readOnlyReason = e instanceof FutureVersionError ? e.message : `Cannot open the database: ${e instanceof Error ? e.message : String(e)}`;
    return undefined;
  }
  sys = wire({
    store, clock: systemClock, rng: mathRng, ids: uuidIds, timers: realTimers, createWake: onFire => new ChromeWake(onFire),
    locks: webLocks, broadcast: new ChannelBroadcast(), downloads: chromeDownloads, blobHost: new OffscreenBlobHost(),
    adapter: new RoutingAdapter(new FlowAssistAdapter(flowBridge), new DemoAdapter(canvasRenderer, () => Date.now())), settings: chromeSettings,
    ownerId: `sw_${crypto.randomUUID().slice(0, 8)}`, extensionId: chrome.runtime.id,
    hasAlarm: async () => (await chrome.alarms.get(TICK_ALARM)) !== undefined,
  });
  await sys.orchestrator.recover('wake');
  return sys;
}

const ready = boot().catch(e => { readOnlyReason = String(e); return undefined; });

// Clicking the toolbar icon opens the side panel (also re-applied on install/update below).
void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => undefined);

chrome.runtime.onInstalled.addListener(d => {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => undefined);
  void ready.then(s => s?.orchestrator.recover(d.reason === 'update' ? 'update' : 'installed'));
});

chrome.runtime.onStartup.addListener(() => { void ready.then(s => s?.orchestrator.recover('startup')); });

chrome.alarms.onAlarm.addListener(a => { if (a.name === TICK_ALARM) void ready.then(s => s?.orchestrator.tick()); });

chrome.runtime.onMessage.addListener((m: unknown, _sender, reply: (r: Reply) => void) => {
  if (typeof m !== 'object' || m === null || (m as { type?: string }).type !== 'fbq-cmd') return false; // offscreen traffic etc.
  void ready.then(async s => {
    if (!s) { reply({ ok: false, error: { code: 'READ_ONLY', message: readOnlyReason ?? 'Database unavailable.' } }); return; }
    if (!s.commands.isCommand(m)) { reply({ ok: false, error: { code: 'BAD_REQUEST', message: 'Malformed command.' } }); return; }
    reply(await s.commands.handle(m));
  });
  return true; // async reply
});

chrome.downloads.onChanged.addListener(delta => {
  if (!delta.state && !delta.error) return;
  void ready.then(s => s?.downloads.onChanged(delta.id));
});

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  if (flowBridge.onDeterminingFilename(item, suggest)) return true; // Flow's own download of a result we are collecting
  if (!sys) { suggest(); return; }
  return sys.downloads.onDeterminingFilename(item, s => (s ? suggest(s) : suggest()));
});
