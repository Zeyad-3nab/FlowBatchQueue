import { describe, expect, it } from 'vitest';
import { analyze, emptyReferenceSelection, type ValidateOptions } from './validate';
import type { AssetId, AssetRef, ReferenceSelection } from '../types';

const asset = (id: string, names: string[], createdAt = 1, displayName = names[0] ?? id): AssetRef =>
  ({ id: id as AssetId, mediaRef: `mock://asset/${id}`, displayName, normalizedNames: names, createdAt, kind: 'image' });

const base = (o: Partial<ValidateOptions> = {}): ValidateOptions =>
  ({ kind: 'image', references: emptyReferenceSelection(), maxReferencesPerJob: 5, assets: [], ...o });
/** Builds a ReferenceSelection from the parts a test cares about. */
const sel = (o: { video?: { start?: string; end?: string; refs?: string[] }; image?: { subject?: string[]; scene?: string[]; style?: string[] }; perPrompt?: ReferenceSelection['perPrompt'] }): ReferenceSelection => ({
  global: {
    image: { subject: (o.image?.subject ?? []) as AssetId[], scene: (o.image?.scene ?? []) as AssetId[], style: (o.image?.style ?? []) as AssetId[] },
    video: { ...(o.video?.start ? { start: o.video.start as AssetId } : {}), ...(o.video?.end ? { end: o.video.end as AssetId } : {}), refs: (o.video?.refs ?? []) as AssetId[] },
  },
  perPrompt: o.perPrompt ?? {},
});
const run = (t: string, o: Partial<ValidateOptions> = {}) => analyze(t, base(o));
const codes = (t: string, o: Partial<ValidateOptions> = {}) => run(t, o).diagnostics.map(d => d.code).sort();

