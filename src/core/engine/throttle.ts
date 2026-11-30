/** Throttle (queue-engine-spec §7.3). Pure functions over Batch.throttle. */
import type { Batch, EpochMs, FlowErrorCode, SchedulingPolicy } from '../types';

export type ThrottleState = Batch['throttle'];

export function effectiveConcurrency(s: SchedulingPolicy, level: number): number {
  return Math.max(1, Math.floor(s.maxConcurrent / Math.pow(2, level)));
}

export function effectiveStagger(s: SchedulingPolicy, level: number): number {
  return s.minStaggerMs * (1 + level);
}

/** Codes that count as throttle signals. `recentTransient` = another transient error within 30 s. */
export function escalates(code: FlowErrorCode, recentTransient: boolean): boolean {
  if (code === 'RATE_LIMITED') return true;
  return (code === 'TRANSIENT' || code === 'TIMEOUT') && recentTransient;
}

export function onSignal(t: ThrottleState, s: SchedulingPolicy, now: EpochMs, code: FlowErrorCode, recentTransient: boolean): ThrottleState {
  if (!s.throttle.enabled || !escalates(code, recentTransient)) return t;
  const next: ThrottleState = { ...t, successStreak: 0 };
  if (t.level < s.throttle.maxLevel && now - t.lastChangeAt >= s.throttle.cooldownMs) {
    next.level = t.level + 1;
    next.lastChangeAt = now;
  }
  return next;
}

export function onSuccess(t: ThrottleState, s: SchedulingPolicy, now: EpochMs): ThrottleState {
  if (!s.throttle.enabled || t.level === 0) return t.successStreak === 0 ? t : { ...t, successStreak: 0 };
  const streak = t.successStreak + 1;
  if (streak >= s.throttle.recoveryStreak) return { level: t.level - 1, lastChangeAt: now, successStreak: 0 };
  return { ...t, successStreak: streak };
}
