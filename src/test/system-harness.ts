/**
 * System harness for P3/P4: the real orchestrator, download manager and command router over fake-indexeddb and fake Chrome
 * ports, driven by a FakeClock. `restartWorker()` discards every in-memory component (a service-worker kill) and keeps the
 * database, the fake Chrome downloads and the MockRemote (remote work keeps progressing), then runs recovery.
 */
import { World } from './world';
import { MockRemote } from '../adapters/mock/remote';
import { MockFlowAdapter } from '../adapters/mock/adapter';
import { Script } from '../adapters/mock/script';
import { Store } from '../infra/idb/store';
import { wire, type System } from '../background/system';
import { FakeBlobHost, FakeBroadcast, FakeDownloads, FakeLocks, FakeSettings, FakeWake, clockTimers } from './fakes/chrome';
import type { CommandArgs, CommandName, Reply } from '../shared/protocol';
import type { Batch, BatchId, DownloadTask, Job, QueueState } from '../core/types';
import { checkInvariants } from '../core/engine/invariants';
import type { FlowAdapter } from '../adapters/flow/FlowAdapter';

export interface HarnessOptions {
  script?: Script; seed?: number; settings?: unknown;
  /** Wrap the mock adapter (e.g. in the RoutingAdapter with a fake Google Flow tab). Called on every (re)boot. */
  wrapAdapter?: (mock: MockFlowAdapter) => FlowAdapter;
}

export class Harness {
  readonly world: World;
  readonly remote = new MockRemote();
  readonly script: Script;
  readonly blobHost = new FakeBlobHost();
  readonly downloads: FakeDownloads;
  readonly settings = new FakeSettings();
  readonly broadcast = new FakeBroadcast();
  readonly locks = new FakeLocks();
  store!: Store;
  sys!: System;
  wake!: FakeWake;
  adapter!: MockFlowAdapter;
  epoch = 0;
  private cmdSeq = 0;
  private readonly wrapAdapter: HarnessOptions['wrapAdapter'];

  private constructor(o: HarnessOptions) {
    this.world = World.create({ seed: o.seed ?? 1 });
    this.script = o.script ?? new Script();
    this.downloads = new FakeDownloads(this.world.clock, this.blobHost);
    if (o.settings !== undefined) this.settings.value = o.settings;
    this.wrapAdapter = o.wrapAdapter;
  }

  static async create(o: HarnessOptions = {}): Promise<Harness> {
    const h = new Harness(o);
    h.store = await Store.open(h.world.idb);
    h.boot();
    await h.sys.orchestrator.recover('installed');
    await h.quiesce();
    return h;
  }

  get clock() { return this.world.clock; }

  private boot(): void {
    this.epoch++;
    this.adapter = new MockFlowAdapter(this.remote, this.world.clock, this.script, () => this.world.rng.next());
    const clock = this.world.clock;
    this.sys = wire({
      store: this.store, clock, rng: this.world.rng, ids: this.world.ids, timers: clockTimers(clock),
      createWake: onFire => (this.wake = new FakeWake(clock, onFire)),
      locks: this.locks, broadcast: this.broadcast, downloads: this.downloads, blobHost: this.blobHost, adapter: this.wrapAdapter ? this.wrapAdapter(this.adapter) : this.adapter,
      settings: this.settings, crash: this.world.crash, ownerId: `worker${this.epoch}`, extensionId: 'fake-ext', stamp: () => '20261121-120000',
    });
    const sys = this.sys;
    this.wake.onAlarm = () => { void sys.orchestrator.tick(); };
    this.downloads.onChanged = id => { void sys.downloads.onChanged(id); };
  }

  /** Simulated service-worker death + restart: memory is gone, IndexedDB/Chrome/remote survive. */
  async restartWorker(reason: 'wake' | 'startup' = 'wake', o: { browserRestart?: boolean } = {}): Promise<void> {
    this.sys.orchestrator.kill();
    this.wake.clearAll();
    if (o.browserRestart) this.blobHost.destroy();
    this.store.close();
    this.store = await Store.open(this.world.idb);
    this.boot();
    await this.sys.orchestrator.recover(reason);
    await this.quiesce();
  }

