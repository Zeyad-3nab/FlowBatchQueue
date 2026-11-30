/** Configuration validation (AT-LEASE-08, AT-AMB-17). Pure. */
import type { AdapterTraits, BatchConfig, ReferenceLimits } from '../types';

/** Effective cap for the resolved `reference` list of one job (queue-engine-spec §3.7). */
export function referenceListCap(config: Pick<BatchConfig, 'kind' | 'maxReferencesPerJob'>, limits: ReferenceLimits): number {
  return Math.min(config.maxReferencesPerJob, config.kind === 'video' ? limits.video.refs : limits.image.total);
}

export interface ConfigIssue { code: 'INVALID_CONFIG'; field: string; message: string }

export function validateConfig(c: BatchConfig, adapter: AdapterTraits): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const bad = (field: string, message: string): void => { issues.push({ code: 'INVALID_CONFIG', field, message }); };
  const s = c.scheduling;
  if (s.leaseTtlMs < 2 * s.callTimeoutMs + 5000) {
    bad('scheduling.leaseTtlMs', `leaseTtlMs (${s.leaseTtlMs}) must be at least 2 × callTimeoutMs + 5000 (${2 * s.callTimeoutMs + 5000}).`);
  }
  if (c.retry.onUnknownAcceptance === 'retry_same_key' && !adapter.submitIsIdempotent) {
    bad('retry.onUnknownAcceptance', "'retry_same_key' requires an adapter whose submit is idempotent.");
  }
  if (!Number.isInteger(c.retry.maxAttempts) || c.retry.maxAttempts < 1) bad('retry.maxAttempts', 'maxAttempts must be an integer ≥ 1.');
  if (!Number.isInteger(s.maxConcurrent) || s.maxConcurrent < 1) bad('scheduling.maxConcurrent', 'maxConcurrent must be an integer ≥ 1.');
  if (s.minStaggerMs < 0) bad('scheduling.minStaggerMs', 'minStaggerMs must be ≥ 0.');
  if (s.minPollIntervalMs < 1 || s.maxPollIntervalMs < s.minPollIntervalMs) bad('scheduling.pollInterval', 'poll interval bounds are inconsistent.');
  if (s.pollIntervalMs < 1) bad('scheduling.pollIntervalMs', 'pollIntervalMs must be ≥ 1.');
  if (s.maxPollFailures < 0) bad('scheduling.maxPollFailures', 'maxPollFailures must be ≥ 0.');
  if (!Number.isInteger(c.variantsPerPrompt) || c.variantsPerPrompt < 1) bad('variantsPerPrompt', 'variantsPerPrompt must be an integer ≥ 1.');
  if (c.retry.backoff.factor < 1 || c.retry.backoff.baseMs < 0 || c.retry.backoff.jitter < 0 || c.retry.backoff.jitter > 1) bad('retry.backoff', 'backoff parameters are out of range.');
  return issues;
}
