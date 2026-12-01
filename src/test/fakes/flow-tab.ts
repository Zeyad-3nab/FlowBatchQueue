/**
 * FakeFlowTab: a FlowBridge over a simulated Google Flow project tab, driven by the harness clock. It models what the spike
 * observed: one prompt box; Flow generates only after the USER presses Generate (simulated here by `userClickAfterMs`);
 * results appear as rows with media ids; Flow's Download button yields the original JPEG. Everything is evaluated lazily
 * from the clock on each call, so worker restarts in the harness do not disturb the "page".
 */
import type { FlowBridge, FlowTab } from '../../adapters/flow-assist/adapter';
import {
  normalizePrompt, mediaKey,
  type BytesReply, type CsReply, type CsRequest, type PingReply, type PrepareReply, type StatusReply,
} from '../../adapters/flow-assist/shared';

export const JPEG_B64 = btoa(String.fromCharCode(0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1));
export const WEBP_B64 = btoa('RIFF\u0000\u0000\u0000\u0000WEBPVP8 ');

interface Row { id: string; prompt: string; model: string; aspect: string; readyAt: number; failed?: string }

export class FakeFlowTab implements FlowBridge {
  open = true;
  project = '0b1c2d3e-0000-4000-8000-000000000001';
  overlay: string | undefined;
  /** When the simulated user presses Generate after a prompt was prepared; false = never. */
  userClickAfterMs: number | false = 4_000;
  generationMs = 15_000;
  failNext: string | undefined;
  captureFails = false;
  previewFails = false;
  /** Throw from `prepare` AFTER doing the work, once (simulates a lost reply). */
  loseNextPrepareReply = false;
  /** Flow changed its layout: `ping` reports these essential controls as missing and the tab as not ready. */
  uiMissing: string[] | undefined;

  box = '';
  mine: { prompt: string; at: number; clickedAt?: number } | undefined;
  rows: Row[] = [{ id: 'aaaaaaaa-old-0000-0000-000000000000', prompt: 'an older image', model: 'Nano Banana 2.1', aspect: '16:9', readyAt: 0 }];
  settings = { model: 'Nano Banana Pro', aspect: '16:9', count: 'x2' };

  prepareCalls = 0;
  clearCalls = 0;
  downloads = 0;
  /** Prompts actually sent to Flow (one per user Generate press). */
  generations: { prompt: string; model: string; aspect: string; at: number }[] = [];
  /** Times a prepared prompt of ANOTHER job, still waiting for the user, was replaced (must stay 0: one job at a time). */
  overwrittenWaiting = 0;
  /** Single-keystroke mode: times the tab was brought to the front / the prompt box focused, and modes asked for. */
  focusTabCalls = 0;
  focusCalls = 0;
  modes: (string | undefined)[] = [];
  /** Generations started while an earlier one was still running (must stay 0). */
  overlapping = 0;
  /** Session checks (`connect` → findTab + ping) and every findTab call (any Flow operation). */
  pings = 0;
  findTabCalls = 0;
  private seq = 0;

  constructor(private readonly now: () => number) {}

  /** Advance the simulated user and Flow to the current clock. */
  private sync(): void {
    const t = this.now();
    const m = this.mine;
    if (m && !m.clickedAt && this.userClickAfterMs !== false && this.box === m.prompt && t >= m.at + this.userClickAfterMs) {
      m.clickedAt = m.at + this.userClickAfterMs;
      if (this.rows.some(r => !r.failed && r.readyAt > m.at + (this.userClickAfterMs as number))) this.overlapping++;
      const id = `${(++this.seq).toString(16).padStart(8, '0')}-feed-4000-8000-${String(this.seq).padStart(12, '0')}`;
      const row: Row = { id, prompt: m.prompt, model: this.settings.model, aspect: this.settings.aspect, readyAt: m.clickedAt + this.generationMs };
      if (this.failNext) { row.failed = this.failNext; this.failNext = undefined; }
      this.rows.unshift(row);
      this.generations.push({ prompt: m.prompt, model: this.settings.model, aspect: this.settings.aspect, at: m.clickedAt });
      this.box = '';
    }
  }

  /** The page was reloaded: the prompt box is empty again, per-tab memory survives (sessionStorage). */
  reload(): void { this.sync(); this.box = ''; }

  async focusTab(tabId: number): Promise<void> { void tabId; this.focusTabCalls++; }

