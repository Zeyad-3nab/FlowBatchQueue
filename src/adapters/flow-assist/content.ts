/**
 * Content script for https://flow.google.com/* (isolated world). Answers the service worker's requests with page.ts, and
 * notices when the USER presses Generate (or Enter) for the prompt the extension prepared. It only observes that click;
 * it never synthesises it.
 */
import { handle, recordUserSubmit, SEL, findEditor, type PageEnv, type Prepared } from './page';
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
};

// Capture phase: we see the user's click before Flow clears the prompt box.
document.addEventListener('click', ev => {
  if (!ev.isTrusted) return;
  const t = ev.target instanceof Element ? ev.target.closest(SEL.generate) : null;
  if (t && !(t as HTMLButtonElement).disabled) recordUserSubmit(env);
}, true);

document.addEventListener('keydown', ev => {
  if (!ev.isTrusted || ev.key !== 'Enter' || ev.shiftKey || ev.isComposing) return;
  const ed = findEditor(document);
  if (ed && ev.target instanceof Node && ed.contains(ev.target)) recordUserSubmit(env);
}, true);

chrome.runtime.onMessage.addListener((m: unknown, _sender, reply: (r: unknown) => void) => {
  if (typeof m !== 'object' || m === null || (m as { type?: string }).type !== FLOW_MESSAGE) return false;
  void handle(env, (m as FlowEnvelope).req).then(reply);
  return true;
});
