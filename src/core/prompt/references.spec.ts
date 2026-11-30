/** AD-3 / AD-8: explicit reference roles and slots, priority tag → per-prompt mapping → global, no appending, no positional inference. */
import { describe, expect, it } from 'vitest';
import { analyze, emptyReferenceSelection, type ValidateOptions } from './validate';
import { parsePrompts } from './parser';
import { buildQueueState } from '../engine/build';
import { defaultBatchConfig } from '../engine/defaults';
import { referenceListCap } from '../engine/config';
import { EngineRunner } from '../../test/engine-runner';
import { Script } from '../../adapters/mock/script';
import type { AssetId, AssetRef, BatchId, ReferenceLimits, ReferenceSelection } from '../types';

const asset = (id: string, names: string[] = [id]): AssetRef => ({ id: id as AssetId, mediaRef: `mock://asset/${id}`, displayName: names[0] ?? id, normalizedNames: names, createdAt: 1, kind: 'image' });
const LIB = ['t', 't2', 'm', 'm2', 'g', 'g2', 'e', 'x', 'y', 's1', 'c1', 'y1'].map(n => asset(n));
const sel = (o: { vs?: string; ve?: string; vr?: string[]; subject?: string[]; scene?: string[]; style?: string[]; per?: Record<number, { start?: string; end?: string; refs?: string[] }> }): ReferenceSelection => ({
  global: {
    image: { subject: (o.subject ?? []) as AssetId[], scene: (o.scene ?? []) as AssetId[], style: (o.style ?? []) as AssetId[] },
    video: { ...(o.vs ? { start: o.vs as AssetId } : {}), ...(o.ve ? { end: o.ve as AssetId } : {}), refs: (o.vr ?? []) as AssetId[] },
  },
  perPrompt: (o.per ?? {}) as unknown as ReferenceSelection['perPrompt'],
});
const V = (mode: 'text' | 'start' | 'start_end' | 'reference') => ({ kind: 'video' as const, video: { mode, durationSec: 5 } });
const run = (text: string, o: Partial<ValidateOptions> & { selection?: ReferenceSelection } = {}) => {
  const { selection, ...rest } = o;
  return analyze(text, { kind: 'image', references: selection ?? emptyReferenceSelection(), maxReferencesPerJob: 100, assets: LIB, ...rest });
};
const codes = (a: ReturnType<typeof run>) => a.diagnostics.map(d => d.code).sort();
const brief = (a: ReturnType<typeof run>, i = 0) => a.resolved[i]!.refs.map(r => `${r.role}:${r.name}:${r.origin}${r.slot ? ':' + r.slot : ''}`);

describe('AT-REF required bindings (verified against the original validation)', () => {
  it('16 start_end requires BOTH frames', () => {
    expect(codes(run('go', V('start_end')))).toEqual(['E_MISSING_FRAME', 'E_MISSING_FRAME']);
    expect(codes(run('@start:t go', V('start_end')))).toEqual(['E_MISSING_FRAME']);            // end missing
    expect(codes(run('@end:e go', V('start_end')))).toEqual(['E_MISSING_FRAME']);              // start missing
    expect(run('@start:t @end:e go', V('start_end')).hasErrors).toBe(false);
    expect(run('go', { ...V('start_end'), selection: sel({ vs: 'g', ve: 'g2' }) }).hasErrors).toBe(false);
    expect(run('@start:t go', { ...V('start_end'), selection: sel({ ve: 'g2' }) }).hasErrors).toBe(false);   // tag start + global end
  });
  it('17 reference mode needs ≥ 1 reference; text mode and image batches need nothing', () => {
    expect(codes(run('go', V('reference')))).toEqual(['E_MISSING_REFERENCE']);
    expect(run('@x go', V('reference')).hasErrors).toBe(false);
    expect(run('go', V('text')).hasErrors).toBe(false);
    expect(run('go', { kind: 'image' }).hasErrors).toBe(false);
  });
});

