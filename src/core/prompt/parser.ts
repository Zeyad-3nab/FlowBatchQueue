/**
 * Prompt parser (queue-engine-spec §2). Pure and total: never throws, always returns prompts or diagnostics.
 */
import type { Diagnostic, ParsedPrompt, PromptSegment, RefRole } from '../types';
import { normalizeName } from './normalize';

export const MAX_PROMPTS = 1000;
export const MAX_BYTES = 1024 * 1024;

export interface ParseResult {
  prompts: ParsedPrompt[];
  /** Parse-level diagnostics (global ones, plus every prompt's own diagnostics, in prompt order). */
  diagnostics: Diagnostic[];
}

const LEFT_OK = new Set(['(', '[', '{', '"', "'"]);
const RIGHT_OK = new Set(['.', ',', ';', ':', '!', '?', ')', ']', '}', '"', "'"]);
const NO_SPACE_BEFORE = new Set(['.', ',', ';', ':', '!', '?', ')', ']', '}']);
const NAME_CHAR = /[\p{L}\p{N}_-]/u;
const WS = /\s/u;

function isWs(ch: string | undefined): boolean { return ch !== undefined && WS.test(ch); }

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if ((c >= 0x00 && c <= 0x08) || (c >= 0x0e && c <= 0x1f)) return true;
  }
  return false;
}

function utf8Length(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) { n += 4; i += 1; }
    else n += 3;
  }
  return n;
}

/**
 * Reads a NAME starting at `i`. Returns the display text and the index after it, or null.
 * `empty` is true for a name that is empty after trimming/normalisation (`[]`, `[ ]`): the caller reports
 * E_EMPTY_NAME and treats the characters as literal text (AD-8).
 */
function readName(s: string, i: number): { display: string; end: number; empty: boolean } | null {
  if (s[i] === '[') {
    const close = s.indexOf(']', i + 1);
    if (close === -1) return null;
    const inner = s.slice(i + 1, close);
    if (inner.includes('\n')) return null;
    return { display: inner, end: close + 1, empty: normalizeName(inner) === '' };
  }
  let j = i;
  while (j < s.length && NAME_CHAR.test(s[j] as string)) j++;
  if (j === i) return null;
  const display = s.slice(i, j);
  return { display, end: j, empty: normalizeName(display) === '' };
}

function rightBoundary(s: string, end: number): boolean {
  if (end >= s.length) return true;
  const ch = s[end] as string;
  return isWs(ch) || RIGHT_OK.has(ch);
}

interface BlockResult { prompt: ParsedPrompt }

