/**
 * Flow Agent batch mode, page side (content script in the user's Flow project tab).
 *
 * The queue's jobs stay individual; on the page they are collected into a batch. When the batch is full (or no job joined it
 * for AGENT_QUIET_MS) and the previous batch is resolved, the batch is SEALED: Flow Agent mode is switched on and ONE
 * instruction listing every prompt word for word is written into the Agent box. The USER sends it (Enter or the send arrow);
 * that genuine press is recognised by the content script through `agentGate` (nothing is ever dispatched by the extension).
 * Each job then finds its own result row by exact prompt text and claims it (one result ⇄ one job, see page.ts matchResult).
 * The Agent's chat text is only a hint that it finished; a job without a result by the deadline is reported `missing` and the
 * adapter puts it into a later batch (or gives up after AGENT_MAX_TRIES batches).
 */
import {
  revealRows, agentContainer, agentModeOn, blockingOverlay, findEditor, hideReady, kvGet, kvSet, matchResult, mediaIdOf, promptOfRow,
  readClaims, refreshHint, toastTexts, waitFor, type PageEnv, type SubmitVerdict,
} from './page';
import { PageError, mediaIds, query, queryAll, resultRows } from './ui';
import {
  agentInstruction, classifyFailure, ingredientKey, mediaKey, normalizePrompt, projectOfUrl, squash,
  type AgentBatchInfo, type AgentEnqueueReply, type AgentStatusReply, type IngredientRef,
} from './shared';
import { ingredientsShowing, rememberMedia, setIngredients, uiSnapshot } from './ingredients';

export interface AgentItem {
  job: string; prompt: string; before: string[]; addedAt: number;
  /** batches this job has been in (1 = first) */
  tries: number;
  /** when the extension last asked about this job (enqueue or status poll); a job nobody asks about any more was stopped */
  seenAt?: number;
  result?: 'claimed' | 'failed' | 'missing' | 'cancelled';
  /** the claimed result's media ids (the row may later be out of Flow's virtualised list, so they are kept) */
  ids?: string[];
}
export interface AgentBatch {
  seq: number; model: string; aspect: string; size: number; items: AgentItem[]; openedAt: number; lastAddAt: number;
  /** the Flow project the batch was collected in (the tab's state outlives moving to another project) */
  project?: string;
  sealedAt?: number; instruction?: string;
  /** the user's genuine send press, recorded by agentGate */
  sentAt?: number;
  /** hints from the Agent's chat: it was seen working / it stopped working */
  busySeenAt?: number; doneHintAt?: number; agentText?: string;
  /** when Flow's results list was last scrolled through for this batch's missing results */
  scanAt?: number;
  /** error replies already in the chat when the batch was sent, and when a NEW one appeared ("Something went wrong…") */
  errorsAtSend?: number; agentErrorAt?: number;
  /** "done" replies already in the Agent's chat when this batch was sent (earlier batches' replies stay in the chat) */
  donesAtSend?: number;
  /** messages on screen when the batch was sent (only NEW ones can be about it) */
  toasts?: string[];
  /**
   * Reference images attached to this batch's message. Every prompt of a batch has the same references (`refKey`); prompts
   * with other references are collected into another batch. `srcs`: the attached images' URLs once written.
   */
  refs?: IngredientRef[]; refKey?: string; srcs?: string[];
  /**
   * The references could not be attached (no image of that name in the project, or Flow's picker did not work in
   * REF_MAX_TRIES attempts): the batch's prompts fail with this reason and nothing more is tried for this batch.
   */
  refError?: string;
  /**
   * Failed attempts at attaching the references (Flow's page did not react), the last reason, and when the next attempt is
   * allowed (REF_BACKOFF_MS). Cleared when the images are attached.
   */
  refTries?: number; refNote?: string; refRetryAt?: number;
  /** What Flow's page looked like at each failed attempt (ingredients.ts uiSnapshot); goes into the failure message. */
  refDiag?: string[];
  /** The tab was hidden when the images were to be attached: the adapter is asked once to bring it forward. */
  frontAsk?: boolean; frontAskedAt?: number;
  /** some prompts were dropped from this sealed, unsent batch: its instruction is written again without them */
  instructionStale?: boolean;
}
/** `blocked`: why the open batch could not be written into Flow (shown in the jobs' progress). */
export interface AgentState { nextSeq: number; batches: AgentBatch[]; blocked?: string }

