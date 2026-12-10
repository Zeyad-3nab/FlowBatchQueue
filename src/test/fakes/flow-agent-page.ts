/**
 * FakeFlowAgentPage: a FlowBridge whose "content script" is the REAL page logic (page.ts + agent.ts) running against a
 * happy-dom model of a Flow project tab in Flow Agent mode. Requires the happy-dom test environment.
 *
 * Modelled from the live runs of 2026-11-30:
 *  - the "Flow Agent" switch puts the prompt box into Agent mode ("Agent settings" button appears, the box asks to "Describe
 *    your goal"); aria-pressed stays "false" like on the real page;
 *  - the USER sends the instruction: simulated `userSendAfterMs` after it appears, by calling gateUserSubmit exactly as the
 *    content script does for a genuine press (nothing else can send it);
 *  - the Agent reads the numbered prompts, generates them IN PARALLEL (results appear out of order, newest first in the list),
 *    one row per prompt with one image, and then says "All N images have been generated";
 *  - knobs for what the live runs did not show: rewritten prompts, missing results, refused rows, extra duplicates.
 */
import type { FlowBridge, FlowTab } from '../../adapters/flow-assist/adapter';
import { gateUserSubmit, handle, type PageEnv, type Prepared } from '../../adapters/flow-assist/page';
import { agentWaiting } from '../../adapters/flow-assist/agent';
import { agentRowHtml } from '../../adapters/flow-assist/fixtures/agent-validation-20';
import type { BytesReply, CsReply, CsRequest } from '../../adapters/flow-assist/shared';
import { JPEG_B64, WEBP_B64 } from './flow-tab';
import { FakeFlowPicker, PICKER_BOX_HTML } from './flow-picker';

const PROJECT = '0b1c2d3e-0000-4000-8000-0000000000a9';
const NORMAL_LABEL = 'What do you want to create?';

interface Planned { at: number; prompt: string; id: string; failText?: string }

export class FakeFlowAgentPage implements FlowBridge {
  open = true;
  /** When the simulated user presses Enter after a batch instruction appeared; false = never. */
  userSendAfterMs: number | false = 4_000;
  /** Base generation time and spread (results arrive out of order within the spread). */
  generationMs = 20_000;
  spreadMs = 10_000;
  /** Per send (0-based): positions (1-based) the Agent produces nothing for. */
  dropOnSend: Record<number, number[]> = {};
  /** Per send: the Agent replies with this error instead of generating (seen live 2026-12-01). `errorAfterRows`: rows made before it. */
  errorOnSend: Record<number, string> = {};
  errorAfterRows = 0;
  /** Per send: positions whose row shows a different (rewritten) prompt. */
  rewriteOnSend: Record<number, Record<number, string>> = {};
  /** Per send: positions whose row is an error tile without an image. */
  failOnSend: Record<number, Record<number, string>> = {};
  /** Per send: positions that get a second, extra row with the same prompt. */
  duplicateOnSend: Record<number, number[]> = {};
  /** The Agent's closing text (completion hint). */
  doneText = (n: number): string => `I will generate ${n} separate images. All ${n} images have been generated and are ready for you.`;

  /** Observations */
  /** `refs`: image URLs attached to the message when it was sent (Flow then clears them, like the text). */
  sends: { at: number; prompts: string[]; text: string; refs: string[] }[] = [];
  /** Flow's "Add ingredients" picker and the attached-image chips. Results appear in it as assets. */
  readonly picker: FakeFlowPicker;
  focusTabCalls = 0;
  /** The tab is not visible (another tab in front / window minimised). */
  hidden = false;
  /** The keyboard focus is not in the page (side panel, another window). */
  unfocused = false;
  downloads: string[] = [];
  rowsAdded = 0;

  readonly env: PageEnv;
  private memory: Prepared | undefined;
  private kv = new Map<string, unknown>();
  private planned: Planned[] = [];
  private readySince: number | undefined;
  private seq = 0;
  private finishAt: number | undefined;
  private lastCount = 0;
  /** With virtualise(): every result row, newest first (only a window of them is in the page). */
  private allRows: Element[] | undefined;
  private renderVirtual: (() => void) | undefined;
  private finalText: string | undefined;