  private idle(): boolean {
    return this.sys.orchestrator.busy === 0 && this.sys.downloads.busy === 0 && this.store.active === 0;
  }

  /** Let real-async work (IndexedDB, promise chains) finish without advancing fake time. */
  async quiesce(): Promise<void> {
    let calm = 0;
    for (let i = 0; i < 5000 && calm < 4; i++) {
      await new Promise<void>(r => setImmediate(r));
      calm = this.idle() ? calm + 1 : 0;
    }
  }

  async advance(ms: number): Promise<void> {
    const target = this.clock.now() + ms;
    for (let guard = 0; guard < 100_000; guard++) {
      await this.quiesce();
      const n = this.clock.nextTimerAt();
      if (n === undefined || n > target) break;
      await this.clock.advance(Math.max(0, n - this.clock.now()));
    }
    await this.clock.advance(Math.max(0, target - this.clock.now()));
    await this.quiesce();
  }

  async runUntil(pred: () => Promise<boolean>, maxMs = 3_600_000, step = 1000): Promise<boolean> {
    for (let spent = 0; spent <= maxMs; spent += step) {
      if (await pred()) return true;
      await this.advance(step);
    }
    return pred();
  }

  async cmd<N extends CommandName>(name: N, args: CommandArgs[N], commandId?: string): Promise<Reply> {
    const r = await this.sys.commands.handle({ type: 'fbq-cmd', name, commandId: commandId ?? `cmd${++this.cmdSeq}`, args });
    await this.quiesce();
    return r;
  }

  async ok<N extends CommandName>(name: N, args: CommandArgs[N]): Promise<Record<string, unknown>> {
    const r = await this.cmd(name, args);
    if (!r.ok) throw new Error(`${name} failed: ${r.error.code} ${r.error.message} ${JSON.stringify(r.error.diagnostics ?? r.error.fields ?? '')}`);
    return r.data as Record<string, unknown>;
  }

  /** Create + start a batch; returns its id. */
  async start(text: string, config: CommandArgs['createBatch']['config'] = {}): Promise<BatchId> {
    const d = await this.ok('createBatch', { text, config, start: true });
    return d.batchId as BatchId;
  }

  batch(id: BatchId): Promise<Batch | undefined> { return this.store.getBatch(id); }
  async state(id: BatchId): Promise<QueueState> { const s = await this.store.loadQueueState(id); if (!s) throw new Error('no batch'); return s; }
  async jobs(id: BatchId): Promise<Job[]> { return (await this.store.jobsOf(id)).sort((a, b) => a.promptIndex - b.promptIndex || a.variant - b.variant); }
  tasks(id: BatchId): Promise<DownloadTask[]> { return this.store.tasksOf(id); }

  async invariants(id: BatchId): Promise<string[]> {
    const s = await this.state(id);
    const bad = checkInvariants(s);
    const tasks = await this.tasks(id);
    // 9: every output task refers to a succeeded job; 17: unique filenames per batch
    for (const t of tasks) if (t.kind === 'output' && s.jobs[t.jobId as Job['id']]?.status !== 'succeeded') bad.push(`inv9: task ${t.id} for non-succeeded job`);
    const names = tasks.map(t => t.filename.toLowerCase());
    if (new Set(names).size !== names.length) bad.push('inv17: duplicate filenames');
    // 12: blobs of non-terminal tasks exist
    for (const t of tasks) if (['pending', 'ready', 'downloading'].includes(t.status) && t.source.type === 'stored' && t.kind === 'export' && !(await this.store.hasBlob(t.source.blobKey))) bad.push(`inv12: blob of ${t.id} missing`);
    return bad;
  }

  async done(id: BatchId): Promise<boolean> {
    const b = await this.batch(id);
    if (!b || !['completed', 'stopped'].includes(b.status)) return false;
    const tasks = await this.tasks(id);
    return tasks.every(t => !['pending', 'acquiring', 'downloading'].includes(t.status) && !(t.status === 'ready' && !t.needsUserAction));
  }
}
