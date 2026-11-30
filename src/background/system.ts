/** Composition root: wires orchestrator, download manager and command router over a set of ports (real or fake). */
import type { FlowAdapter } from '../adapters/flow/FlowAdapter';
import type {
  BlobHostPort, BroadcastPort, Clock, CrashPort, DownloadsPort, IdGen, LockPort, Rng, SettingsPort, TimerPort, WakePort,
} from '../ports';
import type { Store } from '../infra/idb/store';
import { Orchestrator } from './orchestrator';
import { DownloadManager } from './download-manager';
import { CommandRouter } from './commands';

export interface SystemPorts {
  store: Store;
  clock: Clock;
  rng: Rng;
  ids: IdGen;
  timers: TimerPort;
  /** Builds the wake port; `onFire` must be called when a scheduled in-process wake fires. */
  createWake: (onFire: () => void) => WakePort;
  locks: LockPort;
  broadcast: BroadcastPort;
  downloads: DownloadsPort;
  blobHost: BlobHostPort;
  adapter: FlowAdapter;
  settings: SettingsPort;
  crash?: CrashPort;
  ownerId: string;
  extensionId?: string;
  stamp?: (at: number) => string;
  hasAlarm?: () => Promise<boolean>;
  readOnly?: boolean;
}

export interface System {
  orchestrator: Orchestrator;
  downloads: DownloadManager;
  commands: CommandRouter;
  wake: WakePort;
}

export function wire(p: SystemPorts): System {
  const holder: { o?: Orchestrator } = {};
  const wake = p.createWake(() => holder.o?.onWake());
  const o = new Orchestrator({
    store: p.store, clock: p.clock, rng: p.rng, ids: p.ids, timers: p.timers, wake, locks: p.locks, broadcast: p.broadcast,
    adapter: p.adapter, ownerId: p.ownerId, ...(p.crash ? { crash: p.crash } : {}),
  });
  holder.o = o;
  const downloads = new DownloadManager({
    store: p.store, clock: p.clock, rng: p.rng, downloads: p.downloads, blobHost: p.blobHost, adapter: p.adapter, broadcast: p.broadcast,
    invalidate: id => o.invalidate(id), requestTick: () => o.wakeAt(p.clock.now()),
    ...(p.crash ? { crash: p.crash } : {}), ...(p.extensionId ? { extensionId: p.extensionId } : {}),
  });
  o.downloads = downloads;
  const commands = new CommandRouter({
    store: p.store, clock: p.clock, ids: p.ids, adapter: p.adapter, settings: p.settings, orchestrator: o, downloads,
    ...(p.stamp ? { stamp: p.stamp } : {}), ...(p.hasAlarm ? { hasAlarm: p.hasAlarm } : {}), ...(p.readOnly ? { readOnly: true } : {}),
  });
  o.afterTick = () => commands.maintenance();
  return { orchestrator: o, downloads, commands, wake };
}
