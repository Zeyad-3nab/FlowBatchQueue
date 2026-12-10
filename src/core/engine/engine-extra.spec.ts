import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { EngineRunner } from '../../test/engine-runner';
import { Script } from '../../adapters/mock/script';
import { analyze } from '../prompt/validate';
import { buildQueueState } from './build';
import { defaultBatchConfig } from './defaults';
import { emptyReferenceSelection } from '../prompt/validate';
import type { AssetId, AssetRef, BatchId } from '../types';

const make = (prompts: string, o: Partial<Parameters<typeof EngineRunner.create>[0]> = {}) =>
  EngineRunner.create({ prompts, scheduling: { maxConcurrent: 1, minStaggerMs: 0 }, ...o });
const keys = (r: EngineRunner) => r.submitCalls.map(c => r.state.jobs[c.jobId]!.key);

describe('remaining acceptance items at engine level', () => {
  it('AT-REF-12 library changes after batch creation do not alter existing bindings (snapshot)', () => {
    const lib: AssetRef[] = [{ id: 'a1' as AssetId, mediaRef: 'mock://asset/1', displayName: 'logo', normalizedNames: ['logo'], createdAt: 1, kind: 'image' }];
    const cfg = defaultBatchConfig();
    const an = analyze('draw @logo', { kind: 'image', references: emptyReferenceSelection(), maxReferencesPerJob: 5, assets: lib });
    const ctx = { now: 1, rng: () => 0.5, newId: (k: string) => `${k}_1`, adapter: { submitIsIdempotent: false, supportsAbort: true } };
    const st = buildQueueState({ batchId: 'b' as BatchId, config: cfg, folder: 'f', prompts: an.prompts, resolved: an.resolved, assets: lib }, ctx);
    const before = JSON.stringify(st.jobs);
    lib.push({ id: 'a2' as AssetId, mediaRef: 'mock://asset/2', displayName: 'logo', normalizedNames: ['logo'], createdAt: 99, kind: 'image' });   // newer asset with the same name
    lib[0]!.mediaRef = 'mock://asset/CHANGED';
    expect(JSON.stringify(st.jobs)).toBe(before);
    expect(st.batch.assets).toHaveLength(1);
    expect(st.batch.assets[0]!.mediaRef).toBe('mock://asset/1');           // the batch holds its own copy of the snapshot
    expect(Object.values(st.jobs)[0]!.request.references).toEqual([{ role: 'reference', name: 'logo', origin: 'tag', source: { type: 'asset', assetId: 'a1' } }]);
  });

  it('AT-DEP-08 producer cancelled by Stop → dependents cancelled; Resume restarts them in order', async () => {
    const r = make('a #a\n\nb @a\n\nc', { script: new Script().latency({}, 20_000), scheduling: { maxConcurrent: 2, minStaggerMs: 0 } });
    r.start();
    await r.advance(7000);
    r.dispatch({ type: 'UserStop' });
    await r.advance(100);
    expect(r.statuses()).toEqual({ p0v1: 'cancelled', p1v1: 'cancelled', p2v1: 'cancelled' });
    const submitsBefore = r.submitCalls.length;
    r.dispatch({ type: 'UserResume' });
    r.dispatch({ type: 'Tick' });
    await r.runToRest();
    expect(r.state.batch.outcome).toBe('success');
    const after = r.submitCalls.slice(submitsBefore).map(c => r.state.jobs[c.jobId]!.key);
    expect(after.indexOf('p0v1')).toBeLessThan(after.indexOf('p1v1'));
  });

  it('AT-CONC-05 capacity is shared across dependency-gated jobs: a gated job never starves ready jobs', async () => {
    const r = make('x @y\n\ny #y\n\nz');
    r.start();
    await r.runToRest();
    expect(keys(r)).toEqual(['p1v1', 'p0v1', 'p2v1']);    // y first (x is gated), then x (lower index) before z
  });

  it('AT-IDEM-07 fail → manual retry → fail → manual retry produces keys s1, s2, s3', async () => {
    const r = make('a', { retry: { maxAttempts: 1 }, script: new Script().rejectBeforeSend({ key: 'p0v1' }, 'INVALID_REQUEST') });
    r.start();
    await r.runToRest();
    for (let i = 0; i < 2; i++) {
      r.dispatch({ type: 'UserRetryJob', jobId: r.job('p0v1').id });
      r.dispatch({ type: 'Tick' });
      await r.runToRest();
    }
    expect(r.submitCalls.map(c => c.key)).toEqual(['batch_test:p0v1:s1', 'batch_test:p0v1:s2', 'batch_test:p0v1:s3']);
    expect(r.job('p0v1').manualRetries).toBe(2);
  });

  it('AT-IDEM-03 regression: with the old formula the first attempt after a manual retry would equal "…:1"; it must not', async () => {
    const r = make('a', { retry: { maxAttempts: 1 }, script: new Script().rejectBeforeSend({ key: 'p0v1' }, 'INVALID_REQUEST') });
    r.start();
    await r.runToRest();
    const first = r.job('p0v1').idempotencyKey;
    r.dispatch({ type: 'UserRetryJob', jobId: r.job('p0v1').id });
    expect(r.job('p0v1').attempts).toBe(0);                                         // attempts reset …
    r.dispatch({ type: 'Tick' });
    expect(r.job('p0v1').idempotencyKey).not.toBe(first);                           // … but the key never repeats
    expect(r.job('p0v1').submissionSeq).toBe(2);
  });

  it('batch outcome: success / partial / failed', async () => {
    const ok = make('a'); ok.start(); await ok.runToRest();
    expect(ok.state.batch.outcome).toBe('success');
    const none = make('a\n\nb', { script: new Script().rejectBeforeSend({}, 'INVALID_REQUEST') }); none.start(); await none.runToRest();
    expect(none.state.batch).toMatchObject({ status: 'completed', outcome: 'failed' });
  });

  it('pause is user-level: AUTH requeue during a user pause does not override it', async () => {
    const r = make('a', { script: new Script().failOn({ key: 'p0v1' }, 1, 'AUTH_EXPIRED') });
    r.start();
    r.dispatch({ type: 'UserPause' });
    await r.advance(1000);
    expect(r.state.batch.status).toBe('paused');
    expect(r.job('p0v1')).toMatchObject({ status: 'pending', attempts: 0, keyReuse: false });
    expect(r.state.batch.pauseReason).toBeUndefined();
  });
});

