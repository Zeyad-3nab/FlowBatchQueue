import { describe, expect, it } from 'vitest';
import { flowNamedAssets } from './named-assets';
import { FLOW_MAX_REFS, decodeNameRef, nameFromFile, refTag } from './shared';
import { analyze, emptyReferenceSelection } from '../../core/prompt/validate';

/** The shape of the batch that raised "@Herodotus matches no prompt name and no library asset" (2026-12-02). */
const USER_BATCH = [
  '#0-00\nEgypt under Persian rule, around 450 BC, wide high-angle establishing shot of the Nile at Memphis; @Herodotus standing at the bow, one glove gripping the mast rope, 16:9',
  '#0-04\nAncient Greece, Halicarnassus, around 440 BC, focus on @Herodotus sitting hunched at the table writing on a long papyrus roll, 16:9',
  '#0-09\nEgypt under Persian rule, a brown cow beside her newborn calf in fresh straw, 16:9',
  '#0-30\nEgypt under Persian rule, a huge glowing spiral path; the words THREE THOUSAND YEARS in large hand-lettered capitals, 16:9',
].join('\n\n');

const flowAnalyze = (text: string) => analyze(text, {
  kind: 'image', references: emptyReferenceSelection(), maxReferencesPerJob: FLOW_MAX_REFS, assets: flowNamedAssets(text).assets,
});

describe('Google Flow @names (the Flow project is the library)', () => {
  it('the reported batch validates: @Herodotus is the image of that name in the Flow project', () => {
    const named = flowNamedAssets(USER_BATCH);
    expect(named.names).toEqual(['Herodotus']);
    expect(decodeNameRef(named.assets[0]!.mediaRef)).toBe('Herodotus');
    const an = flowAnalyze(USER_BATCH);
    expect(an.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    expect(an.resolved[0]!.refs).toMatchObject([{ role: 'reference', name: 'herodotus', source: { type: 'asset' } }]);
    expect(an.resolved[1]!.refs[0]!.source).toEqual(an.resolved[0]!.refs[0]!.source);          // one image, used twice
    expect(an.resolved[2]!.refs).toEqual([]);
  });

  it('a name that is a prompt of the batch stays a dependency on that prompt, not a Flow asset', () => {
    const text = '#hero\na stickman hero, full body\n\n@hero walking on the beach\n\n@[Old Man] and @hero at a table';
    const named = flowNamedAssets(text);
    expect(named.names).toEqual(['Old Man']);
    const an = flowAnalyze(text);
    expect(an.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    expect(an.promptDeps).toEqual([[], [0], [0]]);
    expect(an.resolved[2]!.refs.map(r => r.source.type)).toEqual(['asset', 'producer']);
  });

  it('the same name in other spellings is one image; more images than Flow takes is an error', () => {
    expect(flowNamedAssets('@Herodotus a\n\n@herodotus b\n\n@[HERODOTUS] c').names).toEqual(['Herodotus']);
    const many = Array.from({ length: FLOW_MAX_REFS + 1 }, (_, i) => `@n${i}`).join(' ') + ' together';
    expect(flowAnalyze(many).diagnostics.map(d => d.code)).toContain('E_TOO_MANY_REFS');
  });
});

describe('upload without a typed name: the file name is the reference name', () => {
  it('drops the extension and characters a name cannot hold', () => {
    expect(nameFromFile('Kanena.jpg')).toBe('Kanena');
    expect(nameFromFile('RamessesIII.webp')).toBe('RamessesIII');
    expect(nameFromFile('Ramesses III.png')).toBe('Ramesses III');
    expect(nameFromFile('old:man #2.jpeg')).toBe('old man 2');
    expect(nameFromFile('He-Son_Of-Hui.HEIC')).toBe('He-Son_Of-Hui');
    expect(nameFromFile('###.png')).toBe('');
  });

  it('the tag shown to the user finds that name in a prompt (brackets when it has spaces)', () => {
    for (const file of ['Kanena.jpg', 'Ramesses III.png', 'He-Son_Of-Hui.png', 'Амен.png']) {
      const name = nameFromFile(file);
      const tag = refTag(name);
      expect(tag).toBe(/ /.test(name) ? `@[${name}]` : `@${name}`);
      expect(flowNamedAssets(`${tag} standing in a tomb, 16:9`).names).toEqual([name]);
    }
  });
});
