/** Backoff and idempotency keys (queue-engine-spec §9). */
import type { BatchId, EpochMs, RetryPolicy } from '../types';

/** delay(n) = min(maxMs, baseMs * factor^(n-1)) * (1 + jitter * (2*rng() - 1)), n ≥ 1. */
export function backoffDelay(b: RetryPolicy['backoff'], n: number, rng: () => number): number {
  const exp = Math.min(b.maxMs, b.baseMs * Math.pow(b.factor, Math.max(0, n - 1)));
  return Math.max(0, exp * (1 + b.jitter * (2 * rng() - 1)));
}

/** notBefore = now + max(delay(attempts), retryAfterMs ?? 0). */
export function retryNotBefore(now: EpochMs, b: RetryPolicy['backoff'], n: number, rng: () => number, retryAfterMs?: number): EpochMs {
  return now + Math.max(backoffDelay(b, n, rng), retryAfterMs ?? 0);
}

export function idempotencyKey(batchId: BatchId | string, jobKey: string, submissionSeq: number): string {
  return `${batchId}:${jobKey}:s${submissionSeq}`;
}

export function clamp(v: number, lo: number, hi: number): number { return Math.min(hi, Math.max(lo, v)); }
