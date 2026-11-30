/** Script DSL for fault injection (flow-adapter-spec §5.3). */
import type { AssetRef, FlowErrorCode, Json } from '../../core/types';

export interface Match { key?: string; promptRegex?: RegExp; kind?: 'image' | 'video' }
type Attempts = number[] | '*';

export type Rule =
  | { type: 'latency'; match: Match; ms: number | [number, number] }
  | { type: 'failOn'; match: Match; attempts: Attempts; code: FlowErrorCode; retryAfterMs?: number; acceptance: 'not_accepted' | 'unknown' }
  | { type: 'failPoll'; match: Match; code: FlowErrorCode; afterPolls: number }
  | { type: 'hang'; match: Match; phase: 'submit' | 'poll' }
  | { type: 'dropAfterAccept'; match: Match; attempts: Attempts }
  | { type: 'timeoutAfterAccept'; match: Match; attempts: Attempts }
  | { type: 'connectionLossAfterAccept'; match: Match; attempts: Attempts }
  | { type: 'cancelDuringSubmit'; match: Match; accepted: boolean; proves: boolean }
  | { type: 'failPollTransient'; match: Match; n: number }
  | { type: 'pollAfter'; match: Match; ms: number }
  | { type: 'cancelFails'; match: Match }
  | { type: 'sessionLoss'; from: number; until: number }
  | { type: 'abuseBlock'; from: number; until: number }
  | { type: 'quota'; afterCount: number };

export class Script {
  readonly rules: Rule[] = [];
  idempotentFlag = false;
  cancelFlag = true;
  mode: 'sync' | 'poll' | 'mixed' = 'poll';
  library: { name: string; createdAt: number; mime?: string }[] = [];
  outputOpts: { bytesPerOutput: number; outputsPerJob: number } = { bytesPerOutput: 16, outputsPerJob: 1 };

  private add(r: Rule): this { this.rules.push(r); return this; }
  latency(match: Match, ms: number | [number, number]): this { return this.add({ type: 'latency', match, ms }); }
  failOn(match: Match, attempt: number | '*', code: FlowErrorCode, o: { retryAfterMs?: number; acceptance?: 'not_accepted' | 'unknown' } = {}): this {
    return this.add({ type: 'failOn', match, attempts: attempt === '*' ? '*' : [attempt], code, acceptance: o.acceptance ?? 'not_accepted', ...(o.retryAfterMs !== undefined ? { retryAfterMs: o.retryAfterMs } : {}) });
  }
  failPoll(match: Match, code: FlowErrorCode, afterPolls: number): this { return this.add({ type: 'failPoll', match, code, afterPolls }); }
  hang(match: Match, phase: 'submit' | 'poll'): this { return this.add({ type: 'hang', match, phase }); }
  dropAfterAccept(match: Match, attempts: Attempts = [1]): this { return this.add({ type: 'dropAfterAccept', match, attempts }); }
  timeoutAfterAccept(match: Match, attempts: Attempts = [1]): this { return this.add({ type: 'timeoutAfterAccept', match, attempts }); }
  connectionLossAfterAccept(match: Match, attempts: Attempts = [1]): this { return this.add({ type: 'connectionLossAfterAccept', match, attempts }); }
  cancelDuringSubmit(match: Match, o: { accepted: boolean; proves?: boolean }): this { return this.add({ type: 'cancelDuringSubmit', match, accepted: o.accepted, proves: o.proves ?? false }); }
  rejectBeforeSend(match: Match, code: FlowErrorCode, attempts: Attempts = '*'): this {
    return this.add({ type: 'failOn', match, attempts, code, acceptance: 'not_accepted' });
  }
  failPollTransient(match: Match, n: number): this { return this.add({ type: 'failPollTransient', match, n }); }
  pollAfter(match: Match, ms: number): this { return this.add({ type: 'pollAfter', match, ms }); }
  cancelSupported(v: boolean): this { this.cancelFlag = v; return this; }
  cancelFails(match: Match): this { return this.add({ type: 'cancelFails', match }); }
  sessionLoss(from: number, until: number): this { return this.add({ type: 'sessionLoss', from, until }); }
  abuseBlock(from: number, until: number): this { return this.add({ type: 'abuseBlock', from, until }); }
  quota(afterCount: number): this { return this.add({ type: 'quota', afterCount }); }
  asyncMode(m: 'sync' | 'poll' | 'mixed'): this { this.mode = m; return this; }
  idempotent(v: boolean): this { this.idempotentFlag = v; return this; }
  assets(a: { name: string; createdAt: number; mime?: string }[]): this { this.library = a; return this; }
  output(o: Partial<{ bytesPerOutput: number; outputsPerJob: number }>): this { this.outputOpts = { ...this.outputOpts, ...o }; return this; }

  /** First rule of `type` that matches the call. */
  find<T extends Rule['type']>(type: T, ctx: { jobKey: string; prompt: string; kind: 'image' | 'video'; attempt?: number }): Extract<Rule, { type: T }> | undefined {
    for (const r of this.rules) {
      if (r.type !== type) continue;
      if ('match' in r && !matches(r.match, ctx)) continue;
      if ('attempts' in r && r.attempts !== '*' && !r.attempts.includes(ctx.attempt ?? 0)) continue;
      return r as Extract<Rule, { type: T }>;
    }
    return undefined;
  }
}

export function matches(m: Match, c: { jobKey: string; prompt: string; kind: 'image' | 'video' }): boolean {
  if (m.key !== undefined && m.key !== c.jobKey) return false;
  if (m.promptRegex && !m.promptRegex.test(c.prompt)) return false;
  if (m.kind && m.kind !== c.kind) return false;
  return true;
}

export type { AssetRef, Json };
