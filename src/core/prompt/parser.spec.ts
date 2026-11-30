import { describe, expect, it } from 'vitest';
import { parsePrompts } from './parser';
import { SeededRng } from '../../test/fakes';

const p = (s: string) => parsePrompts(s);
const codes = (s: string) => p(s).diagnostics.map(d => d.code);

describe('AT-PARSE blocks and normalisation', () => {
  it('01 two blocks', () => {
    const r = p('a\n\nb');
    expect(r.prompts.map(x => x.index)).toEqual([0, 1]);
    expect(r.prompts.map(x => x.raw)).toEqual(['a', 'b']);
  });
  it('02 many blank lines → no empty prompt', () => {
    expect(p('a\n\n\n\n\nb').prompts).toHaveLength(2);
    expect(p('a\n\n\nb').prompts.map(x => x.raw)).toEqual(['a', 'b']);
  });
  it('03 whitespace-only separator line', () => {
    expect(p('a\n \t \nb').prompts).toHaveLength(2);
  });
  it('04 CRLF and lone CR equal LF', () => {
    const lf = p('a\n\nb\nc');
    expect(p('a\r\n\r\nb\r\nc')).toEqual(lf);
    expect(p('a\r\rb\rc')).toEqual(lf);
  });
  it('05 BOM stripped', () => {
    const r = p('﻿hello\n\nworld');
    expect(r.prompts[0]?.raw).toBe('hello');
  });
  it('06 control char → E_CONTROL_CHARS, no prompts', () => {
    const r = p('a\x07b');
    expect(r.prompts).toHaveLength(0);
    expect(codes('a\x07b')).toEqual(['E_CONTROL_CHARS']);
    expect(p('tab\there\fok').prompts).toHaveLength(1); // \t and \f are allowed
  });
  it('07 > 1 MiB → E_FILE_TOO_LARGE; exactly 1 MiB ok', () => {
    expect(codes('a'.repeat(1024 * 1024 + 1))).toEqual(['E_FILE_TOO_LARGE']);
    expect(p('a'.repeat(1024 * 1024)).prompts).toHaveLength(1);
    // multibyte counts as bytes
    expect(codes('é'.repeat(524289))).toEqual(['E_FILE_TOO_LARGE']);
  });
  it('08 1001 blocks → E_TOO_MANY_PROMPTS, nothing truncated; 1000 ok', () => {
    const mk = (n: number) => Array.from({ length: n }, (_, i) => `p${i}`).join('\n\n');
    const bad = p(mk(1001));
    expect(bad.prompts).toHaveLength(0);
    expect(bad.diagnostics.map(d => d.code)).toEqual(['E_TOO_MANY_PROMPTS']);
    expect(p(mk(1000)).prompts).toHaveLength(1000);
  });
  it('09 empty / whitespace-only → E_NO_PROMPTS', () => {
    expect(codes('')).toEqual(['E_NO_PROMPTS']);
    expect(codes(' \n\n \t\n')).toEqual(['E_NO_PROMPTS']);
  });
  it('10 unicode preserved; \\p{L} names', () => {
    const t = 'قطة جميلة 猫 😀 #قطة';
    const r = p(t);
    expect(r.prompts[0]?.raw).toBe(t);
    expect(r.prompts[0]?.producesName).toBe('قطة');
    expect(r.prompts[0]?.plainText).toBe('قطة جميلة 猫 😀');
  });
});

