/** Default configuration and speed presets (queue-engine-spec §7.2, §9). */
import type { BatchConfig, DownloadConfig, RetryPolicy, SchedulingPolicy } from '../types';
import { emptyReferenceSelection } from '../prompt/validate';

export type SpeedPreset = 'slow' | 'balanced' | 'fast' | 'custom';

export function defaultScheduling(): SchedulingPolicy {
  return {
    maxConcurrent: 2, minStaggerMs: 1500, pollIntervalMs: 5000, minPollIntervalMs: 1000, maxPollIntervalMs: 300_000,
    maxPollFailures: 8, callTimeoutMs: 25_000, jobTimeoutMs: 600_000, leaseTtlMs: 90_000, stopGraceMs: 120_000,
    acceptLateResults: true,
    throttle: { enabled: true, maxLevel: 3, cooldownMs: 30_000, recoveryStreak: 10 },
  };
}

export function defaultRetry(): RetryPolicy {
  return {
    maxAttempts: 3,
    backoff: { baseMs: 2000, factor: 2, maxMs: 60_000, jitter: 0.2 },
    retryOn: ['TRANSIENT', 'TIMEOUT', 'RATE_LIMITED'],
    orphanRecoveryLimit: 5,
    onUnknownAcceptance: 'indeterminate',
  };
}

export function defaultDownload(): DownloadConfig {
  return {
    enabled: true, subfolders: false, folderRoot: 'FlowBatch', namingTemplate: 'seq', maxAttempts: 4,
    backoff: { baseMs: 2000, factor: 2, maxMs: 60_000, jitter: 0.2 }, maxUrlRecreations: 5,
    stallTimeoutMs: 60_000, urlFailureThreshold: 3, dataUrlMaxBytes: 1024 * 1024,
  };
}

/** slow = 1 / 2500 ms, balanced = 2 / 1500 ms, fast = 3 / 700 ms, custom = 1 / user value (1–60 s). */
export function applyPreset(s: SchedulingPolicy, preset: SpeedPreset, customStaggerMs = 1500): SchedulingPolicy {
  switch (preset) {
    case 'slow': return { ...s, maxConcurrent: 1, minStaggerMs: 2500 };
    case 'balanced': return { ...s, maxConcurrent: 2, minStaggerMs: 1500 };
    case 'fast': return { ...s, maxConcurrent: 3, minStaggerMs: 700 };
    case 'custom': return { ...s, maxConcurrent: 1, minStaggerMs: Math.min(60_000, Math.max(1000, customStaggerMs)) };
  }
}

export function defaultBatchConfig(over: Partial<BatchConfig> = {}): BatchConfig {
  return {
    kind: 'image', adapterId: 'mock', model: 'mock-image', aspect: '1:1', variantsPerPrompt: 1,
    references: emptyReferenceSelection(), maxReferencesPerJob: 100,
    scheduling: defaultScheduling(), retry: defaultRetry(), download: defaultDownload(), adapterOptions: {},
    ...over,
  };
}
