import type { Clock } from '../../ports';
import type { EpochMs } from '../../core/types';

interface Timer { id: number; at: EpochMs; seq: number; fn: () => void | Promise<void> }

/** Deterministic clock with timers. `advance` runs due timers in (time, creation) order. */
export class FakeClock implements Clock {
  private t: EpochMs;
  private timers: Timer[] = [];
  private nextId = 1;
  private seq = 0;
  constructor(start: EpochMs = 1_700_000_000_000) { this.t = start; }

  now(): EpochMs { return this.t; }

  setTimeout(fn: () => void | Promise<void>, ms: number): number {
    const id = this.nextId++;
    this.timers.push({ id, at: this.t + Math.max(0, ms), seq: this.seq++, fn });
    return id;
  }

  clearTimeout(id: number): void { this.timers = this.timers.filter(x => x.id !== id); }

  pendingTimers(): number { return this.timers.length; }

  /** Time of the earliest pending timer, if any. */
  nextTimerAt(): EpochMs | undefined {
    let m: EpochMs | undefined;
    for (const x of this.timers) if (m === undefined || x.at < m) m = x.at;
    return m;
  }

  /** Advance time by `ms`, firing every timer that becomes due, awaiting each callback. */
  async advance(ms: number): Promise<void> {
    const target = this.t + ms;
    for (;;) {
      const due = this.timers
        .filter(x => x.at <= target)
        .sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
      if (!due) break;
      this.timers = this.timers.filter(x => x.id !== due.id);
      this.t = Math.max(this.t, due.at);
      await due.fn();
    }
    this.t = target;
  }
}
