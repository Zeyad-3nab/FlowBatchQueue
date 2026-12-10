/**
 * Side panel (Preact). One scrolling page: top bar (mode, history, settings) → Flow status → model/settings cards →
 * prompts → queue, with Start / Pause / Stop pinned at the bottom; History, Settings and image previews open as overlays.
 * Read-mostly: state comes from IndexedDB, every change goes through a worker command.
 */
import { useEffect, useMemo, useState } from 'preact/hooks';
import type { ComponentChildren, JSX } from 'preact';
import { t, ago } from '../i18n/t';
import {
  loadBatchDetail, loadBatches, loadHealth, loadHistory, loadSettings, saveFromPanel, send, store, useAsync, useBlobUrls, useChangeTick,
} from './api';
import { analyze, emptyReferenceSelection } from '../core/prompt/validate';
import { demoCapabilities } from '../adapters/demo/demo-adapter';
import {
  AGENT_BATCH_DEFAULT, BAD_NAME_CHARS, nameFromFile, refTag, FLOW_ASPECTS, FLOW_MAX_REFS, FLOW_MODELS, UPLOAD_MAX_BYTES, UPLOAD_TYPES, bytesToBase64,
} from '../adapters/flow-assist/shared';
import { flowNamedAssets } from '../adapters/flow-assist/named-assets';
import type { Batch, BatchId, Diagnostic, DownloadTask, HistoryRecord, Job, Settings } from '../core/types';
import type { CommandArgs, CommandName, ConfigOverrides, Reply } from '../shared/protocol';
import type { SpeedPreset } from '../core/engine/defaults';

function readPref<T>(key: string, fallback: T): T {
  try { const v = localStorage.getItem(key); return v === null ? fallback : (JSON.parse(v) as T); } catch { return fallback; }
}
function writePref(key: string, v: unknown): void { try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* private mode */ } }

const ACTIVE: Batch['status'][] = ['created', 'running', 'stopping', 'paused', 'paused_system'];
const isRunning = (b: Batch | undefined): boolean => !!b && (b.status === 'running' || b.status === 'stopping');

// ───────────── small building blocks ─────────────

function useCommand(): { run: <N extends CommandName>(n: N, a: CommandArgs[N]) => Promise<Reply>; busy: boolean; error: string | undefined } {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  return {
    busy, error,
    run: async (n, a) => {
      setBusy(true); setError(undefined);
      const r = await send(n, a);
      setBusy(false);
      // Errors found only by the service worker (e.g. a reference image missing in Flow) carry their reasons as diagnostics.
      if (!r.ok) setError([r.error.message, ...(r.error.diagnostics ?? []).filter(x => x.severity === 'error').slice(0, 5).map(x => x.message)].join(' '));
      return r;
    },
  };
}

const ICONS = {
  gear: 'M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Zm7.4-2.2.1-1.3-.1-1.3 2-1.6-2-3.4-2.4 1a7.6 7.6 0 0 0-2.2-1.3L14.5 2h-5l-.4 2.6a7.6 7.6 0 0 0-2.2 1.3l-2.4-1-2 3.4 2 1.6-.1 1.3.1 1.3-2 1.6 2 3.4 2.4-1c.7.5 1.4 1 2.2 1.3l.4 2.6h5l.4-2.6c.8-.3 1.5-.8 2.2-1.3l2.4 1 2-3.4-2-1.6Z',
  history: 'M3 12a9 9 0 1 0 3-6.7M3 4v4h4M12 7v5l3 2',
  play: 'M7 5v14l11-7L7 5Z',
  pause: 'M8 5v14M16 5v14',
  stop: 'M6 6h12v12H6z',
  retry: 'M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7',
  upload: 'M12 16V4m0 0-4 4m4-4 4 4M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3',
  close: 'M6 6l12 12M18 6 6 18',
  zip: 'M12 3v12m0 0-4-4m4 4 4-4M5 21h14',
  clear: 'M4 7h16M9 7V4h6v3m-8 0 1 13h8l1-13',
  check: 'M5 12l5 5 9-10',
} as const;

function Icon({ name, size = 16 }: { name: keyof typeof ICONS; size?: number }) {
  const filled = name === 'play' || name === 'stop';
  return (
    <svg class="ic" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true"
      fill={filled ? 'currentColor' : 'none'} stroke={filled ? 'none' : 'currentColor'} stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d={ICONS[name]} />
    </svg>
  );
}

function IconButton({ icon, label, onClick, disabled }: { icon: keyof typeof ICONS; label: string; onClick: () => void; disabled?: boolean }) {
  return <button type="button" class="icon-btn" title={label} aria-label={label} disabled={disabled} onClick={onClick}><Icon name={icon} /></button>;
}

function Chip({ tone, children }: { tone: string; children: ComponentChildren }) {
  return <span class={`chip chip-${tone}`}>{children}</span>;
}

function statusTone(s: Batch['status'] | Job['status']): string {
  switch (s) {
    case 'running': case 'stopping': return 'run';
    case 'completed': case 'succeeded': return 'ok';
    case 'failed': case 'blocked_dependency': return 'bad';
    case 'paused': case 'paused_system': case 'indeterminate': return 'warn';
    default: return 'idle';
  }
}

function Card({ title, aside, children }: { title: string; aside?: ComponentChildren; children: ComponentChildren }) {
  return (
    <section class="card">
      <div class="card-head"><h2>{title}</h2>{aside && <div class="card-aside">{aside}</div>}</div>
      {children}
    </section>
  );
}

/** A row of selectable chips (radio group). */
function Chips<V extends string | number>({ label, value, options, onChange, disabled }: {
  label?: string; value: V; options: [V, string][]; onChange: (v: V) => void; disabled?: boolean;
}) {
  return (
    <div class="field">
      {label && <span class="field-label">{label}</span>}
      <div class="chips" role="radiogroup" aria-label={label}>
        {options.map(([v, text]) => (
          <button type="button" role="radio" aria-checked={value === v} class={`chip-opt ${value === v ? 'on' : ''}`} disabled={disabled} onClick={() => onChange(v)}>{text}</button>
        ))}
      </div>
    </div>
  );
}

