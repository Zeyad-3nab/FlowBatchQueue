import { IDBFactory } from 'fake-indexeddb';
import { FakeClock, SeededRng, CounterIdGen, CrashInjector } from './fakes';
import { checkInvariants } from '../core/engine/invariants';
import type { QueueState } from '../core/types';

export interface WorldOptions { seed?: number; startTime?: number }

/**
 * Test harness (acceptance-tests §0). P1 provides the deterministic foundation only:
 * clock, rng, ids, crash injector and an isolated IndexedDB. Orchestrator, MockRemote and the fake Chrome ports
 * are added in P2/P3 as those components are specified into code.
 */
export class World {
  readonly clock: FakeClock;
  readonly rng: SeededRng;
  readonly ids: CounterIdGen;
  readonly crash: CrashInjector;
  /** A fresh, isolated IndexedDB factory. A "worker kill" later = discard components, keep this. */
  readonly idb: IDBFactory;

  private queue?: QueueState;
  private prevQueue?: QueueState;

  private constructor(o: WorldOptions) {
    this.clock = new FakeClock(o.startTime);
    this.rng = new SeededRng(o.seed ?? 1);
    this.ids = new CounterIdGen();
    this.crash = new CrashInjector();
    this.idb = new IDBFactory();
  }

  static create(o: WorldOptions = {}): World { return new World(o); }

  advance(ms: number): Promise<void> { return this.clock.advance(ms); }

  /** Called by engine runners after every reduce so that invariants() always checks the latest state. */
  observe(state: QueueState): void { this.prevQueue = this.queue; this.queue = state; }

  /** Runs the real invariant checker (data-model §6, invariants 1–10) on the latest observed state; [] when nothing is observed. */
  invariants(): string[] {
    if (!this.queue) return [];
    return checkInvariants(this.queue, this.prevQueue ? { prev: this.prevQueue } : {});
  }
}
