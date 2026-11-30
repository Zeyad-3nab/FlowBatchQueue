/**
 * AT-CFG-06: the interfaces in `core/types.ts` and the code blocks of the canonical `data-model.md` must have the same
 * top-level field names (decision AD-8: critical fields must not live only in notes or only in code).
 * The check is skipped (and reported as skipped) when the docs folder is not next to the project.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const DOC = join(process.cwd(), '..', 'TryAIToday-Extracted', 'docs', 'implementation', 'data-model.md');
const TYPES = join(process.cwd(), 'src', 'core', 'types.ts');

/** interface name → set of top-level field names (brace-depth aware, comments stripped). */
export function interfaceFields(source: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const text = source.replace(/\r/g, '').split('\n').map(l => l.replace(/\/\/.*$/, '')).join('\n').replace(/\/\*[\s\S]*?\*\//g, '');
  const re = /(?:export\s+)?interface\s+(\w+)(?:<[^>]*>)?(?:\s+extends\s+[^{]+)?\s*\{/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    let depth = 1, i = re.lastIndex, stmt = '';
    const fields = new Set<string>();
    const flush = (): void => { const f = /^\s*(?:readonly\s+)?(\w+)\??\s*:/.exec(stmt); if (f) fields.add(f[1] as string); stmt = ''; };
    for (; i < text.length && depth > 0; i++) {
      const ch = text[i] as string;
      if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) break; }
      if (depth === 1 && (ch === ';' || ch === '\n')) { if (ch === ';' || /^\s*(?:readonly\s+)?\w+\??\s*:[^;{]*$/.test(stmt) === false) flush(); else flush(); }
      else stmt += ch;
    }
    flush();
    out.set(m[1] as string, fields);
  }
  return out;
}

describe('AT-CFG-06 types.ts ↔ data-model.md field parity', () => {
  it.skipIf(!existsSync(DOC))('every interface present in both has identical top-level fields', () => {
    const code = interfaceFields(readFileSync(TYPES, 'utf8'));
    const doc = interfaceFields(readFileSync(DOC, 'utf8'));
    const shared = [...code.keys()].filter(k => doc.has(k));
    expect(shared.length).toBeGreaterThan(15);                          // the check really compares something
    const diffs: string[] = [];
    for (const name of shared) {
      const a = code.get(name) as Set<string>, b = doc.get(name) as Set<string>;
      const onlyCode = [...a].filter(f => !b.has(f)), onlyDoc = [...b].filter(f => !a.has(f));
      if (onlyCode.length || onlyDoc.length) diffs.push(`${name}: only in types.ts [${onlyCode.join(', ')}]  only in data-model.md [${onlyDoc.join(', ')}]`);
    }
    expect(diffs).toEqual([]);
  });

  it.skipIf(!existsSync(DOC))('the interfaces introduced by the audit decisions exist in both', () => {
    const code = interfaceFields(readFileSync(TYPES, 'utf8'));
    const doc = interfaceFields(readFileSync(DOC, 'utf8'));
    for (const n of ['GlobalReferences', 'PromptReferenceMapping', 'ReferenceSelection', 'AdapterTraits', 'EngineContext', 'ReferenceBinding', 'Job', 'DownloadTask']) {
      expect(code.has(n), `types.ts lacks ${n}`).toBe(true);
      expect(doc.has(n), `data-model.md lacks ${n}`).toBe(true);
    }
  });

  it('the extractor itself handles nested literals, comments and several fields per line', () => {
    const m = interfaceFields('interface A { a: number; b?: { x: string; y: string }; c: 1 | 2; // d: x;\n e: string; f: number; g: string }');
    expect([...(m.get('A') as Set<string>)].sort()).toEqual(['a', 'b', 'c', 'e', 'f', 'g']);
  });
});
