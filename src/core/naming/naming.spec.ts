import { describe, expect, it } from 'vitest';
import { extensionForMime, joinFolder, outputFileName, sanitizePath, sanitizeSegment, slugify, uniquifyPaths } from './naming';
import { SeededRng } from '../../test/fakes';

describe('AT-DL-02 sanitiser table', () => {
  it('reserved Windows names are neutralised', () => {
    for (const n of ['CON', 'con', 'PRN', 'AUX', 'NUL', 'COM1', 'com9', 'LPT1', 'LPT9', 'CON.txt']) expect(sanitizeSegment(n)).toBe(`_${n}`);
    expect(sanitizeSegment('CONSOLE')).toBe('CONSOLE');
    expect(sanitizeSegment('COM10')).toBe('COM10');
  });
  it('separators and forbidden characters removed', () => {
    expect(sanitizeSegment('a/b')).toBe('ab');
    expect(sanitizeSegment('a\\b:c*d?e"f<g>h|i')).toBe('abcdefghi');
    expect(sanitizeSegment('a\x00b\x1fc\x7fd')).toBe('abcd');
  });
  it('dots, spaces and underscores trimmed; ".." and "." never survive', () => {
    expect(sanitizeSegment('..\\x')).toBe('x');
    expect(sanitizeSegment('..')).toBe('file');
    expect(sanitizeSegment('.')).toBe('file');
    expect(sanitizeSegment('name. ')).toBe('name');
    expect(sanitizeSegment('  __name__  ')).toBe('name');
    expect(sanitizeSegment('a   b\t c')).toBe('a_b_c');
  });
  it('300-char names truncated to 60 code points; emoji not split', () => {
    expect(Array.from(sanitizeSegment('x'.repeat(300))).length).toBe(60);
    const e = sanitizeSegment('😀'.repeat(100));
    expect(Array.from(e).length).toBe(60);
    expect(e.includes('\ufffd')).toBe(false);
  });
  it('RTL / bidi / zero-width controls removed; Arabic text kept', () => {
    expect(sanitizeSegment('ab\u202Ecd\u200Bef\u2066gh')).toBe('abcdefgh');
    expect(sanitizeSegment('قطة_جميلة')).toBe('قطة_جميلة');
  });
  it('empty or all-forbidden ⇒ "file"', () => {
    expect(sanitizeSegment('')).toBe('file');
    expect(sanitizeSegment('***')).toBe('file');
    expect(sanitizeSegment(' . . ')).toBe('file');
  });
  it('paths never contain .., drive letters or leading slashes', () => {
    expect(sanitizePath('../../etc/passwd')).toBe('etc/passwd');
    expect(sanitizePath('C:\\Windows\\x')).toBe('Windows/x');
    expect(sanitizePath('/abs/path/')).toBe('abs/path');
    expect(sanitizePath('a/./b//c')).toBe('a/b/c');
    expect(sanitizePath('CON/x')).toBe('_CON/x');
  });
  it('property: output is always safe', () => {
    const rng = new SeededRng(3);
    const chars = ['a', '/', '\\', '..', ':', '*', ' ', '.', '\u202e', '😀', 'CON', '_', 'é', '\x01', '<', '|'];
    for (let i = 0; i < 3000; i++) {
      let t = '';
      for (let k = 0, n = Math.floor(rng.next() * 12); k < n; k++) t += chars[Math.floor(rng.next() * chars.length)];
      const out = sanitizeSegment(t);
      expect(out.length).toBeGreaterThan(0);
      expect(out).not.toMatch(/[\\/:*?"<>|\u0000-\u001f]/u);
      expect(out === '.' || out === '..').toBe(false);
      // the only allowed leading underscore is the reserved-name prefix
      const probe = /^_/u.test(out) && /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/iu.test(out.slice(1).split('.')[0] ?? '') ? out.slice(1) : out;
      expect(/^[.\s_]|[.\s_]$/u.test(probe)).toBe(false);
      expect(Array.from(out).length).toBeLessThanOrEqual(61);
    }
  });
});

describe('naming templates (spec §11)', () => {
  const base = { variantsPerPrompt: 1, outputIndex: 0, outputCount: 1, mime: 'image/png', kind: 'image' as const, plainText: 'A red Cat, sitting!', promptIndex: 0, variant: 1 };
  it('seq → 001_v1', () => {
    expect(outputFileName({ ...base, template: 'seq' })).toBe('001_v1.png');
    expect(outputFileName({ ...base, template: 'seq', promptIndex: 41, variant: 3 })).toBe('042_v3.png');
    expect(outputFileName({ ...base, template: 'seq', promptIndex: 999 })).toBe('1000_v1.png');
  });
  it('seq-slug → 001-<slug ≤ 40>_v1', () => {
    expect(outputFileName({ ...base, template: 'seq-slug' })).toBe('001-a-red-cat-sitting_v1.png');
    const long = outputFileName({ ...base, template: 'seq-slug', plainText: 'word '.repeat(40) });
    expect(slugify('word '.repeat(40)).length).toBeLessThanOrEqual(40);
    expect(long.startsWith('001-word-word')).toBe(true);
    expect(outputFileName({ ...base, template: 'seq-slug', plainText: '!!!' })).toBe('001_v1.png');
    expect(slugify('قطة جميلة')).toBe('قطة-جميلة');
  });
  it('name-first uses the produced name; _vN only when variantsPerPrompt>1; falls back to seq', () => {
    expect(outputFileName({ ...base, template: 'name-first', producesName: 'hero' })).toBe('hero.png');
    expect(outputFileName({ ...base, template: 'name-first', producesName: 'hero', variantsPerPrompt: 2, variant: 2 })).toBe('hero_v2.png');
    expect(outputFileName({ ...base, template: 'name-first' })).toBe('001_v1.png');
    expect(outputFileName({ ...base, template: 'name-first', producesName: '../CON' })).toBe('_CON.png');
  });
  it('multiple outputs per job get _oN; extensions from mime', () => {
    expect(outputFileName({ ...base, template: 'seq', outputCount: 2, outputIndex: 1 })).toBe('001_v1_o2.png');
    expect(extensionForMime('video/mp4', 'video')).toBe('mp4');
    expect(extensionForMime('image/jpeg; charset=x', 'image')).toBe('jpg');
    expect(extensionForMime('application/x-unknown', 'video')).toBe('mp4');
    expect(extensionForMime('application/x-unknown', 'image')).toBe('png');
  });
  it('joinFolder sanitises both parts', () => {
    expect(joinFolder('FlowBatch/Images', 'batch_1', '001_v1.png')).toBe('FlowBatch/Images/batch_1/001_v1.png');
    expect(joinFolder('../x', 'C:\\y', 'f.png')).toBe('x/y/f.png');
  });
  it('uniquifyPaths: deterministic " (2)", " (3)", case-insensitive', () => {
    expect(uniquifyPaths(['a/x.png', 'a/x.png', 'A/X.png', 'a/y.png', 'a/x.png'])).toEqual(['a/x.png', 'a/x (2).png', 'A/X (3).png', 'a/y.png', 'a/x (4).png']);
    expect(uniquifyPaths(['noext', 'noext'])).toEqual(['noext', 'noext (2)']);
    expect(uniquifyPaths(['d.v/file', 'd.v/file'])).toEqual(['d.v/file', 'd.v/file (2)']);
  });
});
