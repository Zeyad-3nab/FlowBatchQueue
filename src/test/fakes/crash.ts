/** Named persistence/step boundaries where a worker kill can be simulated (acceptance-tests §0, AT-SW-06). */
export type CrashBoundary =
  | 'afterT1' | 'afterDispatchMarker' | 'afterAdapterAccept' | 'afterJobAccepted'
  | 'afterPollResultBeforeCommit' | 'beforeW3' | 'afterW3'
  | 'afterUrlCreated' | 'afterDownloadCallBeforePersist' | 'afterDownloadIdPersist';

export const ALL_CRASH_BOUNDARIES: readonly CrashBoundary[] = [
  'afterT1', 'afterDispatchMarker', 'afterAdapterAccept', 'afterJobAccepted',
  'afterPollResultBeforeCommit', 'beforeW3', 'afterW3',
  'afterUrlCreated', 'afterDownloadCallBeforePersist', 'afterDownloadIdPersist',
];

export class SimulatedCrash extends Error {
  constructor(public readonly boundary: CrashBoundary) {
    super(`simulated crash at ${boundary}`);
    this.name = 'SimulatedCrash';
  }
}

/** Production code calls `crash.hit(boundary)` at each boundary; tests arm one to throw SimulatedCrash exactly once. */
export class CrashInjector {
  private armed = new Map<CrashBoundary, number>();
  readonly hits: CrashBoundary[] = [];

  /** Throw on the `nth` (default first) time `boundary` is reached. */
  arm(boundary: CrashBoundary, nth = 1): void { this.armed.set(boundary, nth); }
  disarm(): void { this.armed.clear(); }

  hit(boundary: CrashBoundary): void {
    this.hits.push(boundary);
    const left = this.armed.get(boundary);
    if (left === undefined) return;
    if (left <= 1) { this.armed.delete(boundary); throw new SimulatedCrash(boundary); }
    this.armed.set(boundary, left - 1);
  }
}