describe('AT-REF priority: tag → per-prompt mapping → global (first available wins, never merged)', () => {
  it('18 frames: every combination for start and for end', () => {
    const per = { 0: { start: 'm', end: 'm2' } };
    const g = { vs: 'g', ve: 'g2' };
    expect(brief(run('@start:t @end:t2 go', { ...V('start_end'), selection: sel({ ...g, per }) }))).toEqual(['start:t:tag', 'end:t2:tag']);
    expect(brief(run('go', { ...V('start_end'), selection: sel({ ...g, per }) }))).toEqual(['start:m:mapping', 'end:m2:mapping']);
    expect(brief(run('go', { ...V('start_end'), selection: sel(g) }))).toEqual(['start:g:global', 'end:g2:global']);
    expect(brief(run('@start:t go', { ...V('start_end'), selection: sel({ ...g, per: { 0: { end: 'm2' } } }) }))).toEqual(['start:t:tag', 'end:m2:mapping']);   // per role
    expect(brief(run('@end:t2 go', { ...V('start_end'), selection: sel({ ...g, per: { 0: { start: 'm' } } }) }))).toEqual(['start:m:mapping', 'end:t2:tag']);
  });
  it('19 reference list: a non-empty tag list REPLACES the per-prompt list which REPLACES the global list (video and image)', () => {
    const per = { 0: { refs: ['m', 'm2'] } };
    expect(brief(run('@t go', { ...V('reference'), selection: sel({ vr: ['g'], per }) }))).toEqual(['reference:t:tag']);
    expect(brief(run('go', { ...V('reference'), selection: sel({ vr: ['g'], per }) }))).toEqual(['reference:m:mapping', 'reference:m2:mapping']);
    expect(brief(run('go', { ...V('reference'), selection: sel({ vr: ['g', 'g2'] }) }))).toEqual(['reference:g:global', 'reference:g2:global']);
    expect(brief(run('@t go', { selection: sel({ subject: ['s1'], per }) }))).toEqual(['reference:t:tag']);                       // image batch
    expect(brief(run('go', { selection: sel({ subject: ['s1'], per }) }))).toEqual(['reference:m:mapping', 'reference:m2:mapping']);
    expect(brief(run('go', { selection: sel({ subject: ['s1'] }) }))).toEqual(['reference:s1:global:subject']);
  });
  it('20 a global start/end is NOT appended when a tag or mapping already resolves the role (one start, one end)', () => {
    const a = run('@start:t go', { ...V('start_end'), selection: sel({ vs: 'g', ve: 'g2' }) });
    expect(a.resolved[0]!.refs.filter(r => r.role === 'start')).toHaveLength(1);
    expect(a.resolved[0]!.refs.filter(r => r.role === 'end')).toHaveLength(1);
    expect(brief(a)).toEqual(['start:t:tag', 'end:g2:global']);
  });
  it('22 no positional inference: global refs never become frames; a frame comes only from global.video.start/end', () => {
    expect(codes(run('go', { ...V('start'), selection: sel({ vr: ['g', 'g2'] }) }))).toEqual(['E_MISSING_FRAME']);
    expect(codes(run('go', { ...V('start_end'), selection: sel({ vr: ['g', 'g2'] }) }))).toEqual(['E_MISSING_FRAME', 'E_MISSING_FRAME']);
    expect(brief(run('go', { ...V('start'), selection: sel({ vs: 'g' }) }))).toEqual(['start:g:global']);
  });
  it('21 image global slots flatten subject → scene → style, keep their slot, are role "reference"; slot and total limits validated', () => {
    const a = run('go', { selection: sel({ subject: ['s1'], scene: ['c1'], style: ['y1'] }) });
    expect(brief(a)).toEqual(['reference:s1:global:subject', 'reference:c1:global:scene', 'reference:y1:global:style']);
    const many = Array.from({ length: 101 }, (_, i) => asset(`bulk${i}`));
    const ids = (from: number, n: number) => many.slice(from, from + n).map(x => x.id);
    const perSlot = analyze('go', { kind: 'image', references: { global: { image: { subject: ids(0, 101), scene: [], style: [] }, video: { refs: [] } }, perPrompt: {} }, maxReferencesPerJob: 1000, assets: many });
    expect(perSlot.diagnostics.some(d => d.code === 'E_TOO_MANY_REFS' && /subject/.test(d.message))).toBe(true);
    const total = analyze('go', { kind: 'image', references: { global: { image: { subject: ids(0, 60), scene: ids(60, 41), style: [] }, video: { refs: [] } }, perPrompt: {} }, maxReferencesPerJob: 1000, assets: many });
    expect(total.diagnostics.some(d => d.code === 'E_TOO_MANY_REFS' && /in total/.test(d.message))).toBe(true);
  });
});