function ErrorLine({ msg }: { msg: string | undefined }) {
  return msg ? <p class="error" role="alert">{t('error.generic', { message: msg })}</p> : null;
}

function Overlay({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ComponentChildren; wide?: boolean }) {
  useEffect(() => {
    const k = (e: KeyboardEvent): void => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <div class="overlay" role="presentation" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div class={`sheet ${wide ? 'sheet-wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <div class="sheet-head"><h2>{title}</h2><IconButton icon="close" label={t('common.close')} onClick={onClose} /></div>
        <div class="sheet-body">{children}</div>
      </div>
    </div>
  );
}

function Lightbox({ url, onClose }: { url: string; onClose: () => void }) {
  useEffect(() => {
    const k = (e: KeyboardEvent): void => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  return <div class="lightbox" role="dialog" aria-modal="true" aria-label={t('job.preview')} onClick={onClose}><img src={url} alt="" /></div>;
}

// ───────────── draft (generation settings + prompt text) ─────────────

const DEMO_ASPECTS = ['1:1', '16:9', '9:16', '4:3', '3:4'];

interface Draft {
  text: string; kind: 'image' | 'video'; aspect: string; variants: number; speed: SpeedPreset; naming: 'seq' | 'seq-slug' | 'name-first';
  videoMode: 'text' | 'start' | 'start_end' | 'reference'; duration: number;
  /** A Google Flow model id (assisted mode) or 'demo' (offline drawing). */
  generator: string;
  /** Google Flow: words added before / after every prompt (e.g. a shared style). */
  stylePrefix: string; styleSuffix: string;
  /** Google Flow: 'original' = never save the WebP preview instead of the original file. */
  quality: 'best' | 'original';
  /** Google Flow: 'enter' = bring the Flow tab forward with the caret in the prompt box (press Enter); 'button' = press Generate. */
  submitKey: 'enter' | 'button' | 'agent';
  /** Google Flow Agent batches: prompts per Agent instruction (one send press each). */
  agentBatchSize: number;
}

const DRAFT_DEFAULTS: Draft = {
  text: '', kind: 'image', aspect: '1:1', variants: 1, speed: 'balanced', naming: 'seq', videoMode: 'text', duration: 8, generator: FLOW_MODELS[0]?.id ?? 'demo',
  stylePrefix: '', styleSuffix: '', quality: 'best', submitKey: 'enter', agentBatchSize: AGENT_BATCH_DEFAULT,
};

/** Effective generation choices: videos only exist on the demo generator. */
function effective(d: Draft): { flow: boolean; kind: Draft['kind']; aspects: readonly string[]; aspect: string } {
  const flow = d.kind === 'image' && d.generator !== 'demo';
  const aspects: readonly string[] = flow ? FLOW_ASPECTS : DEMO_ASPECTS;
  return { flow, kind: d.kind, aspects, aspect: aspects.includes(d.aspect) ? d.aspect : '1:1' };
}

function configOf(d: Draft): ConfigOverrides {
  const e = effective(d);
  return {
    kind: e.kind, aspect: e.aspect, variantsPerPrompt: d.variants, speed: d.speed,
    model: e.flow ? d.generator : e.kind === 'video' ? 'demo-video' : 'demo-image',
    download: { namingTemplate: d.naming },
    ...(e.kind === 'video' ? { video: { mode: d.videoMode, durationSec: d.duration } } : {}),
    ...(e.flow ? {
      adapterOptions: {
        ...(d.stylePrefix.trim() ? { stylePrefix: d.stylePrefix.trim() } : {}),
        ...(d.styleSuffix.trim() ? { styleSuffix: d.styleSuffix.trim() } : {}),
        ...(d.quality === 'original' ? { originalOnly: true } : {}),
        ...(d.submitKey === 'enter' ? { submitMode: 'enter' } : {}),
        ...(d.submitKey === 'agent' ? { submitMode: 'agent', agentBatchSize: d.agentBatchSize } : {}),
      },
    } : {}),
  };
}

// ───────────── status pill ─────────────

function StatusPill({ flow }: { flow: boolean }) {
  const [tick, setTick] = useState(0);
  const [open, setOpen] = useState(false);
  useEffect(() => { if (!flow) return; const h = setInterval(() => setTick(x => x + 1), 5000); return () => clearInterval(h); }, [flow]);
  const st = useAsync(async () => {
    if (!flow) return undefined;
    const r = await send('flowStatus', {});
    return r.ok ? (r.data as { ready: boolean; message?: string; project?: string }) : { ready: false, message: r.error.message };
  }, [tick, flow]);
  if (!flow) return <div class="pill pill-idle" role="status"><span class="dot" />{t('pill.demo')}</div>;
  const tone = st === undefined ? 'idle' : st.ready ? 'ok' : 'warn';
  const text = st === undefined ? t('flow.checking') : st.ready ? t('pill.ready', { project: (st.project ?? '').slice(-6) }) : (st.message ?? t('flow.notReady'));
  return (
    <div class="pill-wrap">
      <div class={`pill pill-${tone}`} role="status">
        <span class="dot" /><span class="pill-text">{text}</span>
        <button type="button" class="link small" onClick={() => setTick(x => x + 1)}>{t('flow.recheck')}</button>
        <button type="button" class="link small" aria-expanded={open} onClick={() => setOpen(x => !x)}>{t('pill.how')}</button>
      </div>
      {open && (
        <ol class="how small">
          <li>{t('flow.how1')}</li><li>{t('flow.how2')}</li><li>{t('flow.how3')}</li><li>{t('flow.how4')}</li>
        </ol>
      )}
    </div>
  );
}

// ───────────── prompts card ─────────────

function Diagnostics({ list }: { list: Diagnostic[] }) {
  if (!list.length) return null;
  const errs = list.filter(x => x.severity === 'error').length;
  const warns = list.length - errs;
  return (
    <div class={`diag ${errs ? 'diag-err' : 'diag-warn'}`}>
      <p class="diag-head">{errs ? t('compose.errors', { n: errs }) : ''}{errs && warns ? ' · ' : ''}{warns ? t('compose.warnings', { n: warns }) : ''}</p>
      <ul>
        {list.slice(0, 12).map(x => (
          <li class={x.severity === 'error' ? 'is-err' : 'is-warn'}>
            {x.promptIndex !== undefined && <strong>{t('compose.prompt', { n: x.promptIndex + 1 })}: </strong>}{x.message}
          </li>
        ))}
      </ul>
    </div>
  );
}

function usePromptAnalysis(d: Draft): { prompts: number; errors: Diagnostic[]; warnings: Diagnostic[] } {
  const e = effective(d);
  const analysis = useMemo(() => {
    if (!d.text.trim()) return undefined;
    const caps = demoCapabilities();
    return analyze(d.text, {
      kind: e.kind, ...(e.kind === 'video' ? { video: { mode: d.videoMode, durationSec: d.duration } } : {}),
      references: emptyReferenceSelection(), maxReferencesPerJob: e.flow ? FLOW_MAX_REFS : Math.min(100, e.kind === 'video' ? caps.referenceLimits.video.refs : caps.referenceLimits.image.total),
      // Google Flow: @name = the image of that name in the Flow project (checked in the Flow tab when the batch is loaded).
      imageGlobalLimits: caps.referenceLimits.image, assets: e.flow ? flowNamedAssets(d.text).assets : [],
    });
  }, [d.text, e.kind, e.flow, d.videoMode, d.duration]);
  return {
    prompts: analysis?.prompts.length ?? 0,
    errors: analysis?.diagnostics.filter(x => x.severity === 'error') ?? [],
    warnings: analysis?.diagnostics.filter(x => x.severity === 'warning') ?? [],
  };
}

function PromptsCard({ d, set, locked, onLoad, loading, error }: {
  d: Draft; set: <K extends keyof Draft>(k: K, v: Draft[K]) => void; locked: boolean; onLoad: () => void; loading: boolean; error: string | undefined;
}) {
  const { prompts, errors, warnings } = usePromptAnalysis(d);
  const [drag, setDrag] = useState(false);
  const readFile = (f: File | undefined): void => { if (f) void f.text().then(text => set('text', text)); };
  const pick = (e: Event): void => { readFile((e.currentTarget as HTMLInputElement).files?.[0]); (e.currentTarget as HTMLInputElement).value = ''; };
  return (
    <Card title={t('card.prompts')} aside={
      <>
        <label class="btn btn-small btn-ghost"><Icon name="upload" size={14} />{t('compose.loadFile')}<input type="file" accept=".txt,text/plain" hidden onChange={pick} /></label>
        {d.text && <button type="button" class="btn btn-small btn-ghost" onClick={() => set('text', '')}>{t('compose.clear')}</button>}
      </>
    }>
      <textarea class={`prompts ${drag ? 'is-drag' : ''}`} value={d.text} placeholder={t('compose.placeholder')} spellcheck={false} aria-label={t('card.prompts')}
        onInput={e => set('text', (e.currentTarget as HTMLTextAreaElement).value)}
        onDragOver={e => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)}
        onDrop={(e: JSX.TargetedDragEvent<HTMLTextAreaElement>) => { e.preventDefault(); setDrag(false); readFile(e.dataTransfer?.files[0]); }} />
      <div class="row between">
        <span class="muted small">{prompts ? t('compose.summary', { prompts, jobs: prompts * d.variants }) : t('compose.summaryEmpty')}</span>
        <button type="button" class="btn btn-small" disabled={!prompts || errors.length > 0 || locked || loading} onClick={onLoad}>{t('prompts.load')}</button>
      </div>
      <Diagnostics list={[...errors, ...warnings]} />
      <details class="help small"><summary>{t('compose.syntaxHelp')}</summary><p>{t('compose.syntax')}</p></details>
      <ErrorLine msg={error} />
    </Card>
  );
}

// ───────────── reference images (Google Flow) ─────────────

const REF_ACCEPT = Object.keys(UPLOAD_TYPES).join(',');

/**
 * The @names the prompts use that are not prompts of the batch, each with whether the open Flow project has an image of that
 * name, and an Upload button that puts a picture into the project under that name (Flow's own Upload media, in the Flow tab).
 */
/** The busy marker of the free-name upload row (its name may come from the file only once it is picked). */
const FREE_ROW = '\u0000free';

function ReferencesCard({ text, locked }: { text: string; locked: boolean }) {
  const names = useMemo(() => flowNamedAssets(text).names, [text]);
  const key = names.join('\u0001');
  const [status, setStatus] = useState<{ checked: boolean; missing: string[] }>();
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();
  const [newName, setNewName] = useState('');

  const check = async (): Promise<void> => {
    if (!names.length) { setStatus(undefined); return; }
    setChecking(true);
    const r = await send('flowReferences', { names });
    setChecking(false);
    setStatus(r.ok ? (r.data as { checked: boolean; missing: string[] }) : { checked: false, missing: [] });
  };
  useEffect(() => { const h = setTimeout(() => void check(), 800); return () => clearTimeout(h); }, [key]);

  const upload = async (name: string, f: File | undefined, replace: boolean, free: boolean): Promise<void> => {
    if (!f) return;
    setMsg(undefined);
    // No name typed: the picture's own file name is its name ("Kanena.jpg" → @Kanena).
    const n = name.trim() || nameFromFile(f.name);
    if (!n || BAD_NAME_CHARS.test(n)) { setMsg({ ok: false, text: t('refs.badName') }); return; }
    if (!UPLOAD_TYPES[f.type]) { setMsg({ ok: false, text: t('refs.badType') }); return; }
    if (f.size > UPLOAD_MAX_BYTES) { setMsg({ ok: false, text: t('refs.tooBig', { mb: UPLOAD_MAX_BYTES / 1024 / 1024 }) }); return; }
    setBusy(free ? FREE_ROW : n);
    const r = await send('uploadReference', { name: n, mime: f.type, base64: bytesToBase64(await f.arrayBuffer()), ...(replace ? { replace: true } : {}) });
    setBusy(undefined);
    if (!r.ok) { setMsg({ ok: false, text: r.error.message }); return; }
    const d = r.data as { status: 'uploaded' | 'exists'; title: string };
    setMsg({ ok: true, text: d.status === 'exists' ? t('refs.exists', { tag: refTag(n), title: d.title }) : t('refs.uploaded', { tag: refTag(n), title: d.title }) });
    if (free) setNewName('');
    void check();
  };
  const fileButton = (name: string, label: string, replace: boolean, disabled = false, free = false) => (
    <label class={`btn btn-small btn-ghost ${disabled || busy ? 'is-disabled' : ''}`}>
      <Icon name="upload" size={14} />{busy === (free ? FREE_ROW : name.trim()) ? t('refs.uploading') : label}
      <input type="file" accept={REF_ACCEPT} hidden disabled={disabled || !!busy}
        onChange={ev => { const el = ev.currentTarget as HTMLInputElement; const f = el.files?.[0]; el.value = ''; void upload(name, f, replace, free); }} />
    </label>
  );
  const stateOf = (n: string): [string, string] => {
    if (checking && !status) return ['idle', t('refs.checking')];
    if (!status?.checked) return ['idle', t('refs.unchecked')];
    return status.missing.includes(n) ? ['bad', t('refs.missing')] : ['ok', t('refs.inFlow')];
  };

  return (
    <Card title={t('card.references')} aside={names.length > 0 && <button type="button" class="btn btn-small btn-ghost" disabled={checking || !!busy} onClick={() => void check()}>{t('refs.recheck')}</button>}>
      <p class="hint">{t('refs.hint')}</p>
      {names.length === 0 && <p class="small muted">{t('refs.none')}</p>}
      {names.map(n => {
        const [tone, label] = stateOf(n);
        const inFlow = !!status?.checked && !status.missing.includes(n);
        return (
          <div class="row between gap ref-row">
            <span class="ref-name">@{n}</span>
            <span class="row gap"><Chip tone={tone}>{label}</Chip>{fileButton(n, inFlow ? t('refs.replace') : t('refs.upload'), inFlow, locked)}</span>
          </div>
        );
      })}
      <div class="row gap ref-row">
        <input type="text" class="ref-input" value={newName} placeholder={t('refs.newName')} aria-label={t('refs.newName')} disabled={!!busy}
          onInput={ev => setNewName((ev.currentTarget as HTMLInputElement).value)} />
        {fileButton(newName, t('refs.upload'), false, BAD_NAME_CHARS.test(newName), true)}
      </div>
      {msg && <p class={`small ${msg.ok ? 'ok-text' : 'err-text'}`} role="status">{msg.text}</p>}
    </Card>
  );
}

// ───────────── queue card ─────────────

function QueueCard({ b, others, onSelect, onClear, onPreview, tick }: {
  b: Batch | undefined; others: Batch[]; onSelect: (id: BatchId) => void; onClear: () => void; onPreview: (url: string) => void; tick: number;
}) {
  const detail = useAsync(() => (b ? loadBatchDetail(b.id) : Promise.resolve(undefined)), [b?.id, b?.rev, tick]);
  const cmd = useCommand();
  const tasksByJob = useMemo(() => {
    const m = new Map<string, DownloadTask[]>();
    for (const x of detail?.tasks ?? []) if (x.jobId) m.set(x.jobId, [...(m.get(x.jobId) ?? []), x]);
    return m;
  }, [detail]);
  const thumbs = useBlobUrls((detail?.jobs ?? []).map(j => j.result?.outputs[0]?.blobKey));
  if (!b) {
    return <Card title={t('card.queue')}><p class="empty">{t('queue.emptyLoad')}</p></Card>;
  }
  const c = b.counts;
  const done = c.succeeded + c.failed + c.blocked + c.cancelled;
  const needsSave = (detail?.tasks ?? []).filter(x => x.needsUserAction).length;
  return (
    <Card title={t('card.queue')} aside={
      <>
        <Chip tone={statusTone(b.status)}>{t(`status.${b.status}`)}</Chip>
        {!isRunning(b) && <IconButton icon="clear" label={t('queue.clear')} onClick={onClear} />}
      </>
    }>
      {others.length > 1 && (
        <select class="batch-switch" value={b.id} onChange={e => onSelect((e.currentTarget as HTMLSelectElement).value as BatchId)} aria-label={t('queue.switch')}>
          {others.map(x => <option value={x.id}>{`${t(`status.${x.status}`)} · ${x.prompts[0]?.plainText.slice(0, 48) ?? x.id}`}</option>)}
        </select>
      )}
      <div class="progress-line">
        <div class="progress" role="progressbar" aria-valuenow={c.total ? Math.round((done / c.total) * 100) : 0} aria-valuemin={0} aria-valuemax={100}>
          <div class="progress-ok" style={{ width: `${c.total ? (c.succeeded / c.total) * 100 : 0}%` }} />
          <div class="progress-bad" style={{ width: `${c.total ? ((c.failed + c.blocked) / c.total) * 100 : 0}%` }} />
        </div>
        <span class="small muted">{t('queue.progress', { done: c.succeeded, total: c.total })}</span>
      </div>
      {b.status === 'paused_system' && b.pauseReason && <p class="banner">{t(`pause.${b.pauseReason}`)}</p>}
      <p class="muted small">
        {t('queue.downloads', { completed: b.downloads.completed, total: b.downloads.total })}
        {b.downloads.failed > 0 && ` · ${t('queue.downloadsFailed', { n: b.downloads.failed })}`}
        {needsSave > 0 && ` · ${t('queue.needsSave', { n: needsSave })}`}
        {c.failed > 0 && ` · ${t('queue.failedN', { n: c.failed })}`}
      </p>
      <div class="row gap wrap">
        {c.failed > 0 && !isRunning(b) && <button type="button" class="btn btn-small" disabled={cmd.busy} onClick={() => void cmd.run('retryFailed', { batchId: b.id })}><Icon name="retry" size={13} />{t('queue.retryFailed')}</button>}
        {b.downloads.failed > 0 && <button type="button" class="btn btn-small" disabled={cmd.busy} onClick={() => void cmd.run('retryDownloads', { batchId: b.id })}>{t('queue.retryDownloads')}</button>}
        {c.succeeded > 0 && <button type="button" class="btn btn-small" disabled={cmd.busy} onClick={() => void cmd.run('exportZip', { batchId: b.id })}><Icon name="zip" size={13} />{t('queue.exportZip')}</button>}
      </div>
      <ErrorLine msg={cmd.error} />
      <ul class="qlist">
        {(detail?.jobs ?? []).map(j => (
          <JobRow j={j} b={b} tasks={tasksByJob.get(j.id) ?? []} thumb={thumbs.get(j.result?.outputs[0]?.blobKey ?? '')} onPreview={onPreview} />
        ))}
      </ul>
    </Card>
  );
}

function JobRow({ j, b, tasks, thumb, onPreview }: { j: Job; b: Batch; tasks: DownloadTask[]; thumb: string | undefined; onPreview: (url: string) => void }) {
  const cmd = useCommand();
  const [confirm, setConfirm] = useState(false);
  const prompt = b.prompts[j.promptIndex];
  const multi = b.config.variantsPerPrompt > 1 || j.variant > 1;
  const canAct = !isRunning(b) || j.status === 'indeterminate';
  const saved = tasks.some(x => x.status === 'completed');
  return (
    <li class={`qrow q-${j.status}`}>
      <span class="qnum">{j.promptIndex + 1}{multi ? <sup>{j.variant}</sup> : null}</span>
      <div class="qmain">
        <p class="qtext" title={prompt?.plainText}>{prompt?.producesDisplay && <span class="qtag">#{prompt.producesDisplay}</span>}{prompt?.plainText}</p>
        {j.status === 'running' && (j.progress?.label || j.progress?.pct !== undefined) && <p class="cue small">{j.progress.label ?? `${j.progress.pct}%`}</p>}
        {j.status === 'blocked_dependency' && <p class="muted small">{t('job.blockedBy')}</p>}
        {j.result?.outputs.some(o => o.displayName === 'preview') && <p class="err-text small" title={t('job.previewOnlyHelp')}>{t('job.previewOnly')}</p>}
        {j.status === 'indeterminate' && <p class="muted small">{t('job.uncertainHelp')}</p>}
        {j.lastError && ['failed', 'indeterminate', 'pending'].includes(j.status) && <p class="err-text small">{j.lastError.message}{j.attempts > 0 ? ` (${t('job.attempt', { n: j.attempts })})` : ''}</p>}
        {tasks.some(x => x.status !== 'completed') && (
          <p class="muted small">
            {tasks.map(x => [t(`job.dlStatus.${x.status}`), x.warning ? ` (${t(`job.warning.${x.warning}`)})` : ''].join('')).join(', ')}
            {tasks.filter(x => x.needsUserAction).map(x => <button type="button" class="link" onClick={() => void saveFromPanel(x)}> {t('job.save')}</button>)}
          </p>
        )}
        {j.status === 'indeterminate' && (
          <div class="row gap wrap">
            {j.remoteRef && <button type="button" class="btn btn-small" disabled={cmd.busy} onClick={() => void cmd.run('resolveIndeterminate', { batchId: b.id, jobId: j.id, action: 'resume_poll' })}>{t('job.checkAgain')}</button>}
            <button type="button" class={`btn btn-small ${confirm ? 'btn-danger' : ''}`} disabled={cmd.busy}
              onClick={() => { if (!confirm) { setConfirm(true); return; } setConfirm(false); void cmd.run('resolveIndeterminate', { batchId: b.id, jobId: j.id, action: 'retry', acknowledgeDuplicateRisk: true }); }}>
              {confirm ? t('job.retryConfirm') : t('job.retryAnyway')}
            </button>
            <button type="button" class="btn btn-small btn-ghost" disabled={cmd.busy} onClick={() => void cmd.run('resolveIndeterminate', { batchId: b.id, jobId: j.id, action: 'dismiss' })}>{t('job.dismiss')}</button>
          </div>
        )}
        <ErrorLine msg={cmd.error} />
      </div>
      <div class="qside">
        {thumb
          ? <button type="button" class="qthumb" onClick={() => onPreview(thumb)} aria-label={t('job.preview')}><img src={thumb} alt="" />{saved && <span class="qsaved"><Icon name="check" size={11} /></span>}</button>
          : <span class={`qstate qs-${j.status}`}>{t(`job.${j.status}`)}</span>}
        {j.status === 'failed' && canAct && <IconButton icon="retry" label={t('job.retry')} disabled={cmd.busy} onClick={() => void cmd.run('retryJob', { batchId: b.id, jobId: j.id })} />}
        {j.status === 'succeeded' && canAct && <IconButton icon="retry" label={t('job.regenerate')} disabled={cmd.busy} onClick={() => void cmd.run('regenerateJob', { batchId: b.id, jobId: j.id })} />}
      </div>
    </li>
  );
}

// ───────────── overlays: history, settings, start choices ─────────────

function HistoryPanel({ tick, onOpen }: { tick: number; onOpen: (id: BatchId) => void }) {
  const list = useAsync(loadHistory, [tick]);
  const finished = (list ?? []).filter(h => ['completed', 'stopped'].includes(h.status));
  if (!list) return null;
  if (!finished.length) return <p class="empty">{t('history.empty')}</p>;
  return <ul class="history">{finished.map(h => <HistoryRow h={h} onOpen={onOpen} />)}</ul>;
}

function HistoryRow({ h, onOpen }: { h: HistoryRecord; onOpen: (id: BatchId) => void }) {
  const cmd = useCommand();
  const [confirm, setConfirm] = useState(false);
  const gone = h.outputs.filter(o => !o.stored).length;
  return (
    <li class="hist">
      <div class="row between">
        <span class="batch-title">{h.title || h.id}</span>
        {h.outcome && <Chip tone={h.outcome === 'success' ? 'ok' : h.outcome === 'partial' ? 'warn' : 'bad'}>{t(`outcome.${h.outcome}`)}</Chip>}
      </div>
      <p class="muted small">
        {new Date(h.finishedAt ?? h.createdAt).toLocaleString()} · {t(`compose.kind.${h.kind}`)} · {t('history.outputs', { n: h.outputs.length })}
        {gone > 0 && ` · ${t('history.notStored', { n: gone })}`}{h.exports.length > 0 && ` · ${t('history.exports', { n: h.exports.length })}`}
      </p>
      <ErrorLine msg={cmd.error} />
      <div class="row gap wrap">
        <button type="button" class="btn btn-small" onClick={() => onOpen(h.id)}>{t('history.open')}</button>
        <button type="button" class="btn btn-small" disabled={cmd.busy} onClick={async () => { const r = await cmd.run('restoreFromHistory', { batchId: h.id }); if (r.ok) onOpen((r.data as { batchId: BatchId }).batchId); }}>{t('history.restore')}</button>
        {h.outputs.length > gone && <button type="button" class="btn btn-small" disabled={cmd.busy} onClick={() => void cmd.run('exportZip', { batchId: h.id })}>{t('queue.exportZip')}</button>}
        <button type="button" class={`btn btn-small ${confirm ? 'btn-danger' : 'btn-ghost'}`} disabled={cmd.busy}
          onClick={() => { if (!confirm) { setConfirm(true); return; } void cmd.run('deleteHistory', { batchId: h.id }); }}>
          {confirm ? t('history.deleteConfirm') : t('history.delete')}
        </button>
      </div>
    </li>
  );
}

function SettingsPanel({ settings, onSaved }: { settings: Settings | undefined; onSaved: (s: Settings) => void }) {
  const [s, setS] = useState<Settings | undefined>(settings);
  useEffect(() => setS(settings), [settings]);
  const cmd = useCommand();
  const [saved, setSaved] = useState(false);
  if (!s) return null;
  const save = async (): Promise<void> => {
    const r = await cmd.run('updateSettings', { settings: s });
    if (r.ok) { onSaved(r.data as Settings); setSaved(true); setTimeout(() => setSaved(false), 2000); }
  };
  const exportDiagnostics = async (): Promise<void> => {
    const st = await store();
    const journal = await st.recentJournal(1000);
    const batches = (await st.listBatches()).map(b => ({ id: b.id, status: b.status, pauseReason: b.pauseReason, counts: b.counts, downloads: b.downloads, createdAt: b.createdAt }));
    const blob = new Blob([JSON.stringify({ exportedAt: Date.now(), version: chrome.runtime.getManifest().version, batches, journal }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = 'flow-batch-queue-diagnostics.json'; a.click();
  };
  const d = s.defaults;
  return (
    <div class="stack">
      <h3>{t('settings.downloads')}</h3>
      <Chips label={t('settings.saveTo')} value={d.download.subfolders ? 'folder' : 'downloads'}
        options={[['downloads', t('settings.saveTo.downloads')], ['folder', t('settings.saveTo.folder')]]}
        onChange={v => setS({ ...s, defaults: { ...d, download: { ...d.download, subfolders: v === 'folder' } } })} />
      {d.download.subfolders && <label class="field"><span class="field-label">{t('settings.folder')}</span>
        <input value={d.download.folderRoot} onInput={e => setS({ ...s, defaults: { ...d, download: { ...d.download, folderRoot: (e.currentTarget as HTMLInputElement).value } } })} />
      </label>}
      <Chips label={t('compose.naming')} value={d.download.namingTemplate} options={(['seq', 'seq-slug', 'name-first'] as const).map(n => [n, t(`compose.naming.${n}`)])}
        onChange={v => setS({ ...s, defaults: { ...d, download: { ...d.download, namingTemplate: v } } })} />
      <Chips label={t('settings.demoSpeed')} value={d.speed === 'custom' ? 'balanced' : d.speed} options={(['slow', 'balanced', 'fast'] as const).map(x => [x, t(`compose.speed.${x}`)])}
        onChange={v => setS({ ...s, defaults: { ...d, speed: v } })} />
      <h3>{t('settings.retention')}</h3>
      <div class="grid2">
        <label class="field"><span class="field-label">{t('settings.keepBatches')}</span>
          <input type="number" min={1} max={100} value={s.history.maxBatchesPerKind} onInput={e => setS({ ...s, history: { ...s.history, maxBatchesPerKind: Number((e.currentTarget as HTMLInputElement).value) } })} />
        </label>
        <label class="field"><span class="field-label">{t('settings.maxStorage')}</span>
          <input type="number" min={1} value={Math.round(s.history.maxStoredBytes / 1048576)} onInput={e => setS({ ...s, history: { ...s.history, maxStoredBytes: Number((e.currentTarget as HTMLInputElement).value) * 1048576 } })} />
        </label>
      </div>
      <ErrorLine msg={cmd.error} />
      <div class="row gap">
        <button type="button" class="btn btn-primary" disabled={cmd.busy} onClick={() => void save()}>{t('settings.save')}</button>
        {saved && <span class="notice">{t('settings.saved')}</span>}
      </div>
      <h3>{t('settings.diagnostics')}</h3>
      <button type="button" class="btn btn-small" onClick={() => void exportDiagnostics()}>{t('settings.exportDiagnostics')}</button>
      <p class="muted small">{t('settings.about')}</p>
    </div>
  );
}

type StartChoice = 'resume' | 'fresh' | 'again';

function StartChoices({ b, canFresh, onPick }: { b: Batch; canFresh: boolean; onPick: (c: StartChoice) => void }) {
  const resumable = b.status !== 'completed';
  return (
    <div class="stack">
      <p>{resumable ? t('start.ask', { left: b.counts.total - b.counts.succeeded }) : t('start.askDone')}</p>
      {resumable && <button type="button" class="btn btn-primary" onClick={() => onPick('resume')}>{t('start.resume')}</button>}
      {canFresh && <button type="button" class="btn" onClick={() => onPick('fresh')}>{t('start.fresh')}</button>}
      <button type="button" class="btn" onClick={() => onPick('again')}>{t('start.again')}</button>
    </div>
  );
}

// ───────────── shell ─────────────

function HealthLine({ tick }: { tick: number }) {
  const h = useAsync(loadHealth, [tick]);
  const [now, setNow] = useState(Date.now());
  const [readOnly, setReadOnly] = useState<string>();
  useEffect(() => { const iv = setInterval(() => setNow(Date.now()), 5000); return () => clearInterval(iv); }, []);
  const wake = async (): Promise<void> => {
    const r = await send('ping', {});
    if (!r.ok && r.error.code === 'READ_ONLY') setReadOnly(r.error.message);
  };
  return (
    <p class="health">
      {readOnly ? t('health.readOnly', { reason: readOnly }) : h?.lastTickAt ? t('health.lastTick', { ago: ago(now - h.lastTickAt) }) : t('health.never')}
      {' · '}<button type="button" class="link" onClick={() => void wake()}>{t('health.wake')}</button>
    </p>
  );
}

type Sheet = 'history' | 'settings' | 'start' | undefined;

export function App() {
  const tick = useChangeTick();
  const [settings, setSettings] = useState<Settings>();
  const [d, setD] = useState<Draft>(() => ({ ...DRAFT_DEFAULTS, ...readPref<Partial<Draft>>('fbq.draft', {}) }));
  /** undefined = follow the newest active batch; 'none' = the user cleared the queue view. */
  const [currentId, setCurrentId] = useState<BatchId | 'none' | undefined>(() => readPref<BatchId | 'none' | undefined>('fbq.current', undefined) ?? undefined);
  const [sheet, setSheet] = useState<Sheet>();
  const [preview, setPreview] = useState<string>();
  const cmd = useCommand();
  const batches = useAsync(loadBatches, [tick]);

  useEffect(() => { void loadSettings().then(setSettings); void send('ping', {}); }, []);
  useEffect(() => { const h = setTimeout(() => writePref('fbq.draft', d), 300); return () => clearTimeout(h); }, [d]);
  useEffect(() => {
    if (!settings || readPref('fbq.draftInit', false)) return;
    writePref('fbq.draftInit', true);
    setD(x => ({ ...x, speed: settings.defaults.speed === 'custom' ? 'balanced' : settings.defaults.speed, naming: settings.defaults.download.namingTemplate, variants: settings.defaults.variantsPerPrompt }));
  }, [settings]);

  const select = (id: BatchId | 'none'): void => { setCurrentId(id); writePref('fbq.current', id); };
  const active = (batches ?? []).filter(b => ACTIVE.includes(b.status));
  const current = currentId === 'none' ? undefined : (batches ?? []).find(b => b.id === currentId) ?? (currentId === undefined ? active[0] ?? batches?.[0] : undefined);
  const running = isRunning(current);
  const set = <K extends keyof Draft>(k: K, v: Draft[K]): void => setD(x => ({ ...x, [k]: v }));
  const e = effective(d);
  const { prompts, errors } = usePromptAnalysis(d);
  const promptsOk = prompts > 0 && errors.length === 0;

  const create = async (start: boolean): Promise<void> => {
    const r = await cmd.run('createBatch', { text: d.text, config: configOf(d), start });
    if (r.ok) select((r.data as { batchId: BatchId }).batchId);
  };
  const runAgain = async (b: Batch): Promise<void> => {
    const r = await cmd.run('restoreFromHistory', { batchId: b.id });
    if (!r.ok) return;
    const id = (r.data as { batchId: BatchId }).batchId;
    select(id);
    await cmd.run('startBatch', { batchId: id });
  };
  const start = async (): Promise<void> => {
    if (current?.status === 'created') { await cmd.run('startBatch', { batchId: current.id }); return; }
    if (current && current.status !== 'completed') { setSheet('start'); return; }
    if (promptsOk) { await create(true); return; }
    if (current) setSheet('start');
  };
  const pick = async (c: StartChoice): Promise<void> => {
    setSheet(undefined);
    if (!current) return;
    if (c === 'resume') await cmd.run('resumeBatch', { batchId: current.id });
    else if (c === 'fresh') await create(true);
    else await runAgain(current);
  };
  const canStart = !cmd.busy && !running && (current?.status === 'created' || (!!current && current.status !== 'completed') || promptsOk || current?.status === 'completed');

  const modelOptions: [string, string][] = e.kind === 'image'
    ? [...FLOW_MODELS.map(m => [m.id, m.flowLabel] as [string, string]), ['demo', t('model.demo')]]
    : [['demo', t('model.demoVideo')]];

  return (
    <div class="app">
      <header class="topbar">
        <div class="row between">
          <div class="brand">
            <span class="brand-title">{t('app.title')} <span class="ver">v{chrome.runtime.getManifest?.().version ?? ''}</span></span>
            <span class="brand-sub">{t('app.subtitle')}</span>
          </div>
          <div class="row gap">
            <IconButton icon="history" label={t('history.title')} onClick={() => setSheet('history')} />
            <IconButton icon="gear" label={t('settings.title')} disabled={running} onClick={() => setSheet('settings')} />
          </div>
        </div>
        <div class="modes" role="tablist" aria-label={t('compose.kind')}>
          {(['image', 'video'] as const).map(k => (
            <button type="button" role="tab" aria-selected={d.kind === k} class={d.kind === k ? 'on' : ''} disabled={running} onClick={() => set('kind', k)}>{t(`compose.kind.${k}`)}</button>
          ))}
        </div>
      </header>

      <main class="content">
        <StatusPill flow={e.flow} />

        <Card title={e.kind === 'image' ? t('card.imageSettings') : t('card.videoSettings')}>
          <Chips label={t('compose.model')} value={e.kind === 'image' ? d.generator : 'demo'} options={modelOptions} disabled={running} onChange={v => set('generator', v)} />
          {e.kind === 'video' && <p class="hint">{t('model.videoNote')}</p>}
          <Chips label={t('compose.aspect')} value={e.aspect} options={e.aspects.map(a => [a, a])} disabled={running} onChange={v => set('aspect', v)} />
          <Chips label={e.kind === 'image' ? t('compose.perPromptImages') : t('compose.perPromptVideos')} value={d.variants} options={[1, 2, 3, 4].map(n => [n, String(n)])} disabled={running} onChange={v => set('variants', v)} />
          {e.kind === 'video' && (
            <>
              <Chips label={t('compose.videoMode')} value={d.videoMode} options={(['text', 'start', 'start_end', 'reference'] as const).map(m => [m, t(`compose.videoMode.${m}`)])} disabled={running} onChange={v => set('videoMode', v)} />
              <Chips label={t('compose.duration')} value={d.duration} options={[4, 6, 8].map(n => [n, `${n}s`])} disabled={running} onChange={v => set('duration', v)} />
            </>
          )}
          <Chips label={t('compose.naming')} value={d.naming} options={(['seq', 'seq-slug', 'name-first'] as const).map(n => [n, t(`compose.naming.${n}`)])} disabled={running} onChange={v => set('naming', v)} />
          {e.flow && (
            <>
              <Chips label={t('compose.quality')} value={d.quality} options={(['best', 'original'] as const).map(q => [q, t(`compose.quality.${q}`)])} disabled={running} onChange={v => set('quality', v)} />
              <Chips label={t('compose.submitKey')} value={d.submitKey} options={(['enter', 'button', 'agent'] as const).map(k => [k, t(`compose.submitKey.${k}`)])} disabled={running} onChange={v => set('submitKey', v)} />
              {d.submitKey === 'agent' && <Chips label={t('compose.agentBatchSize')} value={d.agentBatchSize} options={([5, 10, 20, 30, 50] as const).map(n => [n, String(n)] as [number, string])} disabled={running} onChange={v => set('agentBatchSize', v)} />}
              {d.submitKey === 'agent' && <p class="small muted">{t('compose.agentHint')}</p>}
              <label class="field"><span class="field-label">{t('compose.stylePrefix')}</span>
                <input type="text" value={d.stylePrefix} placeholder={t('compose.stylePrefix.ph')} disabled={running} onInput={ev => set('stylePrefix', (ev.currentTarget as HTMLInputElement).value)} /></label>
              <label class="field"><span class="field-label">{t('compose.styleSuffix')}</span>
                <input type="text" value={d.styleSuffix} placeholder={t('compose.styleSuffix.ph')} disabled={running} onInput={ev => set('styleSuffix', (ev.currentTarget as HTMLInputElement).value)} /></label>
              <p class="hint">{t('compose.styleHint')}</p>
            </>
          )}
        </Card>

        <Card title={t('compose.speed')}>
          {e.flow
            ? <p class="hint">{t('speed.flow')}</p>
            : <Chips value={d.speed === 'custom' ? 'balanced' : d.speed} options={(['slow', 'balanced', 'fast'] as const).map(s => [s, t(`compose.speed.${s}`)])} disabled={running} onChange={v => set('speed', v)} />}
        </Card>

        <PromptsCard d={d} set={set} locked={running} loading={cmd.busy} error={cmd.error} onLoad={() => void create(false)} />

        {e.flow && e.kind === 'image' && <ReferencesCard text={d.text} locked={running} />}

        <QueueCard b={current} others={active.length > 1 ? active : []} onSelect={select} onClear={() => select('none')} onPreview={setPreview} tick={tick} />
      </main>

      <footer class="footer">
        <div class="row gap">
          {running
            ? <button type="button" class="btn btn-wide" disabled={cmd.busy || current?.status === 'stopping'} onClick={() => current && void cmd.run('pauseBatch', { batchId: current.id })}><Icon name="pause" />{t('queue.pause')}</button>
            : <button type="button" class="btn btn-primary btn-wide" disabled={!canStart} onClick={() => void start()}><Icon name="play" />{current && current.status !== 'created' && current.status !== 'completed' ? t('queue.resume') : t('queue.start')}</button>}
          <button type="button" class="btn btn-danger btn-wide" disabled={cmd.busy || !current || !['running', 'paused', 'paused_system'].includes(current.status)}
            onClick={() => current && void cmd.run('stopBatch', { batchId: current.id })}><Icon name="stop" />{t('queue.stop')}</button>
        </div>
        <HealthLine tick={tick} />
      </footer>

      {sheet === 'history' && <Overlay title={t('history.title')} onClose={() => setSheet(undefined)} wide><HistoryPanel tick={tick} onOpen={id => { select(id); setSheet(undefined); }} /></Overlay>}
      {sheet === 'settings' && <Overlay title={t('settings.title')} onClose={() => setSheet(undefined)}><SettingsPanel settings={settings} onSaved={setSettings} /></Overlay>}
      {sheet === 'start' && current && <Overlay title={t('start.title')} onClose={() => setSheet(undefined)}><StartChoices b={current} canFresh={promptsOk} onPick={c => void pick(c)} /></Overlay>}
      {preview && <Lightbox url={preview} onClose={() => setPreview(undefined)} />}
    </div>
  );
}
