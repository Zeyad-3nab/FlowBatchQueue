/** Naming and path safety (queue-engine-spec §11). Pure. */
import type { DownloadConfig } from '../types';

const RESERVED = new Set(['CON', 'PRN', 'AUX', 'NUL', ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`), ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`)]);
// path separators / Windows-forbidden characters, ASCII + C1 control characters, bidi/zero-width format characters
const FORBIDDEN = /[\\/:*?"<>|\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/gu;

function truncateCodePoints(s: string, n: number): string { return Array.from(s).slice(0, n).join(''); }
function stripEdges(s: string): string { return s.replace(/^[.\s_]+|[.\s_]+$/gu, ''); }

/** Makes one path segment safe on Windows, macOS and Linux. Never returns an empty string, `.` or `..`. */
export function sanitizeSegment(input: string): string {
  let s = input.normalize('NFC').replace(FORBIDDEN, '').replace(/\s+/gu, '_');
  s = stripEdges(s);
  s = stripEdges(truncateCodePoints(s, 60));
  if (s === '') return 'file';
  const base = (s.split('.')[0] ?? '').toUpperCase();
  if (RESERVED.has(base)) s = `_${s}`;
  return s;
}

/** Sanitises every segment of a relative path; drops empty, `.` and `..` segments, drive letters and leading slashes. */
export function sanitizePath(path: string): string {
  const parts = path.split(/[\\/]+/u).filter(p => p !== '' && p !== '.' && p !== '..' && !/^[A-Za-z]:$/u.test(p));
  return parts.map(sanitizeSegment).join('/');
}

export function slugify(text: string): string {
  const s = text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/gu, '');
  return truncateCodePoints(s, 40).replace(/-+$/u, '');
}

const MIME_EXT: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
};
export function extensionForMime(mime: string, kind: 'image' | 'video'): string {
  return MIME_EXT[mime.toLowerCase().split(';')[0]?.trim() ?? ''] ?? (kind === 'video' ? 'mp4' : 'png');
}

export interface NameInput {
  template: DownloadConfig['namingTemplate'];
  promptIndex: number;
  variant: number;
  variantsPerPrompt: number;
  plainText: string;
  producesName?: string;
  outputIndex: number;
  outputCount: number;
  mime: string;
  kind: 'image' | 'video';
}

/** `stem.ext` for one output (no folder). */
export function outputFileName(i: NameInput): string {
  const seq = String(i.promptIndex + 1).padStart(3, '0');
  const v = `_v${i.variant}`;
  let stem: string;
  switch (i.template) {
    case 'seq': stem = `${seq}${v}`; break;
    case 'seq-slug': { const slug = slugify(i.plainText); stem = slug ? `${seq}-${slug}${v}` : `${seq}${v}`; break; }
    // AD-6: regenerated variants (variant > 1) never share the first variant's name even when variantsPerPrompt is 1
    case 'name-first': stem = i.producesName ? `${sanitizeSegment(i.producesName)}${i.variant > 1 || i.variantsPerPrompt > 1 ? v : ''}` : `${seq}${v}`; break;
  }
  if (i.outputCount > 1) stem += `_o${i.outputIndex + 1}`;
  return `${sanitizeSegment(stem)}.${extensionForMime(i.mime, i.kind)}`;
}

export function joinFolder(root: string, batchFolder: string, file: string): string {
  return [sanitizePath(root), sanitizePath(batchFolder), file].filter(p => p !== '').join('/');
}

/** Comparison key for filename uniqueness: NFC-normalised, case-insensitive full relative path (Windows/macOS). */
export function filenameKey(path: string): string { return path.normalize('NFC').toLowerCase(); }

/**
 * AD-6 (queue-engine-spec §11): the final unique name for a requested name. `taken` holds the `filenameKey`s of EVERY download task of
 * the batch in any status. The suffix ` (n)` goes before the extension, smallest free n ≥ 2. Pure and deterministic; the caller
 * (the Download Manager, P4) adds the returned name's key to `taken`.
 */
export function assignUniqueFilename(requested: string, taken: ReadonlySet<string>): string {
  if (!taken.has(filenameKey(requested))) return requested;
  const dot = requested.lastIndexOf('.');
  const slash = requested.lastIndexOf('/');
  const hasExt = dot > slash + 1;
  const stem = hasExt ? requested.slice(0, dot) : requested;
  const ext = hasExt ? requested.slice(dot) : '';
  for (let n = 2; ; n++) {
    const cand = `${stem} (${n})${ext}`;
    if (!taken.has(filenameKey(cand))) return cand;
  }
}

/** Deterministic collision handling: `a.png`, `a (2).png`, `a (3).png`; comparison is case-insensitive (Windows). */
export function uniquifyPaths(paths: readonly string[]): string[] {
  const used = new Set<string>();
  return paths.map(p => { const u = assignUniqueFilename(p, used); used.add(filenameKey(u)); return u; });
}

/** `Batch.folder` = `${folderRoot}/${Images|Videos}/batch_<stamp>` (data-model §3), every part sanitised. */
export function batchFolder(folderRoot: string, kind: 'image' | 'video', stamp: string): string {
  return [sanitizePath(folderRoot), kind === 'video' ? 'Videos' : 'Images', sanitizeSegment(`batch_${stamp}`)].filter(p => p !== '').join('/');
}