describe('AT-REF duplicates, applicability, dependencies, limits, mapping', () => {
  it('23 duplicates collapse within a role (first wins); the same asset in different roles is kept', () => {
    const al = [asset('same', ['x', 'y'])];
    expect(brief(run('@x @y go', { ...V('reference'), assets: al }))).toEqual(['reference:x:tag']);        // two names, one asset
    expect(brief(run('go', { ...V('reference'), selection: sel({ vr: ['same', 'same'] }), assets: al }))).toEqual(['reference:x:global']);
    expect(brief(run('go', { ...V('reference'), selection: sel({ per: { 0: { refs: ['m', 'm'] } } }) }))).toEqual(['reference:m:mapping']);
    expect(brief(run('@start:x @end:y go', { ...V('start_end'), assets: al }))).toEqual(['start:x:tag', 'end:y:tag']);   // same asset as start and end
  });
  it('24 tags the mode does not use → W_TAG_IGNORED_IN_MODE and no binding; unused mapping/global roles are ignored [U-3]', () => {
    const t = run('@x go', V('text'));
    expect(codes(t)).toEqual(['W_TAG_IGNORED_IN_MODE']);
    expect(t.resolved[0]!.refs).toEqual([]);
    expect(codes(run('@start:t @end:e go', V('start')))).toEqual(['W_TAG_IGNORED_IN_MODE']);                  // @end ignored in start mode
    expect(codes(run('@start:t @x go', V('reference')))).toEqual(['W_TAG_IGNORED_IN_MODE']);
    const ignored = run('@start:t go', { ...V('start'), selection: sel({ ve: 'g2', vr: ['g'], per: { 0: { end: 'm2', refs: ['m'] } } }) });
    expect(brief(ignored)).toEqual(['start:t:tag']);
    expect(codes(run('@start:t @start:t2 go', V('start')))).toEqual(['W_TAG_IGNORED_IN_MODE']);                // a prompt has one start frame: the first wins
  });
  it('25 only tag bindings create dependencies; mapping/global never do', () => {
    const a = run('p #p1\n\n@start:p1 go', { ...V('start'), selection: sel({ vs: 'g' }) });
    expect(a.promptDeps).toEqual([[], [0]]);
    expect(a.resolved[1]!.refs[0]).toMatchObject({ role: 'start', origin: 'tag', source: { type: 'producer', promptIndex: 0 } });
    const b = run('p #p1\n\ngo', { ...V('start'), selection: sel({ vs: 'g' }) });
    expect(b.promptDeps).toEqual([[], []]);
    const cfg = defaultBatchConfig({ kind: 'video', video: { mode: 'start', durationSec: 5 }, references: sel({ vs: 'g' }) });
    const st = buildQueueState({ batchId: 'b' as BatchId, config: cfg, folder: 'f', prompts: a.prompts, resolved: a.resolved, assets: LIB }, { now: 1, rng: () => 0.5, newId: (() => { let n = 0; return (k: string) => `${k}_${++n}`; })(), adapter: { submitIsIdempotent: false, supportsAbort: true } });
    const second = Object.values(st.jobs).find(j => j.promptIndex === 1)!;
    expect(second.deps).toHaveLength(1);
    expect(second.request.references[0]).toMatchObject({ origin: 'tag', source: { type: 'job' } });
  });
  it('26 bindings carry origin and slot and are frozen into the job request', () => {
    const cfg = defaultBatchConfig({ references: sel({ subject: ['s1'], style: ['y1'] }) });
    const a = run('go', { selection: cfg.references });
    const st = buildQueueState({ batchId: 'b' as BatchId, config: cfg, folder: 'f', prompts: a.prompts, resolved: a.resolved, assets: LIB }, { now: 1, rng: () => 0.5, newId: k => `${k}_1`, adapter: { submitIsIdempotent: false, supportsAbort: true } });
    const job = Object.values(st.jobs)[0]!;
    expect(job.request.references.map(r => [r.role, r.origin, r.slot])).toEqual([['reference', 'global', 'subject'], ['reference', 'global', 'style']]);
  });
  it('27 the video list cap comes from the adapter limits (original: 8); the effective cap is min(config, limit); never silent truncation', () => {
    const limits: ReferenceLimits = { image: { perSlot: 100, total: 100 }, video: { refs: 8 } };
    expect(referenceListCap({ kind: 'video', maxReferencesPerJob: 100 }, limits)).toBe(8);
    expect(referenceListCap({ kind: 'image', maxReferencesPerJob: 100 }, limits)).toBe(100);
    expect(referenceListCap({ kind: 'video', maxReferencesPerJob: 5 }, limits)).toBe(5);
    const nine = Array.from({ length: 9 }, (_, i) => asset(`v${i}`));
    const over = analyze('go', { ...V('reference'), references: sel({ vr: nine.map(a => a.id) }), maxReferencesPerJob: 8, assets: nine });
    expect(codes(over)).toEqual(['E_TOO_MANY_REFS']);
    expect(analyze('go', { ...V('reference'), references: sel({ vr: nine.slice(0, 8).map(a => a.id) }), maxReferencesPerJob: 8, assets: nine }).hasErrors).toBe(false);
  });
  it('28 per-prompt mapping: accepted; an unknown asset → E_UNRESOLVED_REF on that prompt [U-2]', () => {
    const ok = run('a\n\nb', { selection: sel({ per: { 1: { refs: ['m'] } } }) });
    expect(ok.hasErrors).toBe(false);
    expect(ok.resolved[0]!.refs).toEqual([]);
    expect(brief(ok, 1)).toEqual(['reference:m:mapping']);
    const bad = run('a\n\nb', { selection: sel({ per: { 1: { refs: ['ghost'] } } }) });
    expect(bad.diagnostics).toMatchObject([{ code: 'E_UNRESOLVED_REF', promptIndex: 1 }]);
  });
  it('end to end: the adapter receives exactly one start and one end, in the order start, end (AT-REF-20 through the runner)', async () => {
    const lib = [asset('mock-t'), asset('mock-g'), asset('mock-e')];
    const cfg = { kind: 'video' as const, video: { mode: 'start_end' as const, durationSec: 5 }, references: sel({ vs: 'mock-g', ve: 'mock-e' }) };
    const r = EngineRunner.create({ prompts: '@start:mock-t go', config: cfg, assets: lib, script: new Script(), scheduling: { maxConcurrent: 1, minStaggerMs: 0 } });
    r.start();
    await r.runToRest();
    const req = [...r.remote.jobs.values()][0]!.request;
    expect(req.references).toEqual([{ role: 'start', mediaRef: 'mock://asset/mock-t' }, { role: 'end', mediaRef: 'mock://asset/mock-e' }]);
  });
});