  async findTab(project?: string): Promise<FlowTab | undefined> {
    this.findTabCalls++;
    if (!this.open || (project && project !== this.project)) return undefined;
    return { tabId: 7, project: this.project };
  }

  async send(_tabId: number, req: CsRequest, signal: AbortSignal): Promise<CsReply> {
    if (signal.aborted) throw new Error('aborted');
    if (!this.open) throw { code: 'NO_SESSION', message: 'tab closed' };
    this.sync();
    const ok = <T>(data: T): CsReply => ({ ok: true, data });
    switch (req.op) {
      case 'ping': {
        this.pings++;
        if (this.uiMissing) return ok<PingReply>({ project: this.project, ready: false, busy: false, missing: this.uiMissing });
        const busy = this.box !== '' && !(this.mine && this.mine.prompt === this.box && !this.mine.clickedAt);
        return ok<PingReply>({ project: this.project, ready: true, ...(this.overlay ? { overlay: this.overlay } : {}), busy });
      }
      case 'prepare': {
        this.prepareCalls++;
        if (this.overlay) return { ok: false, code: 'NO_SESSION', message: `Close the dialog in Flow first ("${this.overlay}").` };
        const want = normalizePrompt(req.prompt);
        if (this.box !== '' && this.box !== want) {
          const leftover = this.mine && this.mine.prompt === this.box && !this.mine.clickedAt;
          if (!leftover) return { ok: false, code: 'BUSY', message: 'prompt box in use' };
          this.overwrittenWaiting++;
        }
        this.modes.push(req.mode);
        this.settings = { model: req.modelLabel, aspect: req.aspect, count: 'x1' };
        const before = this.rows.map(r => r.id);
        this.box = want;
        this.mine = { prompt: want, at: this.now() };
        if (this.loseNextPrepareReply) { this.loseNextPrepareReply = false; throw new Error('message port closed before a response was received'); }
        return ok<PrepareReply>({ project: this.project, before, preparedAt: this.mine.at });
      }
      case 'status': {
        const want = normalizePrompt(req.prompt);
        const before = new Set(req.before.map(mediaKey));
        for (const r of this.rows) {
          if (r.prompt !== want || before.has(mediaKey(r.id))) continue;
          if (r.failed) return ok<StatusReply>({ state: 'failed', message: r.failed });
          return ok<StatusReply>(this.now() >= r.readyAt ? { state: 'done', mediaIds: [r.id] } : { state: 'generating', since: r.readyAt - this.generationMs });
        }
        if (this.mine?.prompt === want && this.mine.clickedAt) return ok<StatusReply>({ state: 'generating', since: this.mine.clickedAt });
        return ok<StatusReply>(this.box === want ? { state: 'waiting_user' } : { state: 'lost' });
      }
      case 'clear': {
        this.clearCalls++;
        const want = normalizePrompt(req.prompt);
        if (this.mine?.prompt === want && this.mine.clickedAt) return { ok: false, code: 'REFUSED', message: 'already submitted' };
        if (this.box === want) this.box = '';
        if (this.mine?.prompt === want) this.mine = undefined;
        return ok({ cleared: true });
      }
      case 'download': {
        if (!this.rows.some(r => r.id === req.mediaId)) return { ok: false, code: 'NOT_FOUND', message: 'not visible' };
        this.downloads++;
        return ok({ clicked: true });
      }
      case 'focus':
        this.focusCalls++;
        return ok({ focused: !!this.mine && !this.mine.clickedAt && this.box === this.mine.prompt });
      case 'preview':
        if (this.previewFails) return { ok: false, code: 'NOT_FOUND', message: 'no preview' };
        return ok<BytesReply>({ base64: WEBP_B64, mime: 'image/webp' });
      case 'fetchBlob':
        return { ok: false, code: 'REFUSED', message: 'not used by the fake' };
      default:
        return { ok: false, code: 'REFUSED', message: `${req.op} is not modelled by FakeFlowTab (Flow Agent batches: see flow-agent-page.ts)` };
    }
  }

  async captureDownload(tabId: number, mediaId: string, trigger: () => Promise<void>, signal: AbortSignal): Promise<BytesReply> {
    await trigger();
    if (signal.aborted) throw new Error('aborted');
    if (this.captureFails) throw new Error('Flow did not start a download');
    void tabId; void mediaId;
    return { base64: JPEG_B64, mime: 'image/jpeg' };
  }
}