describe('AT-CFG-04 mock adapter only; no network client in the source tree', () => {
  const root = join(process.cwd(), 'src');
  const files: string[] = [];
  const walk = (d: string): void => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else if (/\.tsx?$/.test(p) && !p.endsWith('.spec.ts')) files.push(p); } };
  walk(root);

  // 2026-11-21: the owner asked for a loadable extension before G1; the offline DemoAdapter (local drawing, no I/O) ships in it.
  // Later the same day the owner chose G1 Route B/C: Google Flow ASSISTED mode (docs/g1-route-b-spike.md). It drives only
  // Flow's visible page in the user's tab; the user presses Generate. The checks below pin that route to exactly that.
  it('only the mock, demo, Flow-assisted and routing adapters implement FlowAdapter', () => {
    const impl = files.filter(f => /\bimplements\s+FlowAdapter\b/.test(readFileSync(f, 'utf8'))).map(f => relative(root, f).replace(/\\/g, '/')).sort();
    expect(impl).toEqual(['adapters/demo/demo-adapter.ts', 'adapters/flow-assist/adapter.ts', 'adapters/mock/adapter.ts', 'adapters/router.ts']);
  });

  it('the manifest grants host access to flow.google.com only, via one content script, without scripting/tabs/debugger', () => {
    const m = JSON.parse(readFileSync(join(process.cwd(), 'static', 'manifest.json'), 'utf8')) as Record<string, unknown>;
    expect(m.host_permissions).toEqual(['https://flow.google.com/*']);
    expect(m.optional_host_permissions).toBeUndefined();
    expect(m.content_scripts).toEqual([{ matches: ['https://flow.google.com/*'], js: ['flow-content.js'], run_at: 'document_idle' }]);
    for (const p of ['scripting', 'tabs', 'debugger', 'webRequest', 'cookies', 'identity']) expect(m.permissions).not.toContain(p);
  });

  it('network reads exist only in the Flow content script (same-origin page blobs and previews)', () => {
    const banned = /\b(fetch\s*\(|XMLHttpRequest|new\s+WebSocket|new\s+EventSource|sendBeacon|importScripts)\b/;
    const hits = files.filter(f => !f.includes(`${join('src', 'test')}`) && banned.test(readFileSync(f, 'utf8'))).map(f => relative(root, f).replace(/\\/g, '/'));
    expect(hits).toEqual(['adapters/flow-assist/content.ts']);
  });

  it('no source touches reCAPTCHA, Flow private endpoints, page tokens or synthetic trusted input', () => {
    const banned = /grecaptcha|recaptcha|batchexecute|WIZ_global_data|aisandbox|googleapis\.com|chrome\.debugger|Input\.dispatch|__tatRealExecute|extension_hijack/i;
    const hits = files.filter(f => banned.test(readFileSync(f, 'utf8'))).map(f => relative(root, f));
    expect(hits).toEqual([]);
  });

  it('the Flow page code never clicks Generate / the Agent send arrow, and never synthesises key or mouse events (the user does)', () => {
    for (const f of ['page.ts', 'agent.ts', 'content.ts', 'ui.ts']) {
      const src = readFileSync(join(root, 'adapters', 'flow-assist', f), 'utf8');
      expect(src, f).not.toMatch(/SEL\.generate\)?[^;\n]*\.click\(/);
      expect(src, f).not.toMatch(/['"]generate['"]\)?[^;\n]*\.click\(/);       // ui.ts lookups: query(doc, 'generate')…click(
      expect(src, f).not.toMatch(/\bgen\??\.click\(/);                          // the Generate element held in a variable
      expect(src, f).not.toMatch(/Start generation"\][^;\n]*\.click\(/);
      expect(src, f).not.toMatch(/dispatchEvent\(|new (Keyboard|Mouse|Pointer|Input)Event\(/);
    }
  });

  it('reference images (ingredients.ts): no Generate/send click; the only synthetic events are the search box\'s and file input\'s input/change and Escape to close the picker', () => {
    const src = readFileSync(join(root, 'adapters', 'flow-assist', 'ingredients.ts'), 'utf8');
    expect(src).not.toMatch(/['"]generate['"]\)?[^;\n]*\.click\(|\bgen\??\.click\(|Start generation"\][^;\n]*\.click\(|SEL\.generate/);
    expect(src).not.toMatch(/new (Mouse|Pointer|Input|Touch|Drag)Event\(/);
    const events = [...src.matchAll(/new (\w*Event)\(\s*'([^']+)'/g)].map(m => `${m[1]}:${m[2]}`);
    expect(new Set(events)).toEqual(new Set(['KeyboardEvent:keydown', 'Event:input', 'Event:change']));
    expect([...src.matchAll(/key: '([^']+)'/g)].map(m => m[1])).toEqual(['Escape']);
  });

  it('src/core imports nothing from adapters, ports, or the test tree (layering)', () => {
    const bad = files.filter(f => f.includes(join('src', 'core')) && /from\s+'\.\.\/\.\.\/(adapters|ports|test)\//.test(readFileSync(f, 'utf8')));
    expect(bad.map(f => relative(root, f))).toEqual([]);
  });
});
