import type { Rng, IdGen } from '../../ports';

/** mulberry32: small, fast, seedable. */
export class SeededRng implements Rng {
  private s: number;
  constructor(seed: number) { this.s = seed >>> 0; }
  next(): number {
    this.s = (this.s + 0x6d2b79f5) >>> 0;
    let t = this.s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
}

export class CounterIdGen implements IdGen {
  private n = 0;
  next(kind: string): string { this.n += 1; return `${kind}_${String(this.n).padStart(6, '0')}`; }
}