describe('AT-PARSE empty names and raw size (AD-8)', () => {
  it('24 #[ ], @[ ], @start:[ ], @end:[ ] and [] → E_EMPTY_NAME, the token stays literal, no name, no ref', () => {
    for (const t of ['a #[ ]', 'a @[ ]', 'a @start:[ ]', 'a @end:[ ]', 'a #[]', 'a @[\t]']) {
      const r = parsePrompts(t);
      expect(r.diagnostics.map(d => d.code), t).toEqual(['E_EMPTY_NAME']);
      expect(r.prompts[0]!.producesName, t).toBeUndefined();
      expect(r.prompts[0]!.segments.some(s => s.t === 'ref'), t).toBe(false);
      expect(r.prompts[0]!.plainText.startsWith('a '), t).toBe(true);
    }
    expect(parsePrompts('a #[hero]').diagnostics).toEqual([]);
    expect(parsePrompts('a #[ ]x').diagnostics).toEqual([]);                   // not a token (right boundary) → plain text, no error
  });
  it('25 the size limit applies to the input as received: CRLF input over 1 MiB raw is rejected; the BOM counts; exactly 1 MiB is fine', () => {
    const crlf = ('a'.repeat(98) + '\r\n').repeat(10_486);                     // 99 × 10 486 = 1 038 114 normalised, 100 × 10 486 = 1 048 600 raw
    expect(crlf.length).toBeGreaterThan(1024 * 1024);
    expect(crlf.replace(/\r\n/g, '\n').length).toBeLessThan(1024 * 1024);
    expect(parsePrompts(crlf).diagnostics.map(d => d.code)).toEqual(['E_FILE_TOO_LARGE']);
    expect(parsePrompts('﻿' + 'a'.repeat(1024 * 1024 - 2)).diagnostics.map(d => d.code)).toEqual(['E_FILE_TOO_LARGE']);   // BOM = 3 bytes
    expect(parsePrompts('a'.repeat(1024 * 1024)).prompts).toHaveLength(1);
    expect(parsePrompts('a'.repeat(1024 * 1024 + 1)).diagnostics.map(d => d.code)).toEqual(['E_FILE_TOO_LARGE']);
  });
});
