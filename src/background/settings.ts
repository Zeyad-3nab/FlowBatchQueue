/** Settings (data-model Settings, TD-04: chrome.storage.local). Normalisation is defensive: unknown/missing fields get defaults. */
import type { BatchConfig, SchedulingPolicy, Settings } from '../core/types';
import { applyPreset, defaultBatchConfig, type SpeedPreset } from '../core/engine/defaults';
import { agentBatchSizeOf } from '../adapters/flow-assist/shared';

export const SETTINGS_SCHEMA_VERSION = 1;
export const GiB = 1024 * 1024 * 1024;

export function defaultSettings(): Settings {
  const c = defaultBatchConfig();
  const { adapterId: _ignored, ...rest } = c;
  void _ignored;
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    defaults: { ...rest, model: 'demo-image', speed: 'balanced' },
    history: { maxBatchesPerKind: 10, maxStoredBytes: GiB },
  };
}

function isObj(x: unknown): x is Record<string, unknown> { return typeof x === 'object' && x !== null && !Array.isArray(x); }

/** Deep merge of plain objects; arrays and primitives replace. */
export function deepMerge<T>(base: T, over: unknown): T {
  if (!isObj(base) || !isObj(over)) return (over === undefined ? base : (over as T));
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) continue;
    const b = (base as Record<string, unknown>)[k];
    out[k] = isObj(b) && isObj(v) ? deepMerge(b, v) : v;
  }
  return out as T;
}

export function normalizeSettings(raw: unknown): Settings {
  const d = defaultSettings();
  if (!isObj(raw)) return d;
  const s = deepMerge(d, raw);
  s.schemaVersion = SETTINGS_SCHEMA_VERSION;
  s.history.maxBatchesPerKind = Math.max(1, Math.min(100, Math.floor(Number(s.history.maxBatchesPerKind) || 10)));
  s.history.maxStoredBytes = Math.max(1024 * 1024, Number(s.history.maxStoredBytes) || GiB);
  return s;
}

/**
 * Google Flow assisted batches: one prompt box ⇒ one job at a time; the user presses Generate, so a job may wait a while
 * (30 min before it times out and its prompt is cleared); a poll may include collecting the downloaded file (60 s).
 */
export function flowScheduling(s: SchedulingPolicy, adapterOptions: Record<string, unknown> = {}): SchedulingPolicy {
  const base: SchedulingPolicy = {
    ...s, maxConcurrent: 1, minStaggerMs: 300, pollIntervalMs: 1000, minPollIntervalMs: 1000,
    callTimeoutMs: 60_000, leaseTtlMs: 130_000, jobTimeoutMs: 30 * 60_000,
  };
  // Flow Agent batches: a whole batch of jobs is in flight at once (collected on the page, sent by the user with one press).
  // A job may wait for its batch to fill, for the user, and for one retry in the next batch: 60 min.
  if (adapterOptions.submitMode === 'agent') return { ...base, maxConcurrent: agentBatchSizeOf(adapterOptions), jobTimeoutMs: 60 * 60_000 };
  return base;
}

/** Batch config = settings defaults ⊕ the request's overrides, with the speed preset applied to scheduling. */
export function configFromSettings(s: Settings, adapterId: string, over: unknown): BatchConfig {
  const { speed, ...defaults } = s.defaults;
  const merged = deepMerge<BatchConfig & { speed?: SpeedPreset }>({ ...defaults, adapterId, speed }, over);
  const preset = merged.speed ?? speed;
  delete merged.speed;
  if (preset !== 'custom') merged.scheduling = applyPreset(merged.scheduling, preset);
  if (merged.kind === 'video' && !merged.video) merged.video = { mode: 'text', durationSec: 8 };
  if (merged.kind === 'image') delete merged.video;
  return merged;
}
