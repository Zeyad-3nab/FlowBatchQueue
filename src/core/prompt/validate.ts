/**
 * Validation and reference resolution (queue-engine-spec §3–§4). Pure.
 *
 * Per prompt and role the first available source wins and sources are never merged (AD-3):
 *   start/end : tag → per-prompt mapping → global video selection
 *   reference : non-empty tag list → per-prompt list → global list (image slots subject→scene→style, or video refs)
 * Only tag bindings may point at a local producer (dependency); mapping/global bindings are library assets.
 */
import type {
  AssetId, AssetRef, BatchConfig, Diagnostic, ImageSlot, ParsedPrompt, RefRole, ReferenceSelection,
} from '../types';
import { findCycle } from '../graph/deps';
import { lookupKeys } from './normalize';
import { parsePrompts } from './parser';

export interface ValidateOptions {
  kind: BatchConfig['kind'];
  video?: BatchConfig['video'];
  references: ReferenceSelection;
  /** Effective cap for the resolved `reference` list of one job = `referenceListCap(config, adapter limits)`. */
  maxReferencesPerJob: number;
  /** Original limits for the global image selection (per slot / in total). Defaults 100 / 100. */
  imageGlobalLimits?: { perSlot: number; total: number };
  assets: readonly AssetRef[];
}

export type ResolvedSource = { type: 'producer'; promptIndex: number } | { type: 'asset'; assetId: AssetId };

export interface ResolvedRef { role: RefRole; name: string; origin: 'tag' | 'mapping' | 'global'; slot?: ImageSlot; source: ResolvedSource }
export interface ResolvedPrompt { index: number; refs: ResolvedRef[] }

export interface ValidationResult {
  /** Validation diagnostics only (parse diagnostics are in ParseResult). */
  diagnostics: Diagnostic[];
  hasErrors: boolean;
  resolved: ResolvedPrompt[];
  /** promptDeps[i] = prompts that prompt i depends on (tag bindings to local producers, self excluded). */
  promptDeps: number[][];
}

export function emptyReferenceSelection(): ReferenceSelection {
  return { global: { image: { subject: [], scene: [], style: [] }, video: { refs: [] } }, perPrompt: {} };
}

/** Roles a batch/mode uses (queue-engine-spec §3.4, verified against the original). */
export function rolesForMode(kind: BatchConfig['kind'], video?: BatchConfig['video']): ReadonlySet<RefRole> {
  if (kind === 'image') return new Set<RefRole>(['reference']);
  switch (video?.mode ?? 'text') {
    case 'text': return new Set<RefRole>();
    case 'start': return new Set<RefRole>(['start']);
    case 'start_end': return new Set<RefRole>(['start', 'end']);
    case 'reference': return new Set<RefRole>(['reference']);
  }
}

function d(severity: Diagnostic['severity'], code: Diagnostic['code'], promptIndex: number | undefined, message: string, related?: number[]): Diagnostic {
  const x: Diagnostic = { severity, code, message };
  if (promptIndex !== undefined) x.promptIndex = promptIndex;
  if (related) x.related = related;
  return x;
}
const err = (code: Diagnostic['code'], i: number | undefined, m: string, r?: number[]): Diagnostic => d('error', code, i, m, r);
const warn = (code: Diagnostic['code'], i: number | undefined, m: string, r?: number[]): Diagnostic => d('warning', code, i, m, r);

const sourceKey = (s: ResolvedSource): string => (s.type === 'asset' ? `a:${s.assetId}` : `p:${s.promptIndex}`);