function parseBlock(raw: string, index: number): BlockResult {
  const diagnostics: Diagnostic[] = [];
  const segments: PromptSegment[] = [];
  let buf = '';
  let plainLen = 0;           // length of text already committed to segments
  let pendingSpace = false;
  let producesName: string | undefined;
  let producesDisplay: string | undefined;
  let prev: string | undefined; // previous SOURCE character (after escape resolution: the literal char)
  const seen = new Set<string>();

  const flush = (): void => {
    const t = buf.replace(/[ \t]+$/u, '');
    if (t.length > 0) { segments.push({ t: 'text', text: t }); plainLen += t.length; }
    buf = '';
  };
  const pushChar = (ch: string): void => {
    if (pendingSpace) {
      pendingSpace = false;
      if (plainLen + buf.length > 0 && !NO_SPACE_BEFORE.has(ch) && !isWs(ch)) buf += ' ';
    }
    buf += ch;
  };
  const skipSpacesAfterToken = (s: string, i: number): number => {
    let k = i;
    while (k < s.length && (s[k] === ' ' || s[k] === '\t')) k++;
    return k;
  };

  const s = raw;
  let i = 0;
  while (i < s.length) {
    const ch = s[i] as string;
    // Escapes: \# \@ \\ ; any other backslash is literal.
    if (ch === '\\' && i + 1 < s.length && (s[i + 1] === '#' || s[i + 1] === '@' || s[i + 1] === '\\')) {
      const lit = s[i + 1] as string;
      pushChar(lit);
      prev = lit;
      i += 2;
      continue;
    }
    if (ch === '#' || ch === '@') {
      const leftOk = prev === undefined || isWs(prev) || LEFT_OK.has(prev);
      if (leftOk) {
        let role: RefRole = 'reference';
        let nameStart = i + 1;
        let tokenPrefix = '';
        if (ch === '@') {
          const rest = s.slice(i + 1);
          if (rest.startsWith('start:')) { role = 'start'; nameStart = i + 7; tokenPrefix = 'start:'; }
          else if (rest.startsWith('end:')) { role = 'end'; nameStart = i + 5; tokenPrefix = 'end:'; }
        }
        let emptyName = false;
        let nm = readName(s, nameStart);
        if (nm && !rightBoundary(s, nm.end)) nm = null;
        if (nm?.empty) {                       // `#[ ]`, `@[ ]`, `@start:[ ]`: an error; the characters stay literal (AD-8)
          emptyName = true;
          diagnostics.push({ severity: 'error', code: 'E_EMPTY_NAME', promptIndex: index, message: `Prompt ${index + 1} has an empty name: ${s.slice(i, nm.end)}.` });
          nm = null;
        }
        if (!nm && tokenPrefix && !emptyName) { // `@start:` without a valid name ⇒ plain `@start` ref
          role = 'reference'; tokenPrefix = '';
          nm = readName(s, i + 1);
          if (nm && !rightBoundary(s, nm.end)) nm = null;
          if (nm?.empty) nm = null;
        }
        if (nm) {
          const tokenRaw = s.slice(i, nm.end);
          if (ch === '#') {
            if (producesName === undefined) {
              producesName = normalizeName(nm.display);
              producesDisplay = nm.display.trim();
            } else {
              diagnostics.push({ severity: 'error', code: 'E_MULTI_NAME', promptIndex: index, message: `Prompt ${index + 1} declares more than one #name (second: ${tokenRaw}).` });
            }
            buf = buf.replace(/[ \t]+$/u, '');
            pendingSpace = plainLen + buf.length > 0;
          } else {
            const name = normalizeName(nm.display);
            const dedupKey = `${role}\u0000${name}`;
            flush();
            if (!seen.has(dedupKey)) {
              seen.add(dedupKey);
              segments.push({ t: 'ref', role, name, raw: tokenRaw });
            }
            pendingSpace = plainLen > 0;
          }
          i = skipSpacesAfterToken(s, nm.end);
          // keep boundary context as whitespace if we skipped any, else the last char of the token
          prev = i > nm.end ? ' ' : s[nm.end - 1];
          continue;
        }
      }
    }
    pushChar(ch);
    prev = ch;
    i += 1;
  }
  flush();

  const plainText = segments.map(g => (g.t === 'text' ? g.text : '')).join('');
  const hasRefs = segments.some(g => g.t === 'ref');
  if (plainText.trim().length === 0 && !hasRefs) {
    diagnostics.push({ severity: 'error', code: 'E_EMPTY_PROMPT', promptIndex: index, message: `Prompt ${index + 1} has no text and no references.` });
  }
  const prompt: ParsedPrompt = { index, raw, plainText, segments, diagnostics };
  if (producesName !== undefined) { prompt.producesName = producesName; prompt.producesDisplay = producesDisplay as string; }
  return { prompt };
}

export function parsePrompts(input: string): ParseResult {
  try {
    // AD-8: the 1 MiB limit applies to the input exactly as received (BOM and CR characters count); the check keeps its place in the order.
    const rawBytes = utf8Length(input);
    let text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
    text = text.replace(/\r\n?/gu, '\n');
    if (hasControlChars(text)) {
      return fail('E_CONTROL_CHARS', 'The text contains control characters.');
    }
    if (rawBytes > MAX_BYTES) {
      return fail('E_FILE_TOO_LARGE', 'The text is larger than 1 MiB.');
    }
    const blocks = text.split(/\n[ \t]*\n/u).map(b => b.trim()).filter(b => b.length > 0);
    if (blocks.length === 0) return fail('E_NO_PROMPTS', 'There are no prompts.');
    if (blocks.length > MAX_PROMPTS) {
      return fail('E_TOO_MANY_PROMPTS', `There are ${blocks.length} prompts; the maximum is ${MAX_PROMPTS}. Split the file.`);
    }
    const prompts = blocks.map((b, i) => parseBlock(b, i).prompt);
    return { prompts, diagnostics: prompts.flatMap(p => p.diagnostics) };
  } catch (e) {
    // Totality guard: should be unreachable, but the contract says never throw.
    return fail('E_NO_PROMPTS', `Internal parse failure: ${String(e)}`);
  }
}

function fail(code: Diagnostic['code'], message: string): ParseResult {
  return { prompts: [], diagnostics: [{ severity: 'error', code, message }] };
}