  /**
   * `layout`:
   *  - 'switch' (live 2026-11-30): a prompt box at the bottom with a "Flow Agent" switch; Agent mode adds "Agent settings";
   *  - 'panel' (live 2026-12-01): Flow Agent is a chat panel on the right with "Open session history" and "Agent settings"
   *    and the ONLY prompt box; there is no switch;
   *  - 'none': a prompt box without any Agent (Agent unavailable).
   */
  constructor(private readonly now: () => number, readonly layout: 'switch' | 'panel' | 'none' = 'switch') {
    const results = `
      <div class="cdk-virtual-scrollable page-container"><div class="scroller">
        <div class="batch-container"><img data-media-id="aaaaaaaa-old0-4000-8000-000000000000" src="https://flow.google.com/asb/old">
          <flow-batch-info><button aria-label="Download">download</button><flow-expandable-prompt>an older image</flow-expandable-prompt></flow-batch-info></div>
      </div></div>`;
    const box = (extra: string) => `
      <flow-prompt-box>
        <div role="textbox" contenteditable="true" aria-label="${NORMAL_LABEL}" class="ProseMirror"></div>
        ${PICKER_BOX_HTML}<button aria-label="Settings trigger"></button>${extra}
        <button aria-label="Start generation" disabled>arrow_forward</button>
      </flow-prompt-box>`;
    const chat = '<div class="agent-chat-panel"><div class="history"></div><div class="status"></div></div>';
    document.body.innerHTML = layout === 'panel'
      ? `${results}<div class="side-panel"><div class="panel-head"><span>Untitled session</span>
           <button aria-label="Open session history">chat</button><button aria-label="Agent settings">settings</button>
           <button aria-label="Close">right_panel_close</button></div>${chat}${box('')}</div>`
      : `${results}${chat}${box(layout === 'switch' ? '<button aria-label="Flow Agent" aria-pressed="false">spark</button>' : '')}`;
    this.markLoaded();
    this.picker = new FakeFlowPicker(document, () => [...document.querySelectorAll('.batch-container img[data-media-id]')]
      .map(i => ({ title: (i.closest('.batch-container')?.querySelector('flow-expandable-prompt')?.textContent ?? 'image').trim().slice(0, 30), src: i.getAttribute('src') ?? '' })));
    this.picker.install();
    document.querySelector<HTMLButtonElement>('button[aria-label="Flow Agent"]')
      ?.addEventListener('click', () => this.setAgentMode(!document.querySelector('flow-prompt-box button[aria-label="Agent settings"]')));
    document.addEventListener('click', e => {
      const b = (e.target as Element).closest?.('button[aria-label="Download"]');
      const id = b?.closest('.batch-container')?.querySelector('[data-media-id]')?.getAttribute('data-media-id');
      if (id) this.downloads.push(id);
    });
    this.env = {
      doc: document,
      href: () => `https://flow.google.com/project/${PROJECT}`,
      now: () => this.now(),
      sleep: async () => undefined,
      insertText: (el, text) => { el.textContent = (el.textContent ?? '') + text; this.paint(); },
      clearText: el => { el.textContent = ''; this.paint(); },
      memory: { get: () => this.memory, set: p => { this.memory = p; } },
      fetchBytes: async url => ({ buf: Uint8Array.from(atob(url.startsWith('blob:') ? JPEG_B64 : WEBP_B64), c => c.charCodeAt(0)).buffer, type: '' }),
      kv: { get: k => structuredClone(this.kv.get(k)), set: (k, v) => { if (v === undefined) this.kv.delete(k); else this.kv.set(k, structuredClone(v)); } },
      setFiles: (input, files) => { (input as HTMLInputElement & { fbqFiles?: File[] }).fbqFiles = files; },
      hidden: () => this.hidden,
      unfocused: () => this.unfocused,
    };
  }

