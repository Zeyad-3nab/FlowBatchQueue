/**
 * Performance suite (AT-PERF-01…03, decision AD-9). Machine-speed sensitive by nature, therefore NOT part of `npm test`.
 * Run with `npm run perf`. Failures are reported as they are: there is no retry and no tolerance widening in code.
 */
import { describe, expect, it } from 'vitest';
import { crc32 as nodeCrc32 } from 'node:zlib';
import { parsePrompts } from './prompt/parser';
import { reduce } from './engine/reduce';
import { EngineRunner } from '../test/engine-runner';
import { buildZip, type ZipInput } from './zip/zip-writer';

describe('performance budgets (AT-PERF)', () => {
  it('AT-PERF-01: 1 000 prompts parse in < 50 ms (warm)', () => {
    const text = Array.from({ length: 1000 }, (_, i) => `prompt number ${i} with @ref${i % 7} and #name${i} text here`).join('\n\n');
    parsePrompts(text);
    const t0 = performance.now();
    const r = parsePrompts(text);
    const ms = performance.now() - t0;
    console.log(`AT-PERF-01 parse 1000 prompts: ${ms.toFixed(2)} ms`);
    expect(r.prompts).toHaveLength(1000);
    expect(ms).toBeLessThan(50);
  });

  it('AT-PERF-02: 4 000-job Tick, median < 10 ms', () => {
    const text = Array.from({ length: 1000 }, (_, i) => `p${i}`).join('\n\n');
    const r = EngineRunner.create({ prompts: text, config: { variantsPerPrompt: 4 }, scheduling: { maxConcurrent: 3, minStaggerMs: 0 } });
    r.dispatch({ type: 'StartBatch' });
    r.dispatch({ type: 'Tick' });
    const ctx = { now: r.clock.now() + 1, rng: () => 0.5, newId: (k: string) => k, adapter: { submitIsIdempotent: false, supportsAbort: true } };
    reduce(r.state, { type: 'Tick' }, ctx);
    const times: number[] = [];
    for (let i = 0; i < 15; i++) { const t0 = performance.now(); reduce(r.state, { type: 'Tick' }, ctx); times.push(performance.now() - t0); }
    times.sort((a, b) => a - b);
    const median = times[Math.floor(times.length / 2)]!;
    console.log(`AT-PERF-02 4000-job tick median: ${median.toFixed(2)} ms (min ${times[0]!.toFixed(2)}, max ${times[times.length - 1]!.toFixed(2)})`);
    expect(median).toBeLessThan(10);
  });

  it('AT-PERF-03: ZIP of 1 000 × 1 MB entries stays within a 64 MB array-buffer/heap growth', async () => {
    const one = new Blob([new Uint8Array(1024 * 1024).fill(7)]);
    const before = process.memoryUsage();
    const t0 = performance.now();
    const inputs: ZipInput[] = Array.from({ length: 1000 }, (_, i) => ({ path: `f${i}.bin`, data: one, mtime: Date.UTC(2024, 0, 1) }));
    const r = await buildZip(inputs, { maxPartBytes: 4_000_000_000 });
    const ms = performance.now() - t0;
    const after = process.memoryUsage();
    console.log(`AT-PERF-03 zip 1000x1MB: ${ms.toFixed(0)} ms, arrayBuffers +${((after.arrayBuffers - before.arrayBuffers) / 1048576).toFixed(1)} MB, heap +${((after.heapUsed - before.heapUsed) / 1048576).toFixed(1)} MB`);
    expect(r.parts[0]!.entries.every(e => e.crc32 === nodeCrc32(new Uint8Array(1024 * 1024).fill(7)))).toBe(true);
    expect(after.arrayBuffers - before.arrayBuffers).toBeLessThan(64 * 1024 * 1024);
    expect(after.heapUsed - before.heapUsed).toBeLessThan(64 * 1024 * 1024);
  }, 120_000);
});
