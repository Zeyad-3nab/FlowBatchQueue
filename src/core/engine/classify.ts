/**
 * Submit-error classification (queue-engine-spec §6.2). Pure; the orchestrator applies it to whatever an adapter threw
 * before building a JobFailed event.
 *   1. a FlowError with acceptance === 'not_accepted' keeps it;
 *   2. everything else is 'unknown': missing acceptance, non-FlowError exceptions, the orchestrator's own timeout abort,
 *      AbortSignal cancellation, worker-initiated aborts;
 *   3. the orchestrator itself may assert 'not_accepted' only when the call was never made (no dispatch marker).
 */
import type { FlowError, FlowErrorCode } from '../types';

const CODES = new Set<string>([
  'AUTH_EXPIRED', 'NO_SESSION', 'RATE_LIMITED', 'QUOTA_EXHAUSTED', 'ABUSE_BLOCK', 'CONTENT_POLICY', 'TRANSIENT', 'TIMEOUT',
  'INVALID_REQUEST', 'REFERENCE_NOT_FOUND', 'CANCELLED', 'UNKNOWN',
]);

export function isFlowError(x: unknown): x is FlowError {
  return typeof x === 'object' && x !== null && typeof (x as FlowError).code === 'string' && CODES.has((x as FlowError).code) && typeof (x as FlowError).message === 'string';
}

export interface ClassifyContext {
  /** Set when the orchestrator aborted the call itself. */
  abortedBy?: 'timeout' | 'stop' | 'worker';
  /** Whether the dispatch marker had been committed (call actually started). */
  dispatched: boolean;
}

export interface Classified { error: FlowError; missingAcceptance: boolean; nonFlowError: boolean }

export function classifySubmitError(thrown: unknown, c: ClassifyContext): Classified {
  if (!c.dispatched) {
    const base = isFlowError(thrown) ? thrown : { code: 'UNKNOWN' as FlowErrorCode, message: String(thrown) };
    return { error: { ...base, acceptance: 'not_accepted' }, missingAcceptance: false, nonFlowError: !isFlowError(thrown) };
  }
  if (c.abortedBy) {
    const code: FlowErrorCode = c.abortedBy === 'timeout' ? 'TIMEOUT' : 'CANCELLED';
    const base = isFlowError(thrown) ? thrown : { code, message: c.abortedBy === 'timeout' ? 'call timed out' : 'call aborted' };
    // An abort never proves non-acceptance, even if the adapter claims it (spec §6.2 rule 2)... unless the adapter proved it
    // before the abort (a definitive FlowError with not_accepted is kept).
    if (isFlowError(thrown) && thrown.acceptance === 'not_accepted') return { error: thrown, missingAcceptance: false, nonFlowError: false };
    return { error: { ...base, acceptance: 'unknown' }, missingAcceptance: false, nonFlowError: !isFlowError(thrown) };
  }
  if (isFlowError(thrown)) {
    const missing = thrown.acceptance === undefined;
    return { error: { ...thrown, acceptance: thrown.acceptance === 'not_accepted' ? 'not_accepted' : 'unknown' }, missingAcceptance: missing, nonFlowError: false };
  }
  return { error: { code: 'UNKNOWN', message: thrown instanceof Error ? thrown.message : String(thrown), acceptance: 'unknown' }, missingAcceptance: false, nonFlowError: true };
}

/** Poll/cancel errors: acceptance is irrelevant; non-FlowErrors become TRANSIENT (safe to repeat). */
export function normalizePollError(thrown: unknown, abortedBy?: 'timeout' | 'worker' | 'stop'): FlowError {
  if (isFlowError(thrown)) return thrown;
  if (abortedBy === 'timeout') return { code: 'TIMEOUT', message: 'poll timed out' };
  return { code: 'TRANSIENT', message: thrown instanceof Error ? thrown.message : String(thrown) };
}