  get editor(): HTMLElement { return document.querySelector<HTMLElement>('[role="textbox"][contenteditable="true"]')!; }
  get agentMode(): boolean { return !!document.querySelector('button[aria-label="Agent settings"]'); }
  /** Media ids in list order (newest first). */
  get rowIds(): string[] { return [...document.querySelectorAll('.batch-container [data-media-id]')].map(e => e.getAttribute('data-media-id') ?? ''); }
  get panelText(): string { return document.querySelector('.agent-chat-panel')?.textContent ?? ''; }
  /** The Agent posts a final message: it stays in the chat history; the progress line is cleared. */
  say(text: string): void {
    const p = document.createElement('p'); p.textContent = text;
    document.querySelector('.agent-chat-panel .history')!.append(p);
    this.setPanel('');
  }

  /**
   * Flow's results list is virtualised (Angular CDK, live 2026-12-03): only `size` rows near the scroll position are in the
   * page. Rows are ROW px high; setting the list's scrollTop renders the rows at that position.
   */
  virtualise(size: number): void {
    const ROW = 100;
    const sc = document.querySelector<HTMLElement>('.cdk-virtual-scrollable')!;
    const inner = sc.querySelector<HTMLElement>('.scroller')!;
    this.allRows = [...inner.querySelectorAll(':scope > .batch-container')];
    let top = 0;
    this.renderVirtual = () => {
      const all = this.allRows!;
      const first = Math.min(Math.floor(top / ROW), Math.max(0, all.length - size));
      inner.replaceChildren(...all.slice(first, first + size));
      this.markLoaded();
    };
    Object.defineProperty(sc, 'scrollTop', { get: () => top, set: (v: number) => { top = Math.max(0, v); this.renderVirtual!(); }, configurable: true });
    Object.defineProperty(sc, 'clientHeight', { get: () => size * ROW, configurable: true });
    Object.defineProperty(sc, 'scrollHeight', { get: () => this.allRows!.length * ROW, configurable: true });
    this.renderVirtual();
  }
  /** How far the results list is scrolled (virtualise() only). */
  get scrollTop(): number { return document.querySelector<HTMLElement>('.cdk-virtual-scrollable')!.scrollTop; }

  /** The page was reloaded: the box is empty again; per-tab memory (sessionStorage) survives. */
  reload(): void { this.editor.textContent = ''; this.paint(); }

  private setAgentMode(on: boolean): void {
    const box = document.querySelector('flow-prompt-box')!;
    const s = box.querySelector('button[aria-label="Agent settings"]');
    if (on && !s) { const b = document.createElement('button'); b.setAttribute('aria-label', 'Agent settings'); b.textContent = 'settings_2'; box.append(b); }
    if (!on) s?.remove();
    this.editor.setAttribute('aria-label', on ? 'Describe your goal' : NORMAL_LABEL);
  }

  private paint(): void {
    const gen = document.querySelector<HTMLButtonElement>('button[aria-label="Start generation"]')!;
    gen.disabled = (this.editor.textContent ?? '').trim() === '';
  }

  private markLoaded(): void {
    for (const img of document.querySelectorAll('img[data-media-id]')) {
      if (Object.getOwnPropertyDescriptor(img, 'naturalWidth')) continue;
      Object.defineProperty(img, 'complete', { value: true, configurable: true });
      Object.defineProperty(img, 'naturalWidth', { value: 1024, configurable: true });
    }
  }