describe('AT-PARSE tokens', () => {
  it('11 #name produces; no stray double space', () => {
    const r = p('a cat #hero').prompts[0]!;
    expect(r.producesName).toBe('hero');
    expect(r.plainText).toBe('a cat');
    const mid = p('a #hero cat').prompts[0]!;
    expect(mid.plainText).toBe('a cat');
  });
  it('12 bracket names, case/space-insensitive', () => {
    const r = p('x #[Hero  Shot]\n\ny @[hero shot]');
    expect(r.prompts[0]?.producesName).toBe('hero shot');
    expect(r.prompts[0]?.producesDisplay).toBe('Hero  Shot');
    expect(r.prompts[1]?.segments.find(s => s.t === 'ref')).toMatchObject({ name: 'hero shot', role: 'reference' });
  });
  it('13 second #x → E_MULTI_NAME on that prompt', () => {
    const r = p('a #x #y');
    expect(r.prompts[0]?.producesName).toBe('x');
    expect(r.diagnostics).toMatchObject([{ code: 'E_MULTI_NAME', promptIndex: 0, severity: 'error' }]);
  });
  it('14 punctuation boundaries', () => {
    const r = p('use @cat, then @dog.').prompts[0]!;
    expect(r.segments.filter(s => s.t === 'ref').map(s => s.t === 'ref' && s.name)).toEqual(['cat', 'dog']);
    expect(r.plainText).toBe('use, then.');
  });
  it('15 a@b.com and foo#bar are literal (B15)', () => {
    const r = p('mail me a@b.com and foo#bar').prompts[0]!;
    expect(r.segments).toEqual([{ t: 'text', text: 'mail me a@b.com and foo#bar' }]);
    expect(r.producesName).toBeUndefined();
  });
  it('16 escapes', () => {
    const r = p('\\@cat \\#tag \\\\ end').prompts[0]!;
    expect(r.plainText).toBe('@cat #tag \\ end');
    expect(r.segments.every(s => s.t === 'text')).toBe(true);
    expect(r.producesName).toBeUndefined();
  });
  it('17 @start:/@end: roles', () => {
    const r = p('@start:a @end:b move').prompts[0]!;
    expect(r.segments.filter(s => s.t === 'ref')).toMatchObject([{ role: 'start', name: 'a' }, { role: 'end', name: 'b' }]);
    expect(r.plainText).toBe('move');
  });
  it('18 @start without colon is an ordinary ref', () => {
    const r = p('go @start now').prompts[0]!;
    expect(r.segments.find(s => s.t === 'ref')).toMatchObject({ role: 'reference', name: 'start' });
    const r2 = p('go @start: now').prompts[0]!;
    expect(r2.segments.find(s => s.t === 'ref')).toMatchObject({ role: 'reference', name: 'start' });
  });
  it('19 duplicates keep first, order preserved', () => {
    const r = p('@cat @dog @CAT').prompts[0]!;
    expect(r.segments.filter(s => s.t === 'ref').map(s => s.t === 'ref' && s.name)).toEqual(['cat', 'dog']);
  });
  it('21 only tokens → E_EMPTY_PROMPT (only when no refs either)', () => {
    expect(codes('#x')).toEqual(['E_EMPTY_PROMPT']);
    expect(codes('@cat')).toEqual([]); // a ref counts as content
  });
  it('left boundary: ( [ { quote allowed', () => {
    const r = p('see (@cat) and "@dog"').prompts[0]!;
    expect(r.segments.filter(s => s.t === 'ref')).toHaveLength(2);
  });
  it('stray backslash is literal', () => {
    expect(p('a\\b').prompts[0]?.plainText).toBe('a\\b');
  });
});

describe('AT-PARSE properties', () => {
  const alphabet = ['a', 'b', ' ', ' ', '\n', '\n\n', '#', '@', '\\', '[', ']', 'é', '猫', ',', '.', ':', 'start:', '-', '_', '😀', '\t', '(', ')', '"'];
  const randomText = (rng: SeededRng, n: number) => {
    let s = '';
    for (let i = 0; i < n; i++) s += alphabet[Math.floor(rng.next() * alphabet.length)];
    return s;
  };

  it('20 segments reassemble to plainText (random)', () => {
    const rng = new SeededRng(20);
    for (let i = 0; i < 2000; i++) {
      const r = parsePrompts(randomText(rng, 1 + Math.floor(rng.next() * 40)));
      for (const pr of r.prompts) {
        expect(pr.segments.map(s => (s.t === 'text' ? s.text : '')).join('')).toBe(pr.plainText);
        // no empty text segments, no adjacent text segments
        pr.segments.forEach((s, k) => {
          if (s.t === 'text') { expect(s.text.length).toBeGreaterThan(0); expect(pr.segments[k + 1]?.t).not.toBe('text'); }
        });
      }
    }
  });

  it('22 total: 10 000 seeded fuzz cases never throw', () => {
    const rng = new SeededRng(22);
    for (let i = 0; i < 10_000; i++) {
      const r = parsePrompts(randomText(rng, Math.floor(rng.next() * 60)));
      expect(Array.isArray(r.prompts)).toBe(true);
      expect(Array.isArray(r.diagnostics)).toBe(true);
      if (r.prompts.length === 0) expect(r.diagnostics.length).toBeGreaterThan(0);
    }
    // raw random code units, including lone surrogates
    for (let i = 0; i < 2000; i++) {
      let s = '';
      for (let k = 0; k < 30; k++) s += String.fromCharCode(Math.floor(rng.next() * 0xffff));
      expect(() => parsePrompts(s)).not.toThrow();
    }
  });

  it('23 (correctness half) 1000 prompts parse to 1000 prompts with the expected structure; the speed budget is AT-PERF-01', () => {
    const text = Array.from({ length: 1000 }, (_, i) => `prompt number ${i} with @ref${i % 7} and #name${i} text here`).join('\n\n');
    const r = parsePrompts(text);
    expect(r.prompts).toHaveLength(1000);
    expect(r.prompts[999]?.producesName).toBe('name999');
    expect(r.prompts[999]?.segments.filter(s => s.t === 'ref')).toHaveLength(1);
  });
});
