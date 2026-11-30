/**
 * Seeded property tests: AT-DEP-11 (random DAGs + fault scripts), AT-IDEM-05 (key discipline), AT-SC-07/08 (proof-only
 * cancellation under random Stop/crash interleavings), engine properties §13 (termination, safety, no unintended duplicate
 * submit for non-idempotent adapters, determinism). Invariants run after EVERY reduce inside the runner.
 */
import { describe, expect, it } from 'vitest';
import { EngineRunner } from '../../test/engine-runner';
import { Script } from '../../adapters/mock/script';
import { SeededRng } from '../../test/fakes';
import type { BatchStatus, Job } from '../types';

/** Seed multiplier: `FBQ_SEEDS=5 npm test` runs the nightly-style broad sweep (spec §14). */
const M = Math.max(1, Number(process.env['FBQ_SEEDS'] ?? 1));

const pick = <T,>(rng: SeededRng, xs: readonly T[]): T => xs[Math.floor(rng.next() * xs.length)] as T;
const int = (rng: SeededRng, lo: number, hi: number): number => lo + Math.floor(rng.next() * (hi - lo + 1));

interface Scenario { runner: EngineRunner; idempotent: boolean; nodes: number }

function scenario(seed: number, o: { maxNodes?: number; faults?: boolean; chaos?: boolean } = {}): Scenario {
  const rng = new SeededRng(seed);
  const n = int(rng, 2, o.maxNodes ?? 60);
  // random DAG: edges only from later rank to earlier rank; the file order is a random permutation (⇒ forward references)
  const deps: number[][] = Array.from({ length: n }, () => []);
  for (let i = 1; i < n; i++) {
    const k = rng.next() < 0.6 ? int(rng, 1, 3) : 0;
    for (let c = 0; c < k; c++) { const j = int(rng, 0, i - 1); if (!deps[i]!.includes(j)) deps[i]!.push(j); }
  }
  const referenced = new Set(deps.flat());
  const order = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) { const j = int(rng, 0, i); [order[i], order[j]] = [order[j]!, order[i]!]; }
  const text = order.map(i => `node ${i}${referenced.has(i) ? ` #n${i}` : ''}${deps[i]!.map(d => ` @n${d}`).join('')}`).join('\n\n');
  const key = (i: number) => `p${order.indexOf(i)}v1`;

  const idempotent = rng.next() < 0.5;
  const script = new Script().idempotent(idempotent).latency({}, [200, 4000]);
  if (rng.next() < 0.3) script.asyncMode('mixed');
  if (rng.next() < 0.5) script.cancelSupported(false);
  if (o.faults !== false) {
    for (let i = 0; i < n; i++) {
      const roll = rng.next();
      const m = { key: key(i) };
      if (roll < 0.10) script.failOn(m, 1, 'TRANSIENT');
      else if (roll < 0.15) script.failOn(m, '*', 'TRANSIENT');
      else if (roll < 0.20) script.rejectBeforeSend(m, 'INVALID_REQUEST');
      else if (roll < 0.23) script.rejectBeforeSend(m, 'CONTENT_POLICY');
      else if (roll < 0.28) script.dropAfterAccept(m);
      else if (roll < 0.31) script.timeoutAfterAccept(m);
      else if (roll < 0.34) script.connectionLossAfterAccept(m);
      else if (roll < 0.40) script.failPollTransient(m, int(rng, 1, 4));
      else if (roll < 0.43) script.failOn(m, 1, 'RATE_LIMITED', { retryAfterMs: 2000 });
      else if (roll < 0.45) script.pollAfter(m, int(rng, 100, 100_000));
    }
  }
  const runner = EngineRunner.create({
    prompts: text, seed,
    script,
    config: { variantsPerPrompt: rng.next() < 0.2 ? 2 : 1 },
    scheduling: { maxConcurrent: int(rng, 1, 4), minStaggerMs: pick(rng, [0, 100, 700]), maxPollFailures: 6, jobTimeoutMs: 400_000, stopGraceMs: 60_000 },
    retry: { maxAttempts: int(rng, 1, 4), orphanRecoveryLimit: 3, onUnknownAcceptance: idempotent && rng.next() < 0.7 ? 'retry_same_key' : 'indeterminate' },
  });
  return { runner, idempotent, nodes: n };
}