  /** Advance the simulated user and Flow Agent to the current clock. */
  private sync(): void {
    const t = this.now();
    // the user
    if (agentWaiting(this.env) && this.agentMode) {
      this.readySince ??= t;
      if (this.userSendAfterMs !== false && t >= this.readySince + this.userSendAfterMs) {
        this.readySince = undefined;
        if (gateUserSubmit(this.env) === 'allow') this.agentTakes(t);
      }
    } else this.readySince = undefined;
    // the Agent's results
    const due = this.planned.filter(p => p.at <= t).sort((a, b) => a.at - b.at);
    this.planned = this.planned.filter(p => p.at > t);
    for (const p of due) {
      const scroller = document.querySelector('.scroller')!;
      const tmp = document.createElement('div');
      tmp.innerHTML = p.failText
        ? `<div class="batch-container"><flow-batch-info><flow-expandable-prompt><div><div><span>${p.prompt}</span></div></div></flow-expandable-prompt><div>${p.failText}</div></flow-batch-info></div>`
        : agentRowHtml(p.id, p.prompt);
      if (this.allRows) { this.allRows.unshift(tmp.firstElementChild!); this.renderVirtual!(); }
      else scroller.prepend(tmp.firstElementChild!);
      this.rowsAdded++;
    }
    this.markLoaded();
    if (this.finishAt !== undefined && t >= this.finishAt && !this.planned.length) {
      this.say(this.finalText ?? this.doneText(this.lastCount));
      this.finalText = undefined;
      this.finishAt = undefined;
    }
  }

  /** The progress line ("Thinking…", "Generating N images…"). */
  private setPanel(text: string): void { document.querySelector('.agent-chat-panel .status')!.textContent = text; }

  /** Flow Agent takes the instruction: parses the numbered prompts and schedules one result per prompt, out of order. */
  private agentTakes(t: number): void {
    const text = this.editor.textContent ?? '';
    const prompts = text.split('\n').map(l => /^(\d+)\. (.*)$/.exec(l)?.[2]).filter((x): x is string => !!x);
    const send = this.sends.length;
    this.sends.push({ at: t, prompts, text, refs: this.picker.chips });
    this.editor.textContent = '';
    this.picker.clearChips();
    this.paint();
    this.setPanel(`progress_activity Generating ${prompts.length} images…`);
    const n = prompts.length;
    prompts.forEach((prompt, i) => {
      const pos = i + 1;
      if (this.dropOnSend[send]?.includes(pos)) return;
      const at = t + this.generationMs + Math.round(((n - i) / Math.max(1, n)) * this.spreadMs);   // later prompts first
      const id = () => `${(++this.seq).toString(16).padStart(8, '0')}-agnt-4000-8000-${String(this.seq).padStart(12, '0')}`;
      const shown = this.rewriteOnSend[send]?.[pos] ?? prompt;
      const failText = this.failOnSend[send]?.[pos];
      this.planned.push({ at, prompt: shown, id: id(), ...(failText ? { failText } : {}) });
      if (this.duplicateOnSend[send]?.includes(pos)) this.planned.push({ at: at - 500, prompt: shown, id: id() });   // the extra copy arrives first
    });
    this.lastCount = n;
    this.finishAt = t + this.generationMs + this.spreadMs + 1000;
    const error = this.errorOnSend[send];
    if (error !== undefined) {
      // The Agent stops with an error: only the first `errorAfterRows` results (in arrival order) are made.
      this.planned = this.planned.sort((a, b) => a.at - b.at).slice(0, this.errorAfterRows);
      this.setPanel('progress_activity Thinking…');
      this.finalText = error;
      this.finishAt = (this.planned.at(-1)?.at ?? t) + 3_000;
    }
  }

  async findTab(project?: string): Promise<FlowTab | undefined> {
    if (!this.open || (project && project !== PROJECT)) return undefined;
    return { tabId: 9, project: PROJECT };
  }

  async send(_tabId: number, req: CsRequest, signal: AbortSignal): Promise<CsReply> {
    if (signal.aborted) throw new Error('aborted');
    if (!this.open) throw { code: 'NO_SESSION', message: 'tab closed' };
    this.sync();
    const r = await handle(this.env, req);
    this.sync();
    return r;
  }

  async captureDownload(_tabId: number, _mediaId: string, trigger: () => Promise<void>, signal: AbortSignal): Promise<BytesReply> {
    await trigger();
    if (signal.aborted) throw new Error('aborted');
    return { base64: JPEG_B64, mime: 'image/jpeg' };
  }

  async focusTab(): Promise<void> { this.focusTabCalls++; }
}