export function validatePrompts(prompts: readonly ParsedPrompt[], opts: ValidateOptions): ValidationResult {
  const diagnostics: Diagnostic[] = [];
  const resolved: ResolvedPrompt[] = prompts.map(p => ({ index: p.index, refs: [] }));
  const promptDeps: number[][] = prompts.map(() => []);
  const roles = rolesForMode(opts.kind, opts.video);
  const sel = opts.references;
  const limits = opts.imageGlobalLimits ?? { perSlot: 100, total: 100 };

  // asset indexes
  const byId = new Map<AssetId, AssetRef>(opts.assets.map(a => [a.id, a]));
  const byKey = new Map<string, AssetRef[]>();
  for (const a of opts.assets) {
    const keys = new Set<string>();
    for (const n of a.normalizedNames) for (const k of lookupKeys(n)) keys.add(k);
    for (const k of lookupKeys(a.displayName)) keys.add(k);
    for (const k of keys) { const arr = byKey.get(k) ?? []; arr.push(a); byKey.set(k, arr); }
  }
  const findAssets = (name: string): AssetRef[] => {
    const hit = new Map<AssetId, AssetRef>();
    for (const k of lookupKeys(name)) for (const a of byKey.get(k) ?? []) hit.set(a.id, a);
    return [...hit.values()].sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1));
  };

  // producers and duplicate names
  const producers = new Map<string, number[]>();
  for (const p of prompts) if (p.producesName !== undefined) {
    const arr = producers.get(p.producesName) ?? [];
    arr.push(p.index);
    producers.set(p.producesName, arr);
  }
  for (const [name, idxs] of producers) if (idxs.length > 1) {
    for (const i of idxs) diagnostics.push(err('E_DUP_NAME', i, `Name "${name}" is produced by prompts ${idxs.map(x => x + 1).join(', ')}.`, idxs.filter(x => x !== i)));
  }

  // ── global and per-prompt selections are validated once (unknown assets, image slot limits) ──
  const missingReported = new Set<string>();
  const assetBinding = (id: AssetId, role: RefRole, origin: 'mapping' | 'global', promptIndex: number | undefined, slot?: ImageSlot): ResolvedRef | undefined => {
    const a = byId.get(id);
    if (!a) {
      const key = `${origin}:${promptIndex ?? '-'}:${id}`;
      if (!missingReported.has(key)) {
        missingReported.add(key);
        diagnostics.push(err('E_UNRESOLVED_REF', promptIndex, `${origin === 'global' ? 'Global' : 'Per-prompt'} reference ${id} is not in the library snapshot.`));
      }
      return undefined;
    }
    return { role, name: a.displayName, origin, ...(slot ? { slot } : {}), source: { type: 'asset', assetId: id } };
  };
  const dedupe = (list: ResolvedRef[]): ResolvedRef[] => {
    const seen = new Set<string>();
    return list.filter(r => { const k = sourceKey(r.source); if (seen.has(k)) return false; seen.add(k); return true; });
  };

  const SLOTS: ImageSlot[] = ['subject', 'scene', 'style'];
  const globalImage: ResolvedRef[] = [];
  const globalVideoRefs: ResolvedRef[] = [];
  let globalStart: ResolvedRef | undefined;
  let globalEnd: ResolvedRef | undefined;
  if (opts.kind === 'image') {
    let total = 0;
    for (const slot of SLOTS) {
      const ids = sel.global.image[slot];
      total += ids.length;
      if (ids.length > limits.perSlot) diagnostics.push(err('E_TOO_MANY_REFS', undefined, `The global ${slot} selection has ${ids.length} images; the maximum is ${limits.perSlot}.`));
      for (const id of ids) { const r = assetBinding(id, 'reference', 'global', undefined, slot); if (r) globalImage.push(r); }
    }
    if (total > limits.total) diagnostics.push(err('E_TOO_MANY_REFS', undefined, `The global image selection has ${total} images; the maximum in total is ${limits.total}.`));
  } else {
    const v = sel.global.video;
    if (v.start) globalStart = assetBinding(v.start, 'start', 'global', undefined);
    if (v.end) globalEnd = assetBinding(v.end, 'end', 'global', undefined);
    for (const id of v.refs) { const r = assetBinding(id, 'reference', 'global', undefined); if (r) globalVideoRefs.push(r); }
  }
  const globalList = dedupe(opts.kind === 'image' ? globalImage : globalVideoRefs);

  const referenced = new Set<number>(); // producer prompts referenced by a tag binding of another prompt

  for (const p of prompts) {
    const deps = new Set<number>();
    // ── 1. tag bindings (highest priority) ──
    let tagStart: ResolvedRef | undefined;
    let tagEnd: ResolvedRef | undefined;
    const tagRefs: ResolvedRef[] = [];
    for (const seg of p.segments) {
      if (seg.t !== 'ref') continue;
      if (opts.kind === 'image' && seg.role !== 'reference') {
        diagnostics.push(err('E_FRAME_TAG_IN_IMAGE_MODE', p.index, `${seg.raw} is a video frame tag but the batch is in image mode.`));
        continue;
      }
      if (!roles.has(seg.role)) {
        diagnostics.push(warn('W_TAG_IGNORED_IN_MODE', p.index, `${seg.raw} is ignored: the selected mode does not use the "${seg.role}" role.`));
        continue;
      }
      let ref: ResolvedRef | undefined;
      const prod = producers.get(seg.name);
      if (prod && prod.length > 0) {
        const target = Math.min(...prod);
        if (target === p.index) { diagnostics.push(err('E_SELF_REF', p.index, `Prompt ${p.index + 1} references its own name "${seg.name}".`)); continue; }
        if (target > p.index) diagnostics.push(warn('W_FORWARD_REF', p.index, `Prompt ${p.index + 1} references "${seg.name}" which is produced later (prompt ${target + 1}).`, [target]));
        ref = { role: seg.role, name: seg.name, origin: 'tag', source: { type: 'producer', promptIndex: target } };
        deps.add(target);
        referenced.add(target);
      } else {
        const matches = findAssets(seg.name);
        const best = matches[0];
        if (!best) { diagnostics.push(err('E_UNRESOLVED_REF', p.index, `"${seg.raw}" matches no prompt name and no library asset.`)); continue; }
        if (matches.length > 1) diagnostics.push(warn('W_AMBIGUOUS_ASSET', p.index, `"${seg.name}" matches ${matches.length} library assets; the newest is used.`));
        ref = { role: seg.role, name: seg.name, origin: 'tag', source: { type: 'asset', assetId: best.id } };
      }
      if (seg.role === 'start') { if (tagStart) diagnostics.push(warn('W_TAG_IGNORED_IN_MODE', p.index, `${seg.raw} is ignored: a prompt has one start frame (the first @start: tag wins).`)); else tagStart = ref; }
      else if (seg.role === 'end') { if (tagEnd) diagnostics.push(warn('W_TAG_IGNORED_IN_MODE', p.index, `${seg.raw} is ignored: a prompt has one end frame (the first @end: tag wins).`)); else tagEnd = ref; }
      else tagRefs.push(ref);
    }

    // ── 2. per-prompt mapping (middle priority) ──
    const m = sel.perPrompt[p.index];
    const mapStart = m?.start ? assetBinding(m.start, 'start', 'mapping', p.index) : undefined;
    const mapEnd = m?.end ? assetBinding(m.end, 'end', 'mapping', p.index) : undefined;
    const mapRefs = (m?.refs ?? []).map(id => assetBinding(id, 'reference', 'mapping', p.index)).filter((x): x is ResolvedRef => x !== undefined);

    // ── 3. first available source per role (never merged) ──
    const out: ResolvedRef[] = [];
    const start = roles.has('start') ? (tagStart ?? mapStart ?? globalStart) : undefined;
    const end = roles.has('end') ? (tagEnd ?? mapEnd ?? globalEnd) : undefined;
    if (start) out.push(start);
    if (end) out.push(end);
    let list: ResolvedRef[] = [];
    if (roles.has('reference')) {
      const chosen = tagRefs.length > 0 ? tagRefs : (m?.refs?.length ? mapRefs : globalList);
      list = dedupe(chosen).map(r => ({ ...r, role: 'reference' as const }));
      out.push(...list);
    }
    (resolved[p.index] as ResolvedPrompt).refs = out;
    promptDeps[p.index] = [...deps].sort((a, b) => a - b);

    // ── 4. required bindings (original validation `Bs`) ──
    if (roles.has('start') && !start) diagnostics.push(err('E_MISSING_FRAME', p.index, `Prompt ${p.index + 1} needs a start frame (@start:name, a per-prompt mapping, or a global start frame).`));
    if (roles.has('end') && !end) diagnostics.push(err('E_MISSING_FRAME', p.index, `Prompt ${p.index + 1} needs an end frame (@end:name, a per-prompt mapping, or a global end frame).`));
    if (opts.kind === 'video' && roles.has('reference') && list.length === 0) diagnostics.push(err('E_MISSING_REFERENCE', p.index, `Prompt ${p.index + 1} needs at least one reference image (@name, a per-prompt mapping, or global references).`));
    // ── 5. limits: frames are not counted; never silent truncation ──
    if (list.length > opts.maxReferencesPerJob) diagnostics.push(err('E_TOO_MANY_REFS', p.index, `Prompt ${p.index + 1} has ${list.length} references; the maximum is ${opts.maxReferencesPerJob}.`));
  }

  // producer-level warnings
  for (const p of prompts) if (p.producesName !== undefined) {
    if (findAssets(p.producesName).length > 0) diagnostics.push(warn('W_SHADOWS_ASSET', p.index, `Name "${p.producesName}" shadows a library asset; the local prompt wins.`));
    if (!referenced.has(p.index)) diagnostics.push(warn('W_UNUSED_NAME', p.index, `Name "${p.producesName}" is never referenced.`));
  }

  // cycles
  const cycle = findCycle(prompts.length, promptDeps);
  if (cycle) {
    const closed = [...cycle, cycle[0] as number].map(i => i + 1).join(' → ');
    diagnostics.push(err('E_CYCLE', cycle[0], `Prompts depend on each other in a cycle: ${closed}.`, cycle));
  }

  return { diagnostics, hasErrors: diagnostics.some(x => x.severity === 'error'), resolved, promptDeps };
}

export interface Analysis {
  prompts: ParsedPrompt[];
  diagnostics: Diagnostic[];
  hasErrors: boolean;
  resolved: ResolvedPrompt[];
  promptDeps: number[][];
}

/** parse + validate in one call (what the panel runs on every keystroke). */
export function analyze(text: string, opts: ValidateOptions): Analysis {
  const parsed = parsePrompts(text);
  if (parsed.prompts.length === 0) {
    return { prompts: [], diagnostics: parsed.diagnostics, hasErrors: parsed.diagnostics.some(x => x.severity === 'error'), resolved: [], promptDeps: [] };
  }
  const v = validatePrompts(parsed.prompts, opts);
  const diagnostics = [...parsed.diagnostics, ...v.diagnostics];
  return { prompts: parsed.prompts, diagnostics, hasErrors: diagnostics.some(x => x.severity === 'error'), resolved: v.resolved, promptDeps: v.promptDeps };
}