const KEY = 'agent';
/** Seal a batch that is not full once no job joined it for this long (the queue staggers its submits by ~0.3 s). */
export const AGENT_QUIET_MS = 3_000;
/** After the Agent says it is done, results still missing are given this long (validated runs finished in ≤ 35 s). */
export const AGENT_MISSING_AFTER_DONE_MS = 3 * 60_000;
/** Without any completion hint, a prompt without a result counts as missing this long after the batch was sent. */
export const AGENT_MISSING_HARD_MS = 15 * 60_000;
/** A send press whose instruction is still in the box after this long, with no Agent activity, was not taken. */
export const AGENT_UNCONFIRMED_SEND_MS = 8_000;
/**
 * A job the extension has not asked about for this long was stopped, deleted or belongs to a closed panel (live jobs are polled
 * every 1–2.5 s). Its prompt leaves an unsent batch, so it can no longer hold up every later batch.
 */
export const AGENT_ABANDON_MS = 60_000;
/** A prompt is tried in at most this many batches. */
export { AGENT_MAX_TRIES } from './shared';
const KEEP_BATCHES = 8;

/**
 * Attaching reference images when Flow's page does not react (the picker does not open, no image appears): at most this many
 * attempts per batch, waiting REF_BACKOFF_MS[n-1] after the n-th failure (2 s, 4 s, 8 s, 16 s); the 5th failure fails the
 * batch's prompts. Live 2026-12-07: without this every status poll (1 s, per job) pressed "+" again for as long as the batch ran.
 */
export const REF_MAX_TRIES = 5;
export const REF_BACKOFF_MS: readonly number[] = [2_000, 4_000, 8_000, 16_000];
export const REF_UNFOCUSED = 'Flow only takes reference images while its page has the focus. Click once inside the Flow page (not in this panel)';
export const REF_HIDDEN = 'The Flow tab is in the background, so the reference images cannot be attached. Bring the Flow tab to the front';

/** After the Agent replied with an error, results that are still on their way get this long before the rest go to the next batch. */
export const AGENT_ERROR_GRACE_MS = 20_000;
/** After the Agent is done, results not in the page are searched for by scrolling Flow's results list, at most this often. */
export const AGENT_SCAN_EVERY_MS = 10_000;

const AGENT_BUSY = /progress_activity|Generating \d+ images?|Thinking…|Thinking\.\.\./i;
// live 2026-12-03 also: "I've generated all 5 images…", "I've generated the image…", "Here is your generated image…"
const AGENT_DONE = /have been generated|here are your \d+ generated|generated \d+ images?|i'?ve generated (?:all \d+ images|the image)|here is your generated image/i;
/** An error reply of the Agent (seen live on 2026-12-01: "Something went wrong. Please try again."). */
const AGENT_ERROR = /something went wrong|please try again|an error occurred|couldn.?t (complete|process|finish) (that|this|your)/gi;
const countErrors = (t: string): number => (t.match(AGENT_ERROR) ?? []).length;
const AGENT_DONE_ALL = new RegExp(AGENT_DONE.source, 'gi');
/** "Done" replies in the chat. Only a NEW one says this batch is finished: the earlier batches' replies stay in the chat. */
const countDones = (t: string): number => (t.match(AGENT_DONE_ALL) ?? []).length;

/**
 * Agent operations read, change and save one shared state and may wait on the page in between (switching Agent mode, writing
 * the instruction). The service worker polls many jobs at once, so they run one at a time per page, or a later save would
 * overwrite an earlier one (seen in tests: three cancels at once left a stale instruction in the box).
 */
const locks = new WeakMap<PageEnv, Promise<unknown>>();
export function serialized<T>(env: PageEnv, fn: () => Promise<T> | T): Promise<T> {
  const prev = locks.get(env) ?? Promise.resolve();
  const run = prev.then(() => fn(), () => fn());
  locks.set(env, run.catch(() => undefined));
  return run;
}

export function loadAgent(env: PageEnv): AgentState {
  const s = kvGet<AgentState>(env, KEY);
  return s && Array.isArray(s.batches) ? s : { nextSeq: 1, batches: [] };
}

function saveAgent(env: PageEnv, s: AgentState): void {
  const keep = s.batches.filter((b, i) => i >= s.batches.length - KEEP_BATCHES || unresolved(b).length > 0);
  kvSet(env, KEY, { nextSeq: s.nextSeq, batches: keep });
}

/** One submission of a job (a restored or re-queued job is a new submission and must get a NEW image). */
export const claimantOf = (it: AgentItem): string => `${it.job}|${it.addedAt}`;

const active = (b: AgentBatch): AgentItem[] => b.items.filter(i => i.result !== 'cancelled');
const unresolved = (b: AgentBatch): AgentItem[] => active(b).filter(i => !i.result);

