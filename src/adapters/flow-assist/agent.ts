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
  agentContainer, agentModeOn, blockingOverlay, findEditor, hideReady, kvGet, kvSet, matchResult, mediaIdOf, promptOfRow,
  readClaims, refreshHint, toastTexts, waitFor, type PageEnv, type SubmitVerdict,
} from './page';
import { PageError, mediaIds, query, queryAll, resultRows } from './ui';
import {
  agentInstruction, classifyFailure, mediaKey, normalizePrompt, projectOfUrl, squash,
  type AgentBatchInfo, type AgentEnqueueReply, type AgentStatusReply,
} from './shared';

export interface AgentItem {
  job: string; prompt: string; before: string[]; addedAt: number;
  /** batches this job has been in (1 = first) */
  tries: number;
  result?: 'claimed' | 'failed' | 'missing' | 'cancelled';
}
export interface AgentBatch {
  seq: number; model: string; aspect: string; size: number; items: AgentItem[]; openedAt: number; lastAddAt: number;
  sealedAt?: number; instruction?: string;
  /** the user's genuine send press, recorded by agentGate */
  sentAt?: number;
  /** hints from the Agent's chat: it was seen working / it stopped working */
  busySeenAt?: number; doneHintAt?: number; agentText?: string;
  /** error replies already in the chat when the batch was sent, and when a NEW one appeared ("Something went wrong…") */
  errorsAtSend?: number; agentErrorAt?: number;
  /** messages on screen when the batch was sent (only NEW ones can be about it) */
  toasts?: string[];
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
/** A prompt is tried in at most this many batches. */
export { AGENT_MAX_TRIES } from './shared';
const KEEP_BATCHES = 8;

/** After the Agent replied with an error, results that are still on their way get this long before the rest go to the next batch. */
export const AGENT_ERROR_GRACE_MS = 20_000;

const AGENT_BUSY = /progress_activity|Generating \d+ images?|Thinking…|Thinking\.\.\./i;
const AGENT_DONE = /have been generated|here are your \d+ generated|generated \d+ images?/i;
/** An error reply of the Agent (seen live on 2026-12-01: "Something went wrong. Please try again."). */
const AGENT_ERROR = /something went wrong|please try again|an error occurred|couldn.?t (complete|process|finish) (that|this|your)/gi;
const countErrors = (t: string): number => (t.match(AGENT_ERROR) ?? []).length;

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

// ───────────── enqueue ─────────────

export function agentEnqueue(env: PageEnv, req: { job: string; prompt: string; model: string; aspect: string; size: number }): AgentEnqueueReply {
  const doc = env.doc;
  const project = projectOfUrl(env.href());
  if (!project || !findEditor(doc)) throw new PageError('NO_SESSION', 'Open a Google Flow project (signed in) in this tab.');
  const s = loadAgent(env);
  const now = env.now();
  // Idempotent (a lost reply is retried): the job already waits in a batch. A job whose earlier submission has its result
  // (restore, retry) gets a new item; that result is in the new item's `before`, so it is never taken again.
  for (const b of [...s.batches].reverse()) {
    const it = b.items.find(i => i.job === req.job && i.result === undefined);
    if (it) return { project, at: it.addedAt, batch: b.seq, position: active(b).indexOf(it) + 1 };
  }
  const tries = Math.max(0, ...s.batches.flatMap(b => b.items.filter(i => i.job === req.job).map(i => i.tries))) + 1;
  let b = s.batches.find(x => !x.sealedAt);
  if (b && (b.model !== req.model || b.aspect !== req.aspect) && active(b).length) {
    throw new PageError('BUSY', `A Flow Agent batch with other settings (${b.model}, ${b.aspect}) is being collected. This one continues after it.`);
  }
  if (!b) {
    b = { seq: s.nextSeq++, model: req.model, aspect: req.aspect, size: req.size, items: [], openedAt: now, lastAddAt: now };
    s.batches.push(b);
  }
  b.model = req.model; b.aspect = req.aspect; b.size = Math.max(1, req.size);
  const before = mediaIds(doc).map(mediaKey);
  const it: AgentItem = { job: req.job, prompt: normalizePrompt(req.prompt), before, addedAt: now, tries };
  b.items.push(it);
  b.lastAddAt = now;
  saveAgent(env, s);
  return { project, at: now, batch: b.seq, position: active(b).length };
}

// ───────────── sealing: write the batch instruction ─────────────

/** Thrown when Flow Agent cannot be reached on the page (no Agent prompt box and no switch to turn it on). */
const NO_AGENT = 'Flow Agent is not available in the Flow tab. Open the Flow Agent panel in Flow (the ✦ Agent chat), then the batch is written there.';

async function writeInstruction(env: PageEnv, b: AgentBatch): Promise<boolean> {
  const doc = env.doc;
  if (!agentModeOn(doc)) {
    // Neither layout detected (no Agent controls around the prompt box, no switch). The panel may still be rendering: the
    // batch stays collected with this note, and the next status poll tries again.
    const sw = query<HTMLButtonElement>(doc, 'agentSwitch');
    if (!sw) throw new PageError('UI_CHANGED', NO_AGENT);
    sw.click();
    if (!await waitFor(env, () => agentModeOn(doc), 3000)) throw new PageError('UI_CHANGED', NO_AGENT);
  }
  const ed = findEditor(doc);
  if (!ed) return false;
  const text = agentInstruction(active(b).map(i => i.prompt), b.model, b.aspect);
  if ((ed.textContent ?? '').trim() !== '') env.clearText(ed);
  ed.focus();
  env.insertText(ed, text);
  if (!await waitFor(env, () => editorSquash(doc) === squash(text), 2000)) { env.clearText(ed); return false; }
  b.instruction = text;
  return true;
}

/** Seal the open batch if it is due and nothing else is in the way. Returns true when the instruction was written now. */
async function maybeSeal(env: PageEnv, s: AgentState): Promise<boolean> {
  const open = s.batches.find(b => !b.sealedAt);
  if (!open || !active(open).length) return false;
  const now = env.now();
  if (active(open).length < open.size && now - open.lastAddAt < AGENT_QUIET_MS) return false;
  // One batch at a time: the previous one must be fully resolved (every prompt has its result, failed, or is missing).
  if (s.batches.some(b => b !== open && b.sealedAt && unresolved(b).length)) return false;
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
    s.blocked = e instanceof Error ? e.message : String(e);
    return false;
  }
  delete s.blocked;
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
    if (b.busySeenAt !== undefined || (AGENT_DONE.test(t) && now - b.sentAt > 2000)) {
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
  const sealedNow = await maybeSeal(env, s);
  updateHints(env, s);
  const found = findItem(s, req.job);
  const reply = (r: AgentStatusReply): AgentStatusReply => { saveAgent(env, s); refreshHint(env); return r; };
  if (!found || found.it.result === 'cancelled') return reply({ state: 'lost' });
  const { b, it } = found;
  const doc = env.doc;
  const now = env.now();
  if (it.result === 'missing') return reply({ state: 'missing', tries: it.tries, ...(b.agentText ? { agentText: b.agentText } : {}), ...(b.agentErrorAt !== undefined ? { agentError: true } : {}), batch: info(env, b) });
  if (!b.sealedAt) return reply({ state: 'queued', batch: info(env, b), ...(s.blocked ? { note: s.blocked } : {}) });

  if (!b.sentAt) {
    let note: string | undefined;
    if (editorSquash(doc) !== squash(b.instruction ?? '')) {
      // The instruction vanished before it was sent (page reload, the user cleared it): write it again when the box is free.
      if (editorSquash(doc) === '' && !blockingOverlay(doc) && await writeInstruction(env, b).catch(() => false)) note = 'The batch instruction was written again.';
      else note = 'The Flow prompt box holds other text. Clear it so the batch instruction can be written.';
    }
    return reply({ state: 'waiting_user', batch: info(env, b), ...(sealedNow ? { sealedNow } : {}), ...(note ? { note } : {}) });
  }

  if (it.result !== 'failed') {
    const m = matchResult(env, { want: it.prompt, before: it.before, claimant: claimantOf(it), exact: true, submittedAt: b.sentAt });
    if (m.kind === 'done') { it.result = 'claimed'; return reply({ state: 'done', mediaIds: m.ids, batch: info(env, b) }); }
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
  b.sentAt = env.now();
  b.errorsAtSend = countErrors(agentPanelText(env.doc));
  saveAgent(env, s);
  hideReady(env.doc);
  return 'allow';
}

export const agentLabel = (b: AgentBatch): string => {
  const n = active(b).length;
  return `Flow Agent batch ${b.seq} (${n} prompt${n === 1 ? '' : 's'})`;
};