/** Shown when the key-discipline property fails: the full history of every job that submitted a key twice. */
function explainKeys(r: EngineRunner): string {
  const by = new Map<string, string[]>();
  for (const c of r.submitCalls) by.set(c.jobId, [...(by.get(c.jobId) ?? []), c.key]);
  const hist = [...by]
    .filter(([, k]) => k.length !== new Set(k).size)
    .map(([id, k]) => [`${id} keys=${k.join(',')}`, ...r.history(id as never).map(h => `  ${h}`)].join('\n'));
  return ['violations:', ...r.keyReuseViolations(), ...hist].join('\n');
}

const REST: BatchStatus[] = ['completed'];

/** Drive a batch to `completed`, resolving whatever needs a human, with a hard bound. */
async function finish(r: EngineRunner): Promise<void> {
  for (let round = 0; round < 60; round++) {
    const st = r.state.batch.status;
    if (REST.includes(st)) return;
    if (st === 'stopped' || st === 'paused') r.dispatch({ type: 'UserResume' });
    else if (st === 'paused_system') {
      for (const j of Object.values(r.state.jobs)) if (j.status === 'indeterminate') {
        r.dispatch({ type: 'ResolveIndeterminate', jobId: j.id, action: round % 3 === 0 && j.remoteRef ? 'resume_poll' : round % 3 === 1 ? 'retry' : 'dismiss', acknowledgeDuplicateRisk: true });
      }
      if (r.state.batch.status === 'paused_system') r.dispatch({ type: r.state.batch.pauseReason === 'NEEDS_SESSION' ? 'SessionRestored' : 'UserResume' });
    } else if (st === 'stopping') { /* wait for grace / results */ }
    r.dispatch({ type: 'Tick' });
    await r.advance(120_000);
  }
}

function assertTerminalConsistency(r: EngineRunner): void {
  const b = r.state.batch;
  expect(b.status).toBe('completed');
  const jobs = Object.values(r.state.jobs);
  expect(jobs.some(j => ['pending', 'running', 'indeterminate'].includes(j.status))).toBe(false);
  // safety: nothing ever ran with an unsatisfied dependency (invariant 'safety' ran after every reduce) and blocked jobs have a real blocker
  for (const j of jobs) if (j.status === 'blocked_dependency') expect(j.blockedBy!.every(x => ['failed', 'cancelled', 'blocked_dependency'].includes(r.state.jobs[x]!.status))).toBe(true);
  expect(b.outcome).toBeDefined();
}

describe('property: random DAGs with random failure scripts (AT-DEP-11, termination, safety)', () => {
  for (const seed of Array.from({ length: 40 * M }, (_, i) => i + 1)) {
    it(`seed ${seed}: terminates in completed with consistent state; invariants held after every reduce`, async () => {
      const { runner } = scenario(seed);
      runner.start();
      await runner.runToRest(2_000_000);
      await finish(runner);
      assertTerminalConsistency(runner);
      expect([...runner.keyReuseViolations(), ...runner.lineageViolations()], explainKeys(runner)).toEqual([]);
      runner.assertHealthy();
    });
  }
});

describe('property: determinism', () => {
  it('same seed ⇒ same events, effects and final state', async () => {
    const run = async () => {
      const { runner } = scenario(7, { maxNodes: 25 });
      runner.start();
      await runner.runToRest(2_000_000);
      await finish(runner);
      return JSON.stringify({ log: runner.log.map(l => [l.at, l.event.type, l.effects]), jobs: Object.values(runner.state.jobs).map(j => [j.key, j.status, j.attempts, j.submissionSeq]) });
    };
    expect(await run()).toBe(await run());
  });
});