/** The Agent's chat text: the Agent's own container (without the prompt box being typed in), plus the older layout's chat. */
export function agentPanelText(doc: Document): string {
  const parts: string[] = [];
  const box = agentContainer(doc);
  if (box) parts.push((box.textContent ?? '').replace(findEditor(doc)?.textContent ?? '\u0000', ' '));
  for (const e of queryAll<Element>(doc, 'agentChat')) if (!box || !box.contains(e)) parts.push(e.textContent ?? '');
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

function editorSquash(doc: Document): string { return squash(findEditor(doc)?.textContent ?? ''); }

// ───────────── stale batches ─────────────

/**
 * Batch state lives in the tab's sessionStorage, so it outlives reloads and moving to another project. Only one batch is handled
 * at a time, so a batch nobody follows any more (written but never sent, then the jobs were stopped; or collected in another
 * project) would hold up every later batch for good. Such prompts are dropped (unsent) or given up (sent elsewhere); a job that
 * is still alive and asks again gets `lost` / `missing` and is put into the next batch by the adapter.
 */
function prune(env: PageEnv, s: AgentState): void {
  const project = projectOfUrl(env.href());
  const now = env.now();
  const ed = findEditor(env.doc);
  for (const b of s.batches) {
    const elsewhere = !!b.project && !!project && b.project !== project;
    const open = unresolved(b);
    if (!open.length) continue;
    const stale = (i: AgentItem): boolean => elsewhere || now - (i.seenAt ?? i.addedAt) > AGENT_ABANDON_MS;
    if (b.sentAt !== undefined) {
      // Sent in another project: its results can never be matched in this one.
      if (elsewhere) { for (const i of open) i.result = 'missing'; continue; }
      // Sent here, but some jobs are no longer asked about (stopped or deleted in the panel), so agentStatus never settles them
      // and the batch would hold up every later one. Settle them here: a result that came is claimed for the job (handed back
      // if it ever resumes, so nothing is generated twice); a send Flow never took is undone; otherwise give up after
      // AGENT_MISSING_AFTER_DONE_MS (validated batches finish in ~35 s).
      const gone = open.filter(stale);
      if (!gone.length) continue;
      const notTaken = b.busySeenAt === undefined && !b.items.some(i => i.result === 'claimed')
        && !!b.instruction && editorSquash(env.doc) === squash(b.instruction) && now - b.sentAt > AGENT_UNCONFIRMED_SEND_MS;
      if (notTaken) delete b.sentAt;                                   // treated below like an unsent batch
      else {
        for (const i of gone) {
          const m = matchResult(env, { want: i.prompt, before: i.before, claimant: claimantOf(i), exact: true, submittedAt: b.sentAt });
          if (m.kind === 'done') { i.result = 'claimed'; i.ids = m.ids; rememberMedia(env, m.ids); }
          else if (m.kind === 'failed') i.result = 'failed';
          else if (now - b.sentAt > AGENT_MISSING_AFTER_DONE_MS) i.result = 'missing';
        }
        continue;
      }
    }
    if (!open.some(stale)) continue;
    const showing = !elsewhere && !!ed && !!b.instruction && editorSquash(env.doc) === squash(b.instruction);
    for (const i of open) if (stale(i)) i.result = 'cancelled';
    if (!b.sealedAt) continue;
    if (!active(b).length || !unresolved(b).length) {
      if (showing && ed) env.clearText(ed);                       // our own unsent instruction, now for nobody
      delete b.sealedAt; delete b.instruction;
    } else if (showing) {
      b.instructionStale = true;                                 // rewritten (without the dropped prompts) by the next status check
    }
  }
}

// ───────────── enqueue ─────────────

export function agentEnqueue(env: PageEnv, req: { job: string; prompt: string; model: string; aspect: string; size: number; refs?: IngredientRef[] }): AgentEnqueueReply {
  const doc = env.doc;
  const project = projectOfUrl(env.href());
  if (!project || !findEditor(doc)) throw new PageError('NO_SESSION', 'Open a Google Flow project (signed in) in this tab.');
  const s = loadAgent(env);
  prune(env, s);
  const now = env.now();
  // Idempotent (a lost reply is retried): the job already waits in a batch. A job whose earlier submission has its result
  // (restore, retry) gets a new item; that result is in the new item's `before`, so it is never taken again.
  for (const b of [...s.batches].reverse()) {
    const it = b.items.find(i => i.job === req.job && i.result === undefined);
    if (it) { it.seenAt = now; saveAgent(env, s); return { project, at: it.addedAt, batch: b.seq, position: active(b).indexOf(it) + 1 }; }
  }
  const tries = Math.max(0, ...s.batches.flatMap(b => b.items.filter(i => i.job === req.job).map(i => i.tries))) + 1;
  const other = s.batches.find(x => !x.sealedAt && !x.refError && unresolved(x).length && (x.model !== req.model || x.aspect !== req.aspect));
  if (other) {
    throw new PageError('BUSY', `A Flow Agent batch with other settings (${other.model}, ${other.aspect}) is being collected. This one continues after it.`);
  }
  // Prompts share a batch only when they use the same reference images (one Agent message carries one set of images).
  const refs = req.refs ?? [];
  const refKey = ingredientKey(refs);
  let b = s.batches.find(x => !x.sealedAt && !x.refError && (x.refKey ?? '') === refKey && (x.project ?? project) === project);
  if (!b) {
    b = { seq: s.nextSeq++, model: req.model, aspect: req.aspect, size: req.size, items: [], openedAt: now, lastAddAt: now, project, ...(refs.length ? { refs, refKey } : {}) };
    s.batches.push(b);
  }
  b.model = req.model; b.aspect = req.aspect; b.size = Math.max(1, req.size);
  const before = mediaIds(doc).map(mediaKey);
  const it: AgentItem = { job: req.job, prompt: normalizePrompt(req.prompt), before, addedAt: now, seenAt: now, tries };
  b.items.push(it);
  b.lastAddAt = now;
  saveAgent(env, s);
  return { project, at: now, batch: b.seq, position: active(b).length };
}

// ───────────── sealing: write the batch instruction ─────────────

/** Thrown when Flow Agent cannot be reached on the page (no Agent prompt box and no switch to turn it on). */
const NO_AGENT = 'Flow Agent is not available in the Flow tab. Open the Flow Agent panel in Flow (the ✦ Agent chat), then the batch is written there.';

const retryNote = (b: AgentBatch, now: number): string =>
  `${b.refNote ?? 'The reference images could not be attached.'} Trying again in ${Math.max(1, Math.ceil(((b.refRetryAt ?? now) - now) / 1000))} s (attempt ${(b.refTries ?? 0) + 1} of ${REF_MAX_TRIES})`;

/** Why the batch's images must not be touched right now (nothing is clicked then), if anything. */
function refHold(env: PageEnv, b: AgentBatch, now: number): string | undefined {
  if (b.refs?.length && env.hidden?.()) {
    if (b.frontAskedAt === undefined) b.frontAsk = true;
    return REF_HIDDEN;
  }
  if (b.refs?.length && env.unfocused?.()) {
    if (b.frontAskedAt === undefined) b.frontAsk = true;
    return REF_UNFOCUSED;
  }
  return b.refRetryAt !== undefined && now < b.refRetryAt ? retryNote(b, now) : undefined;
}

/**
 * Make the prompt box carry exactly the batch's reference images. The ONLY place the Agent logic touches Flow's picker, so
 * every caller (sealing, re-attaching, rewriting the instruction) shares one retry state:
 *  - hidden tab or inside the backoff: nothing is clicked, BUSY with what is waited for (not an attempt);
 *  - Flow's page did not react (UI_CHANGED): one attempt used; the next one only after the backoff; after REF_MAX_TRIES the
 *    batch gets `refError` and is never tried again (its prompts fail; retrying them makes a new batch);
 *  - no image of that name (NOT_FOUND): `refError` at once, waiting does not help.
 */
async function attachRefs(env: PageEnv, b: AgentBatch): Promise<void> {
  if (b.refError) throw new PageError('NOT_FOUND', b.refError);
  const hold = refHold(env, b, env.now());
  if (hold) throw new PageError('BUSY', hold);
  try {
    b.srcs = await setIngredients(env, b.refs ?? []);
  } catch (e) {
    if (!(e instanceof PageError) || (e.code !== 'NOT_FOUND' && e.code !== 'UI_CHANGED')) throw e;
    if (e.code === 'NOT_FOUND') { b.refError = e.message; throw e; }
    const now = env.now();
    b.refTries = (b.refTries ?? 0) + 1;
    b.refNote = e.message;
    b.refDiag = [...(b.refDiag ?? []), `#${b.refTries} ${e.message.slice(0, 60)} {${e.diag ?? uiSnapshot(env.doc)}}`].slice(-REF_MAX_TRIES);
    if (b.refTries >= REF_MAX_TRIES) {
      delete b.refRetryAt;
      b.refError = `${e.message} Flow's page did not react in ${REF_MAX_TRIES} attempts. Open the Flow tab (reload it if needed), keep it in front, then retry this prompt. Details: ${b.refDiag.slice(-2).join(' ')}`;
      throw new PageError('NOT_FOUND', b.refError);
    }
    b.refRetryAt = now + (REF_BACKOFF_MS[b.refTries - 1] ?? REF_BACKOFF_MS[REF_BACKOFF_MS.length - 1] ?? 16_000);
    throw new PageError('UI_CHANGED', retryNote(b, now));
  }
  delete b.refTries; delete b.refNote; delete b.refRetryAt; delete b.frontAsk; delete b.refDiag;
}

export const FOCUS_NOTICE_ID = 'fbq-focus-notice';
/**
 * A banner in the Flow page while reference images wait for the page to be in front and focused: the side panel says so too,
 * but the user is looking at Flow. A click on it (or anywhere in the page) gives the page the focus. Our own element only.
 */
function focusNotice(doc: Document, text: string | undefined): void {
  let el = doc.getElementById(FOCUS_NOTICE_ID);
  if (!text) { el?.remove(); return; }
  if (!el) {
    el = doc.createElement('div');
    el.id = FOCUS_NOTICE_ID;
    el.setAttribute('role', 'status');
    el.setAttribute('tabindex', '0');
    el.style.cssText = 'position:fixed;left:50%;bottom:160px;transform:translateX(-50%);z-index:2147483646;max-width:560px;padding:12px 18px;'
      + 'border-radius:12px;background:#fde68a;color:#1f2937;font:600 14px/1.4 system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.45);cursor:pointer;text-align:center';
    doc.body.append(el);
  }
  const t = `Flow Batch Queue: click here. ${text}.`;
  if (el.textContent !== t) el.textContent = t;
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function writeInstruction(env: PageEnv, b: AgentBatch): Promise<boolean> {
  const doc = env.doc;
  // Nothing on the page is touched while the images cannot be attached anyway (hidden tab, backoff, given up).
  if (b.refError) throw new PageError('NOT_FOUND', b.refError);
  const hold = refHold(env, b, env.now());
  if (hold) throw new PageError('BUSY', hold);
  if (!agentModeOn(doc)) {
    // Neither layout detected (no Agent controls around the prompt box, no switch). The panel may still be rendering: the
    // batch stays collected with this note, and the next status poll tries again.
    const sw = query<HTMLButtonElement>(doc, 'agentSwitch');
    if (!sw) throw new PageError('UI_CHANGED', NO_AGENT);
    sw.click();
    if (!await waitFor(env, () => agentModeOn(doc), 3000)) throw new PageError('UI_CHANGED', NO_AGENT);
  }
  if (!findEditor(doc)) return false;
  // The batch's reference images first (or none: images left from an earlier batch are taken off), then the text.
  await attachRefs(env, b);
  const ed = findEditor(doc);
  if (!ed) return false;
  const text = agentInstruction(active(b).map(i => i.prompt), b.model, b.aspect, (b.refs ?? []).map(refName));
  if ((ed.textContent ?? '').trim() !== '') env.clearText(ed);
  ed.focus();
  env.insertText(ed, text);
  if (!await waitFor(env, () => editorSquash(doc) === squash(text), 2000)) { env.clearText(ed); return false; }
  b.instruction = text;
  return true;
}

/** How a reference is named in the batch instruction. */
const refName = (r: IngredientRef): string => ('name' in r ? r.name : r.label ?? 'an earlier image');

/** Seal the oldest open batch if it is due and nothing else is in the way. Returns true when the instruction was written now. */
async function maybeSeal(env: PageEnv, s: AgentState): Promise<boolean> {
  const opens = s.batches.filter(b => !b.sealedAt && !b.refError && unresolved(b).length);
  const now = env.now();
  const due = (b: AgentBatch): boolean => active(b).length >= b.size || now - b.lastAddAt >= AGENT_QUIET_MS;
  // The oldest open batch goes first. While its reference images cannot be attached (hidden or unfocused tab, backoff), it must
  // not hold up batches that need no picker work now (2026-12-08: prompts without references waited behind it for good).
  const first = opens[0];
  if (!first) { focusNotice(env.doc, undefined); return false; }
  const hold = refHold(env, first, now);
  focusNotice(env.doc, hold === REF_HIDDEN || hold === REF_UNFOCUSED ? hold : undefined);
  const open = hold ? opens.find(b => due(b) && !refHold(env, b, now)) : first;
  if (hold) s.blocked = hold;
  if (!open) return false;
  if (!due(open)) return false;
  // One batch at a time: the previous one must be fully resolved (every prompt has its result, failed, or is missing).
  // A batch the Agent has finished (or answered with an error) no longer holds up the next one: its missing results are still
  // looked for, but one result Flow never showed must not stop every later batch (live 2026-12-03: "10/11" held 3 batches).
  // The Agent must be idle too: a second message while it is still working gets "Something went wrong".
  const agentIdle = !AGENT_BUSY.test(agentPanelText(env.doc));
  const earlier = s.batches.find(b => b !== open && b.sealedAt && unresolved(b).length && !(b.sentAt !== undefined && b.doneHintAt !== undefined && agentIdle));
  if (earlier) {
    s.blocked = earlier.sentAt === undefined
      ? `Waiting for Flow Agent batch ${earlier.seq}: it is in the Flow prompt box, press Enter there to send it`
      : `Waiting for Flow Agent batch ${earlier.seq} to finish`;
    return false;
  }
  const doc = env.doc;
  if (blockingOverlay(doc)) return false;
  const ed = findEditor(doc);
  if (!ed) return false;
  if ((ed.textContent ?? '').trim() !== '') {                       // the box is in use (the user's text, or a classic prompt)
    s.blocked = 'The Flow prompt box holds other text. Clear it so the batch instruction can be written.';
    return false;
  }
  try {
    if (!await writeInstruction(env, open)) return false;
  } catch (e) {
    const msg = messageOf(e);
    // A missing reference image will not appear by waiting, and a picker that did not work in REF_MAX_TRIES attempts is not
    // pressed again: the batch's prompts fail with the reason (the user can retry them). Anything else is waited for.
    if (e instanceof PageError && e.code === 'NOT_FOUND') open.refError ??= msg; else s.blocked = msg;
    return false;
  }
  if (open === first) delete s.blocked;
  open.sealedAt = now;
  open.toasts = toastTexts(doc);
  return true;
}

// ───────────── progress hints from the Agent's chat ─────────────

function updateHints(env: PageEnv, s: AgentState): void {
  const now = env.now();
  for (const b of s.batches) {
    if (!b.sentAt || !unresolved(b).length) continue;
    const t = agentPanelText(env.doc);
    // A NEW error reply after this batch was sent (older ones in the chat history do not count).
    if (b.agentErrorAt === undefined && !AGENT_BUSY.test(t) && countErrors(t) > (b.errorsAtSend ?? 0)) {
      b.agentErrorAt = now;
      b.doneHintAt ??= now;
      b.agentText = t.slice(-400);
      continue;
    }
    if (b.doneHintAt) continue;
    if (AGENT_BUSY.test(t)) { b.busySeenAt ??= now; continue; }
    if (b.busySeenAt !== undefined || (countDones(t) > (b.donesAtSend ?? 0) && now - b.sentAt > 2000)) {
      b.doneHintAt = now;
      b.agentText = t.slice(-400);
    }
  }
}

// ───────────── status of one job ─────────────

function info(env: PageEnv, b: AgentBatch): AgentBatchInfo {
  const items = active(b);
  let unmatched = 0;
  if (b.sentAt && items[0]) {
    const base = new Set(items[0].before);
    const prompts = new Set(items.map(i => i.prompt));
    const claims = readClaims(env);
    for (const row of resultRows(env.doc)) {
      const fresh = queryAll<Element>(row, 'media').map(e => mediaKey(mediaIdOf(e))).filter(k => k && !base.has(k) && !claims[k]);
      if (fresh.length && !prompts.has(promptOfRow(row))) unmatched++;
    }
  }
  return { seq: b.seq, count: items.length, size: b.size, received: items.filter(i => i.result === 'claimed').length, unmatched, sent: b.sentAt !== undefined };
}

function findItem(s: AgentState, job: string): { b: AgentBatch; it: AgentItem } | undefined {
  for (let k = s.batches.length - 1; k >= 0; k--) {
    const b = s.batches[k]!;
    for (let i = b.items.length - 1; i >= 0; i--) if (b.items[i]!.job === job) return { b, it: b.items[i]! };
  }
  return undefined;
}

export async function agentStatus(env: PageEnv, req: { job: string }): Promise<AgentStatusReply> {
  const s = loadAgent(env);
  const mine = findItem(s, req.job);
  if (mine && !mine.it.result) mine.it.seenAt = env.now();
  prune(env, s);
  for (const b of s.batches) {
    if (!b.instructionStale) continue;
    delete b.instructionStale;
    if (!b.sealedAt || b.sentAt || b.refError || !unresolved(b).length) continue;
    // Held back (hidden tab, backoff between attempts at the images): still to be rewritten, by a later status check.
    if (await writeInstruction(env, b).catch(() => 'held') === 'held' && !b.refError) b.instructionStale = true;
  }
  if (!s.batches.some(b => !b.sealedAt && !b.refError && unresolved(b).length)) delete s.blocked;
  const sealedNow = await maybeSeal(env, s);
  updateHints(env, s);
  const found = findItem(s, req.job);
  const reply = (r: AgentStatusReply): AgentStatusReply => {
    // A hidden tab that holds up reference images: ask the adapter (once per batch) to bring the tab forward.
    const f = s.batches.find(x => x.frontAsk);
    if (f && (r.state === 'queued' || r.state === 'waiting_user')) { delete f.frontAsk; f.frontAskedAt = env.now(); r = { ...r, front: true }; }
    saveAgent(env, s); refreshHint(env); return r;
  };
  if (!found || found.it.result === 'cancelled') return reply({ state: 'lost' });
  const { b, it } = found;
  const doc = env.doc;
  const now = env.now();
  if (it.result === 'missing') return reply({ state: 'missing', tries: it.tries, ...(b.agentText ? { agentText: b.agentText } : {}), ...(b.agentErrorAt !== undefined ? { agentError: true } : {}), batch: info(env, b) });
  if (!b.sealedAt && b.refError) {
    it.result = 'failed';
    return reply({ state: 'failed', message: b.refError, kind: 'other', batch: info(env, b) });
  }
  if (!b.sealedAt) return reply({ state: 'queued', batch: info(env, b), ...(s.blocked ? { note: s.blocked } : {}) });

  if (!b.sentAt) {
    let note: string | undefined;
    if (b.srcs && editorSquash(doc) === squash(b.instruction ?? '') && !ingredientsShowing(doc, b.srcs)) {
      // The text is there but an attached image was removed: attach the batch's images again before it can be sent.
      try { await attachRefs(env, b); note = 'The reference images were attached again.'; }
      catch (e) { note = messageOf(e); }
    } else if (editorSquash(doc) !== squash(b.instruction ?? '')) {
      // The instruction vanished before it was sent (page reload, the user cleared it): write it again when the box is free.
      const w: boolean | string = editorSquash(doc) === '' && !blockingOverlay(doc) ? await writeInstruction(env, b).catch(messageOf) : false;
      note = w === true ? 'The batch instruction was written again.'
        : typeof w === 'string' ? w : 'The Flow prompt box holds other text. Clear it so the batch instruction can be written.';
    }
    if (b.refError) {
      // The images cannot be attached: this batch is never sent without them. Its instruction leaves the box and its prompts fail.
      const ed = findEditor(doc);
      if (ed && b.instruction && editorSquash(doc) === squash(b.instruction)) env.clearText(ed);
      delete b.sealedAt; delete b.instruction; delete b.srcs;
      it.result = 'failed';
      return reply({ state: 'failed', message: b.refError, kind: 'other', batch: info(env, b) });
    }
    return reply({ state: 'waiting_user', batch: info(env, b), ...(sealedNow ? { sealedNow } : {}), ...(note ? { note } : {}) });
  }

  if (it.result === 'claimed' && it.ids?.length) return reply({ state: 'done', mediaIds: it.ids, batch: info(env, b) });
  if (it.result !== 'failed') {
    let m = matchResult(env, { want: it.prompt, before: it.before, claimant: claimantOf(it), exact: true, submittedAt: b.sentAt });
    if (m.kind === 'none' && b.doneHintAt !== undefined && now - (b.scanAt ?? 0) >= AGENT_SCAN_EVERY_MS) {
      // The Agent is done but this result is not in the page: Flow's results list is virtualised. Scroll through it once and
      // claim every result of this batch that turns up (the others' jobs get theirs from `ids` on their next poll).
      b.scanAt = now;
      await revealRows(env, () => {
        for (const x of unresolved(b)) {
          if (x.result) continue;
          const r = matchResult(env, { want: x.prompt, before: x.before, claimant: claimantOf(x), exact: true, submittedAt: b.sentAt });
          if (r.kind === 'done') { x.result = 'claimed'; x.ids = r.ids; rememberMedia(env, r.ids); }
        }
        return !unresolved(b).length;
      });
      if (it.result === 'claimed' && it.ids) m = { kind: 'done', ids: it.ids };
    }
    if (m.kind === 'done') { it.result = 'claimed'; it.ids = m.ids; rememberMedia(env, m.ids); return reply({ state: 'done', mediaIds: m.ids, batch: info(env, b) }); }
    if (m.kind === 'failed') {
      it.result = 'failed';
      return reply({ state: 'failed', message: m.message.slice(0, 160), kind: classifyFailure(m.message), batch: info(env, b) });
    }
  }
  // Nothing for this prompt yet.
  const anyActivity = b.busySeenAt !== undefined || active(b).some(i => i.result);
  if (!anyActivity && editorSquash(doc) === squash(b.instruction ?? '') && now - b.sentAt > AGENT_UNCONFIRMED_SEND_MS) {
    delete b.sentAt;                                   // Flow did not take the press: the batch waits for the user again
    return reply({ state: 'waiting_user', batch: info(env, b), note: 'Flow did not take the send. Press Enter or the send arrow again.' });
  }
  if (b.doneHintAt !== undefined) {
    const old = new Set(b.toasts ?? []);
    // only quota / rate toasts ("out of credits", "too many requests") fail the prompts still without a result
    const toast = toastTexts(doc).find(t => !old.has(t) && ['quota', 'rate'].includes(classifyFailure(t)));
    const kind = toast ? classifyFailure(toast) : undefined;
    if (toast && (kind === 'quota' || kind === 'rate')) {
      it.result = 'failed';
      return reply({ state: 'failed', message: toast.slice(0, 160), kind, batch: info(env, b) });
    }
  }
  const deadline = b.agentErrorAt !== undefined ? b.agentErrorAt + AGENT_ERROR_GRACE_MS
    : b.doneHintAt !== undefined ? b.doneHintAt + AGENT_MISSING_AFTER_DONE_MS : b.sentAt + AGENT_MISSING_HARD_MS;
  if (now > deadline) {
    it.result = 'missing';
    return reply({ state: 'missing', tries: it.tries, ...(b.agentText ? { agentText: b.agentText } : {}), ...(b.agentErrorAt !== undefined ? { agentError: true } : {}), batch: info(env, b) });
  }
  return reply({ state: 'generating', since: b.sentAt, batch: info(env, b) });
}

// ───────────── cancel ─────────────

export async function agentCancel(env: PageEnv, req: { job: string }): Promise<{ cancelled: true }> {
  const s = loadAgent(env);
  const found = findItem(s, req.job);
  if (!found || found.it.result) return { cancelled: true };
  const { b, it } = found;
  if (b.sentAt) throw new PageError('REFUSED', 'This prompt was already sent to Flow Agent and cannot be cancelled.');
  it.result = 'cancelled';
  if (b.sealedAt) {
    const ed = findEditor(env.doc);
    const showing = !!ed && editorSquash(env.doc) === squash(b.instruction ?? '');
    if (!active(b).length) {
      if (showing && ed) env.clearText(ed);
      delete b.sealedAt; delete b.instruction;
    } else if (showing) {
      await writeInstruction(env, b).catch(() => false);                 // the instruction without the cancelled prompt
    }
  }
  saveAgent(env, s);
  refreshHint(env);
  return { cancelled: true };
}

// ───────────── the user's send press, focus and hint ─────────────

/** The sealed, unsent batch whose instruction is in the box right now. */
export function agentWaiting(env: PageEnv): AgentBatch | undefined {
  const cur = editorSquash(env.doc);
  if (!cur) return undefined;
  return loadAgent(env).batches.find(b => b.sealedAt && !b.sentAt && squash(b.instruction ?? '') === cur);
}

/**
 * The user's genuine Enter / send-arrow press while Agent batches exist (called by the content script; never dispatches).
 * undefined = the press is not about a batch instruction (the single-prompt logic decides).
 */
export function agentGate(env: PageEnv, o: { repeat?: boolean }): SubmitVerdict | undefined {
  const s = loadAgent(env);
  const cur = editorSquash(env.doc);
  if (!cur) return undefined;
  const same = s.batches.filter(x => x.sealedAt && squash(x.instruction ?? '') === cur);
  // A rerun of the same prompts has the same instruction as an earlier, already-sent batch: the unsent one is what is in the box.
  const b = same.find(x => x.sentAt === undefined) ?? same[same.length - 1];
  if (!b) return undefined;
  if (b.sentAt !== undefined || o.repeat) return 'duplicate';
  const gen = query<HTMLButtonElement>(env.doc, 'generate');
  if (!gen || gen.disabled || blockingOverlay(env.doc)) return 'not_ready';
  // The batch's reference images must be attached (a removed one is put back by the next status check).
  if (b.srcs && !ingredientsShowing(env.doc, b.srcs)) return 'not_ready';
  b.sentAt = env.now();
  const chat = agentPanelText(env.doc);
  b.errorsAtSend = countErrors(chat);
  b.donesAtSend = countDones(chat);
  saveAgent(env, s);
  hideReady(env.doc);
  return 'allow';
}

export const agentLabel = (b: AgentBatch): string => {
  const n = active(b).length;
  return `Flow Agent batch ${b.seq} (${n} prompt${n === 1 ? '' : 's'})`;
};
