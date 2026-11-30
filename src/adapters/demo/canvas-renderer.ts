/** OffscreenCanvas renderer for the DemoAdapter (available in the service worker). Draws a card with the prompt text. */
import type { DemoRenderer } from './demo-adapter';

function sizeFor(aspect: string): [number, number] {
  const [w, h] = aspect.split(':').map(Number);
  if (!w || !h) return [768, 768];
  const scale = 768 / Math.max(w, h);
  return [Math.round(w * scale), Math.round(h * scale)];
}

function wrap(ctx: OffscreenCanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = '';
  for (const w of words) {
    const t = line ? `${line} ${w}` : w;
    if (ctx.measureText(t).width > maxWidth && line) { lines.push(line); line = w; } else line = t;
    if (lines.length >= 8) break;
  }
  if (line && lines.length < 8) lines.push(line);
  return lines;
}

export const canvasRenderer: DemoRenderer = {
  async render({ text, seed, kind, aspect, refs }) {
    const [W, H] = sizeFor(aspect);
    const c = new OffscreenCanvas(W, H);
    const ctx = c.getContext('2d') as OffscreenCanvasRenderingContext2D;
    const hue = seed % 360;
    const g = ctx.createLinearGradient(0, 0, W, H);
    g.addColorStop(0, `hsl(${hue} 70% 55%)`);
    g.addColorStop(1, `hsl(${(hue + 70) % 360} 65% 30%)`);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);
    // a few deterministic shapes
    let s = seed;
    const rnd = (): number => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2 ** 32; };
    for (let i = 0; i < 7; i++) {
      ctx.globalAlpha = 0.18 + rnd() * 0.2;
      ctx.fillStyle = `hsl(${(hue + rnd() * 120) % 360} 80% ${40 + rnd() * 40}%)`;
      ctx.beginPath();
      ctx.arc(rnd() * W, rnd() * H, 40 + rnd() * Math.min(W, H) * 0.35, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    ctx.fillStyle = 'rgba(0,0,0,0.35)';
    ctx.fillRect(0, H - Math.round(H * 0.42), W, Math.round(H * 0.42));
    ctx.fillStyle = '#fff';
    ctx.font = `600 ${Math.round(W / 26)}px system-ui, sans-serif`;
    const lines = wrap(ctx, text || '(empty prompt)', W - 64);
    lines.forEach((l, i) => ctx.fillText(l, 32, H - Math.round(H * 0.42) + 48 + i * Math.round(W / 20)));
    ctx.font = `700 ${Math.round(W / 40)}px system-ui, sans-serif`;
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    const tag = `DEMO ${kind === 'video' ? 'VIDEO STORYBOARD' : 'IMAGE'}${refs ? ` · ${refs} ref${refs > 1 ? 's' : ''}` : ''}`;
    ctx.fillText(tag, 32, 48);
    return c.convertToBlob({ type: 'image/png' });
  },
};