describe('property: no unintended duplicate submit for non-idempotent adapters; key discipline (AT-IDEM-05, §13.3/13.4)', () => {
  for (const seed of Array.from({ length: 30 * M }, (_, i) => 100 + i)) {
    it(`seed ${seed}`, async () => {
      const { runner, idempotent } = scenario(seed, { maxNodes: 30 });
      runner.start();
      await runner.runToRest(2_000_000);
      await finish(runner);
      if (!idempotent) {
        // ground truth: no idempotency key may have created two remote jobs unless the user explicitly chose ResolveIndeterminate(retry)
        const userRetries = runner.log.filter(l => l.event.type === 'ResolveIndeterminate' && (l.event as { action: string }).action === 'retry').length;
        const dupes = Object.values(runner.remote.createdWorkByKey).filter(c => c > 1).length;
        expect(dupes).toBeLessThanOrEqual(userRetries);
        // and each (key) was submitted more than once only via keyReuse paths — checked below
      } else {
        for (const c of Object.values(runner.remote.createdWorkByKey)) expect(c).toBeLessThanOrEqual(1);
      }
      expect([...runner.keyReuseViolations(), ...runner.lineageViolations()], explainKeys(runner)).toEqual([]);
      // submissionSeq monotonicity is asserted after every reduce through World.invariants(); final sanity:
      for (const j of Object.values(runner.state.jobs)) expect(j.idempotencyKey).toBe(`batch_test:${j.key}:s${j.submissionSeq}`);
    });
  }
});

describe('property: random Stop / Pause / crash / resolve interleavings (AT-SC-07/08 engine level)', () => {
  for (const seed of Array.from({ length: 40 * M }, (_, i) => 500 + i)) {
    it(`seed ${seed}: no job is ever cancelled without proof; no stuck batch; terminates`, async () => {
      const { runner, idempotent } = scenario(seed, { maxNodes: 20 });
      const rng = new SeededRng(seed * 7919);
      runner.start();
      for (let step = 0; step < 25; step++) {
        await runner.advance(int(rng, 50, 20_000));
        const roll = rng.next();
        const st = runner.state.batch.status;
        if (roll < 0.18 && (st === 'running' || st === 'paused' || st === 'paused_system')) runner.dispatch({ type: 'UserStop' });
        else if (roll < 0.30) runner.dispatch({ type: 'UserPause' });
        else if (roll < 0.45) runner.dispatch({ type: 'UserResume' });
        else if (roll < 0.60) { runner.kill(); if (rng.next() < 0.5) await runner.advance(int(rng, 1000, 150_000)); runner.dispatch({ type: 'Tick' }); }
        else if (roll < 0.70) {
          const ind = Object.values(runner.state.jobs).filter(j => j.status === 'indeterminate');
          if (ind.length) { const j = pick(rng, ind) as Job; runner.dispatch({ type: 'ResolveIndeterminate', jobId: j.id, action: pick(rng, j.remoteRef ? ['retry', 'resume_poll', 'dismiss'] as const : ['retry', 'dismiss'] as const), acknowledgeDuplicateRisk: rng.next() < 0.8 }); }
        } else if (roll < 0.78) runner.dispatch({ type: 'UserRetryFailed' });
        else if (roll < 0.85) runner.dispatch({ type: 'UserStop' });
        else runner.dispatch({ type: 'Tick' });
        for (const j of Object.values(runner.state.jobs)) if (j.status === 'cancelled') expect(j.cancelProof).toBeDefined();
      }
      await finish(runner);
      assertTerminalConsistency(runner);
      expect([...runner.keyReuseViolations(), ...runner.lineageViolations()], explainKeys(runner)).toEqual([]);
      if (idempotent) for (const c of Object.values(runner.remote.createdWorkByKey)) expect(c).toBeLessThanOrEqual(1);
      runner.assertHealthy();
    });
  }
});
