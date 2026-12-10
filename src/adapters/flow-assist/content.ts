/**
 * Content script for https://flow.google.com/* (isolated world). Answers the service worker's requests with page.ts, and
 * notices when the USER presses Generate (or Enter) for the prompt the extension prepared, and blocks a duplicate or premature
 * press (one generation at a time). It only observes or blocks genuine input;
 * it never synthesises it.
 */
import { handle, gateUserSubmit, focusPrompt, refreshHint, editorFocused, SEL, findEditor, type PageEnv, type Prepared } from './page';
import { agentWaiting } from './agent';

/** Enter mode or a Flow Agent batch waiting to be sent: the prompt box should hold the caret. */
const wantsFocus = (): boolean => env.memory.get()?.mode === 'enter' || agentWaiting(env) !== undefined;
import { FLOW_MESSAGE, type FlowEnvelope } from './shared';

const KEY = 'fbq.prepared';

const env: PageEnv = {
  doc: document,
  href: () => location.href,
  now: () => Date.now(),
  sleep: ms => new Promise(r => setTimeout(r, ms)),
  insertText: (el, text) => { el.focus(); document.execCommand('insertText', false, text); },
  clearText: el => { el.focus(); document.execCommand('selectAll'); document.execCommand('delete'); },
  memory: {
    get: () => { try { const v = sessionStorage.getItem(KEY); return v ? (JSON.parse(v) as Prepared) : undefined; } catch { return undefined; } },
    set: p => { try { if (p) sessionStorage.setItem(KEY, JSON.stringify(p)); else sessionStorage.removeItem(KEY); } catch { /* storage blocked */ } },
  },
  fetchBytes: async url => {
    const r = await fetch(url, { credentials: 'include' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const blob = await r.blob();
    return { buf: await blob.arrayBuffer(), type: blob.type };
  },
  imageHash,
  userActive: () => (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation?.isActive ?? false,
  hidden: () => document.visibilityState !== 'visible',
  // window.focus() is a request the browser may ignore; what counts is what the document says afterwards.
  unfocused: () => { if (document.hasFocus()) return false; try { window.focus(); } catch { /* not allowed */ } return !document.hasFocus(); },
  kv: {
    get: key => { try { const v = sessionStorage.getItem(`fbq.${key}`); return v ? JSON.parse(v) : undefined; } catch { return undefined; } },
    set: (key, value) => { try { if (value === undefined) sessionStorage.removeItem(`fbq.${key}`); else sessionStorage.setItem(`fbq.${key}`, JSON.stringify(value)); } catch { /* storage blocked or full */ } },
  },
};

/**
 * dHash: 9×8 grayscale cells, one bit per "left cell brighter than right". Each cell is the AVERAGE of an 8×8 block of a
 * high-quality 72×64 resize: drawing a 1024 px image straight to 9×8 samples single pixels, and on flat doodle art (thin
 * black lines on plain fills) the 1024 px original and the 512 px preview then differed by 14–21 bits (live 2026-12-03).
 */
async function imageHash(buf: ArrayBuffer, type: string): Promise<string | undefined> {
  try {
    const W = 72, H = 64, B = 8;
    const bmp = await createImageBitmap(new Blob([buf], { type: type || 'image/jpeg' }), { resizeWidth: W, resizeHeight: H, resizeQuality: 'high' });
    const c = new OffscreenCanvas(W, H);
    const g = c.getContext('2d', { willReadFrequently: true });
    if (!g) return undefined;
    g.drawImage(bmp, 0, 0);
    bmp.close();
    const d = g.getImageData(0, 0, W, H).data;
    const lum = (cx: number, cy: number): number => {
      let s = 0;
      for (let y = cy * B; y < cy * B + B; y++) for (let x = cx * B; x < cx * B + B; x++) { const i = (y * W + x) * 4; s += 0.299 * (d[i] ?? 0) + 0.587 * (d[i + 1] ?? 0) + 0.114 * (d[i + 2] ?? 0); }
      return s / (B * B);
    };
    let hex = '';
    for (let y = 0; y < 8; y++) {
      let byte = 0;
      for (let x = 0; x < 8; x++) byte = (byte << 1) | (lum(x, y) > lum(x + 1, y) ? 1 : 0);
      hex += byte.toString(16).padStart(2, '0');
    }
    return hex;
  } catch {
    return undefined;   // undecodable ⇒ no verdict (the file is still checked for being Flow's own download blob)
  }
}

// A notice ("already sent", "still generating") is shown for a moment, then the hint returns to its normal state.
let noticeTimer: ReturnType<typeof setTimeout> | undefined;
function blockPress(ev: Event): void {
  ev.preventDefault();
  ev.stopImmediatePropagation();
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => refreshHint(env), 3000);
}

// Capture phase on the document: we see the user's press before Flow's own handlers (and before Flow clears the box), so a
// duplicate or premature press can be stopped. Only genuine (isTrusted) input is considered; nothing is ever dispatched.
document.addEventListener('click', ev => {
  if (!ev.isTrusted) return;
  const t = ev.target instanceof Element ? ev.target.closest(SEL.generate) : null;
  if (!t || (t as HTMLButtonElement).disabled) return;
  const v = gateUserSubmit(env);
  if (v !== 'allow' && v !== 'ignore') blockPress(ev);
}, true);

// Flow's prompt box: plain Enter = submit (like Generate), Shift+Enter = line break. Ctrl/Alt/Meta+Enter are not submit.
document.addEventListener('keydown', ev => {
  if (!ev.isTrusted || ev.key !== 'Enter' || ev.shiftKey || ev.ctrlKey || ev.altKey || ev.metaKey || ev.isComposing) return;
  const ed = findEditor(document);
  if (!ed || !(ev.target instanceof Node) || !ed.contains(ev.target)) return;
  const v = gateUserSubmit(env, { repeat: ev.repeat });
  if (v !== 'allow' && v !== 'ignore') blockPress(ev);
}, true);

// Focus loss: the hint shows whether Enter will reach the prompt box. Coming back to the tab puts the caret back in it, unless
// the user is in another field of the page.
const refocusIfIdle = (): void => {
  if (document.visibilityState !== 'visible' || !wantsFocus()) return;
  const a = document.activeElement;
  if (!a || a === document.body || a === document.documentElement || editorFocused(document)) focusPrompt(env);
  else refreshHint(env);
};
document.addEventListener('visibilitychange', refocusIfIdle);
window.addEventListener('focus', refocusIfIdle);
document.addEventListener('focusin', () => { if (wantsFocus()) refreshHint(env); }, true);
document.addEventListener('focusout', () => { setTimeout(() => { if (wantsFocus()) refreshHint(env); }, 0); }, true);

chrome.runtime.onMessage.addListener((m: unknown, _sender, reply: (r: unknown) => void) => {
  if (typeof m !== 'object' || m === null || (m as { type?: string }).type !== FLOW_MESSAGE) return false;
  void handle(env, (m as FlowEnvelope).req).then(reply);
  return true;
});
