// Build the unpacked extension into dist/: bundles (esbuild), static files, and generated icons (our own drawing).
// Usage: npm run build            → dist/ (load it at chrome://extensions → Load unpacked)
//        npm run build -- --zip   → also writes flow-batch-queue-<version>.zip next to dist/ (via PowerShell/tar)
import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'dist');
const dev = process.argv.includes('--dev');

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'icons'), { recursive: true });

await build({
  absWorkingDir: root,
  entryPoints: {
    'service-worker': 'src/background/service-worker.ts',
    offscreen: 'src/offscreen/offscreen.ts',
    sidepanel: 'src/sidepanel/main.tsx',
  },
  outdir: out,
  bundle: true,
  format: 'esm',
  target: 'chrome120',
  jsx: 'automatic',
  jsxImportSource: 'preact',
  minify: !dev,
  sourcemap: dev ? 'inline' : false,
  legalComments: 'none',
  logLevel: 'warning',
});

// Content scripts cannot be ES modules: the Google Flow page script is a classic IIFE bundle.
await build({
  absWorkingDir: root,
  entryPoints: { 'flow-content': 'src/adapters/flow-assist/content.ts' },
  outdir: out,
  bundle: true,
  format: 'iife',
  target: 'chrome120',
  minify: !dev,
  sourcemap: dev ? 'inline' : false,
  legalComments: 'none',
  logLevel: 'warning',
});

for (const f of ['sidepanel.html', 'offscreen.html', 'sidepanel.css']) cpSync(join(root, 'static', f), join(out, f));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const manifest = JSON.parse(readFileSync(join(root, 'static', 'manifest.json'), 'utf8'));
manifest.version = pkg.version;
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2));

// ── icons: a rounded square with three stacked "queue" bars ──
const CRC = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = buf => { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size) {
  const px = Buffer.alloc(size * size * 4);
  const r = size * 0.22;
  const inRounded = (x, y) => {
    const cx = Math.min(Math.max(x, r), size - r), cy = Math.min(Math.max(y, r), size - r);
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
  };
  const bars = [[0.22, 0.30, 0.78], [0.22, 0.47, 0.64], [0.22, 0.64, 0.50]]; // x0, y, x1 (fractions)
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const i = (y * size + x) * 4;
    const sx = x + 0.5, sy = y + 0.5;
    if (!inRounded(sx, sy)) continue;
    let [R, G, B] = [47, 93, 80];
    for (const [x0, by, x1] of bars) {
      const h = size * 0.1;
      if (sx >= x0 * size && sx <= x1 * size && sy >= by * size && sy <= by * size + h) [R, G, B] = [246, 245, 242];
    }
    px[i] = R; px[i + 1] = G; px[i + 2] = B; px[i + 3] = 255;
  }
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) { raw[y * (size * 4 + 1)] = 0; px.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4); }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
for (const s of [16, 32, 48, 128]) writeFileSync(join(out, 'icons', `icon${s}.png`), png(s));

if (process.argv.includes('--zip')) {
  const zip = join(root, `flow-batch-queue-${pkg.version}.zip`);
  rmSync(zip, { force: true });
  execFileSync('tar', ['-a', '-c', '-f', zip, '-C', out, '.'], { stdio: 'inherit' });
  console.log(`packed ${zip}`);
}
console.log(`built ${out} (v${pkg.version}${dev ? ', dev' : ''})`);