describe('AT-REF resolution', () => {
  it('01 backward reference binds to producer, edge P2→P1', () => {
    const r = run('a #hero\n\nb @hero');
    expect(r.hasErrors).toBe(false);
    expect(r.resolved[1]?.refs).toEqual([{ role: 'reference', name: 'hero', origin: 'tag', source: { type: 'producer', promptIndex: 0 } }]);
    expect(r.promptDeps).toEqual([[], [0]]);
  });
  it('02 forward reference allowed with warning, edge P1→P2 (B2)', () => {
    const r = run('b @hero\n\na #hero');
    expect(r.hasErrors).toBe(false);
    expect(r.diagnostics).toMatchObject([{ code: 'W_FORWARD_REF', severity: 'warning', promptIndex: 0 }]);
    expect(r.promptDeps).toEqual([[1], []]);
  });
  it('03 asset binding', () => {
    const r = run('draw @logo', { assets: [asset('a1', ['logo'])] });
    expect(r.resolved[0]?.refs[0]?.source).toEqual({ type: 'asset', assetId: 'a1' });
  });
  it('04 extension-less match both ways', () => {
    expect(run('@logo', { assets: [asset('a1', ['logo.png'])] }).hasErrors).toBe(false);
    expect(run('@logo.png', { assets: [asset('a1', ['logo'])] }).hasErrors).toBe(false);
  });
  it('05 local producer shadows asset', () => {
    const r = run('x #logo\n\ny @logo', { assets: [asset('a1', ['logo'])] });
    expect(r.diagnostics.map(d => d.code)).toContain('W_SHADOWS_ASSET');
    expect(r.resolved[1]?.refs[0]?.source).toEqual({ type: 'producer', promptIndex: 0 });
  });
  it('06 unresolved → error', () => {
    const r = run('@ghost');
    expect(r.hasErrors).toBe(true);
    expect(r.diagnostics).toMatchObject([{ code: 'E_UNRESOLVED_REF', promptIndex: 0 }]);
  });
  it('07 duplicate name reported on both prompts (B3)', () => {
    const r = run('a #hero\n\nb #hero');
    const d = r.diagnostics.filter(x => x.code === 'E_DUP_NAME');
    expect(d.map(x => x.promptIndex)).toEqual([0, 1]);
    expect(d[0]?.related).toEqual([1]);
    expect(r.hasErrors).toBe(true);
  });
  it('08 self reference', () => {
    expect(run('#a @a text').diagnostics).toMatchObject([{ code: 'E_SELF_REF' }, { code: 'W_UNUSED_NAME' }]);
  });
  it('09 ambiguous assets → newest wins + warning', () => {
    const r = run('@logo', { assets: [asset('old', ['logo'], 5), asset('new', ['logo'], 9)] });
    expect(r.resolved[0]?.refs[0]?.source).toEqual({ type: 'asset', assetId: 'new' });
    expect(r.diagnostics.map(d => d.code)).toEqual(['W_AMBIGUOUS_ASSET']);
  });
  it('10 NFC/NFD and full-width equivalence', () => {
    expect(run('x #Café\n\n@café').hasErrors).toBe(false);
    expect(run('x #ＨＥＲＯ\n\n@hero').hasErrors).toBe(false);
    expect(run('@ｈｅｒｏ', { assets: [asset('a', ['hero'])] }).hasErrors).toBe(false);
  });
  it('13 unused name warns, still startable', () => {
    const r = run('a #lonely');
    expect(r.diagnostics.map(d => d.code)).toEqual(['W_UNUSED_NAME']);
    expect(r.hasErrors).toBe(false);
  });
  it('14 too many refs', () => {
    const r = run('@a @b @c x', { maxReferencesPerJob: 2, assets: ['a', 'b', 'c'].map(n => asset(n, [n])) });
    expect(r.diagnostics.map(d => d.code)).toEqual(['E_TOO_MANY_REFS']);
    expect(run('@a @b x', { maxReferencesPerJob: 2, assets: ['a', 'b'].map(n => asset(n, [n])) }).hasErrors).toBe(false);
  });
  it('14b the resolved global list is subject to the same cap (never silent truncation)', () => {
    const r = run('x', { kind: 'video', video: { mode: 'reference', durationSec: 5 }, maxReferencesPerJob: 2, assets: ['g1', 'g2', 'g3'].map(n => asset(n, [n])), references: sel({ video: { refs: ['g1', 'g2', 'g3'] } }) });
    expect(r.diagnostics.map(d => d.code)).toEqual(['E_TOO_MANY_REFS']);
  });
  it('15 video start mode without start frame', () => {
    const r = run('a cat', { kind: 'video', video: { mode: 'start', durationSec: 5 } });
    expect(r.diagnostics).toMatchObject([{ code: 'E_MISSING_FRAME', promptIndex: 0 }]);
    const ok = run('@start:logo a cat', { kind: 'video', video: { mode: 'start', durationSec: 5 }, assets: [asset('a', ['logo'])] });
    expect(ok.hasErrors).toBe(false);
    const viaGlobal = run('a cat', { kind: 'video', video: { mode: 'start', durationSec: 5 }, assets: [asset('g', ['g'])], references: sel({ video: { start: 'g' } }) });
    expect(viaGlobal.hasErrors).toBe(false);
    expect(viaGlobal.resolved[0]?.refs[0]?.role).toBe('start');
  });
  it('PARSE-17 frame tags in image mode are errors', () => {
    const r = run('@start:a @end:b move', { assets: [asset('a', ['a']), asset('b', ['b'])] });
    expect(r.diagnostics.map(d => d.code)).toEqual(['E_FRAME_TAG_IN_IMAGE_MODE', 'E_FRAME_TAG_IN_IMAGE_MODE']);
    const v = run('@start:a @end:b move', { kind: 'video', video: { mode: 'start_end', durationSec: 5 }, assets: [asset('a', ['a']), asset('b', ['b'])] });
    expect(v.hasErrors).toBe(false);
    expect(v.resolved[0]?.refs.map(x => x.role)).toEqual(['start', 'end']);
  });
  it('parse-level errors short-circuit (no prompts)', () => {
    expect(codes('')).toEqual(['E_NO_PROMPTS']);
  });
});

describe('AT-DEP cycles (validation part)', () => {
  it('04 two-prompt cycle → E_CYCLE related=[i,j]', () => {
    const r = run('a #x @y\n\nb #y @x');
    const c = r.diagnostics.find(d => d.code === 'E_CYCLE');
    expect(c?.related).toEqual([0, 1]);
    expect(r.hasErrors).toBe(true);
    expect(c?.message).toContain('1 → 2 → 1');
  });
  it('05 three-prompt cycle + unrelated prompt: path reported', () => {
    const r = run('a #a @c\n\nb #b @a\n\nc #c @b\n\nunrelated');
    const c = r.diagnostics.filter(d => d.code === 'E_CYCLE');
    expect(c).toHaveLength(1);
    expect(c[0]?.related).toEqual([0, 2, 1]); // 0 depends on c(2), 2 on b(1), 1 on a(0)
    expect(r.hasErrors).toBe(true);
  });
  it('self edge is not a cycle', () => {
    expect(codes('#a @a x')).not.toContain('E_CYCLE');
  });
  it('acyclic chain has no cycle', () => {
    expect(codes('#a x\n\n#b @a\n\n#c @b')).not.toContain('E_CYCLE');
  });
});
