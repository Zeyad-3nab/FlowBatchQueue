// @vitest-environment happy-dom
/**
 * Reference images of a Flow Agent batch when Flow's page does not react (regression, live 2026-12-07: batches 55 and 56 pressed
 * "+" again on every status poll, without end, and the polls ran into the call timeout). Real page logic (page.ts / agent.ts /
 * ingredients.ts) over FakeFlowAgentPage with a manual clock; presses are made explicitly with gateUserSubmit.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { FakeFlowAgentPage } from '../../test/fakes/flow-agent-page';
import { gateUserSubmit, handle } from './page';
import { REF_BACKOFF_MS, REF_HIDDEN, REF_MAX_TRIES, REF_UNFOCUSED, loadAgent } from './agent';
import type { AgentStatusReply, CsReply, IngredientRef } from './shared';

const data = <T>(r: CsReply): T => { if (!r.ok) throw new Error(`${r.code}: ${r.message}`); return r.data as T; };
const HERO = 'https://flow.google.com/asb/hero';
const BOAT = 'https://flow.google.com/asb/boatman';
const H: IngredientRef[] = [{ name: 'Herodotus' }];

describe('Flow Agent batches: attaching reference images when Flow does not react', () => {
  let clock: { t: number };
  let page: FakeFlowAgentPage;
  const send = (req: Parameters<typeof handle>[1]) => page.send(9, req, new AbortController().signal);
  const enqueue = (job: string, prompt: string, refs: IngredientRef[] = H, size = 1) =>
    send({ op: 'agentEnqueue', job, prompt, model: 'Nano Banana 2.1', aspect: '16:9', size, ...(refs.length ? { refs } : {}) });
  const status = async (job: string) => data<AgentStatusReply>(await send({ op: 'agentStatus', job }));
  const noteOf = (s: AgentStatusReply): string => ('note' in s ? s.note ?? '' : '');
  const batch = () => loadAgent(page.env).batches[0]!;

  beforeEach(() => {
    clock = { t: 1_000_000 };
    page = new FakeFlowAgentPage(() => clock.t);
    page.userSendAfterMs = false;
    page.picker.assets = [{ title: 'Herodotus.jpg', src: HERO }, { title: 'Boatman', src: BOAT }];
  });

  it('the picker opens: one press of "+", the image is attached, the batch waits for the user', async () => {
    data(await enqueue('a', 'Herodotus on a dune'));
    expect(await status('a')).toMatchObject({ state: 'waiting_user', sealedNow: true });
    expect(page.picker.chips).toEqual([HERO]);
    expect(page.picker.plusClicks).toBe(1);
    expect(page.picker.isOpen).toBe(false);
    expect(batch().refTries).toBeUndefined();
  });

  it('a picker that is already open is used as it is: "+" is not pressed', async () => {
    data(await enqueue('a', 'Herodotus on a dune'));
    page.picker.open();
    expect((await status('a')).state).toBe('waiting_user');
    expect(page.picker.plusClicks).toBe(0);
    expect(page.picker.chips).toEqual([HERO]);
    expect(page.picker.isOpen).toBe(false);
  });

  it('the picker does not open: one attempt, then nothing is pressed until the backoff has passed (2 s, 4 s, 8 s, 16 s)', async () => {
    page.picker.ignorePlus = Infinity;
    data(await enqueue('a', 'Herodotus on a dune'));
    let s = await status('a');
    expect(s.state).toBe('queued');
    expect(noteOf(s)).toMatch(/asset picker did not open.*Trying again in 2 s \(attempt 2 of 5\)/);
    expect(page.picker.plusClicks).toBe(1);
    for (const [i, wait] of REF_BACKOFF_MS.slice(0, 3).entries()) {
      // every poll inside the backoff: no press at all
      for (let k = 0; k < 5; k++) { clock.t += Math.floor(wait / 6); s = await status('a'); }
      expect(page.picker.plusClicks).toBe(i + 1);
      expect(s.state).toBe('queued');
      clock.t += wait;                                                    // the backoff has passed: exactly one more attempt
      s = await status('a');
      expect(page.picker.plusClicks).toBe(i + 2);
      expect(noteOf(s)).toContain(`Trying again in ${REF_BACKOFF_MS[i + 1]! / 1000} s (attempt ${i + 3} of 5)`);
    }
    expect(page.sends).toEqual([]);
    expect(page.editor.textContent).toBe('');
  });

  it('after 5 attempts the prompts fail with what to do; nothing is pressed again and nothing is written or sent', async () => {
    page.picker.ignorePlus = Infinity;
    data(await enqueue('a', 'Herodotus on a dune', H, 2));
    data(await enqueue('b', 'Herodotus in a boat', H, 2));
    let s = await status('a');
    for (let i = 0; i < 40 && s.state === 'queued'; i++) { clock.t += 1_000; s = await status(i % 2 ? 'a' : 'b'); if (s.state !== 'queued') break; }
    expect(page.picker.plusClicks).toBe(REF_MAX_TRIES);
    const a = await status('a'); const b = await status('b');
    for (const x of [a, b]) {
      expect(x.state).toBe('failed');
      if (x.state === 'failed') expect(x.message).toMatch(/asset picker did not open.*did not react in 5 attempts.*Open the Flow tab.*retry this prompt/);
    }
    for (let i = 0; i < 20; i++) { clock.t += 5_000; await status('a'); await status('b'); }
    expect(page.picker.plusClicks).toBe(REF_MAX_TRIES);                  // given up: no more presses, ever
    expect(page.editor.textContent).toBe('');
    expect(page.sends).toEqual([]);
    expect(gateUserSubmit(page.env)).not.toBe('allow');
    // the prompt and its references are kept: retrying the job collects it into a NEW batch with fresh attempts
    page.picker.ignorePlus = 0;
    data(await enqueue('a', 'Herodotus on a dune', H, 1));
    expect(await status('a')).toMatchObject({ state: 'waiting_user', batch: { seq: 2 } });
    expect(page.picker.chips).toEqual([HERO]);
  });

  it('a temporary failure: the attachment succeeds on a later attempt, once, and the counters are cleared', async () => {
    page.picker.ignorePlus = 2;
    data(await enqueue('a', 'Herodotus on a dune'));
    let s = await status('a');
    for (let i = 0; i < 20 && s.state === 'queued'; i++) { clock.t += 1_000; s = await status('a'); }
    expect(s).toMatchObject({ state: 'waiting_user', sealedNow: true });
    expect(page.picker.plusClicks).toBe(3);
    expect(page.picker.itemClicks).toBe(1);
    expect(page.picker.chips).toEqual([HERO]);
    expect(batch()).not.toHaveProperty('refTries');
    expect(batch()).not.toHaveProperty('refRetryAt');
    expect(gateUserSubmit(page.env)).toBe('allow');
  });

  it('a hidden Flow tab: nothing is pressed and no attempt is used; the tab is asked forward once; it goes on when visible', async () => {
    page.hidden = true;
    data(await enqueue('a', 'Herodotus on a dune'));
    const first = await status('a');
    expect(first).toMatchObject({ state: 'queued', front: true });
    expect(noteOf(first)).toContain(REF_HIDDEN);
    for (let i = 0; i < 30; i++) { clock.t += 1_000; const s = await status('a'); expect(s).not.toHaveProperty('front'); expect(s.state).toBe('queued'); }
    expect(page.picker.plusClicks).toBe(0);
    expect(batch().refTries).toBeUndefined();
    page.hidden = false;
    expect((await status('a')).state).toBe('waiting_user');
    expect(page.picker.chips).toEqual([HERO]);
  });

  it('the focus is in the side panel, not in the Flow page (live 2026-12-08: Flow ignores the pick then): nothing is pressed, no attempt is used, the tab is asked forward once', async () => {
    page.unfocused = true;
    data(await enqueue('a', 'Herodotus on a dune'));
    const first = await status('a');
    expect(first).toMatchObject({ state: 'queued', front: true });
    expect(noteOf(first)).toContain(REF_UNFOCUSED);
    for (let i = 0; i < 30; i++) { clock.t += 1_000; const s = await status('a'); expect(s).not.toHaveProperty('front'); expect(s.state).toBe('queued'); }
    expect(page.picker.plusClicks).toBe(0);
    expect(batch().refTries).toBeUndefined();
    page.unfocused = false;                                              // the user clicked inside the Flow page
    expect((await status('a')).state).toBe('waiting_user');
    expect(page.picker.chips).toEqual([HERO]);
    expect(page.picker.plusClicks).toBe(1);
  });

  it('a batch waiting for the focus does not hold up a later batch without reference images; the Flow page shows what to do', async () => {
    page.unfocused = true;
    data(await enqueue('r', 'Herodotus on a dune'));
    data(await enqueue('n', 'a temple at dawn', []));
    expect((await status('r')).state).toBe('queued');
    expect(document.getElementById('fbq-focus-notice')?.textContent).toMatch(/click here.*Click once inside the Flow page/i);
    expect(await status('n')).toMatchObject({ state: 'waiting_user', batch: { seq: 2 } });
    expect(page.picker.plusClicks).toBe(0);
    expect(page.picker.chips).toEqual([]);
    expect(gateUserSubmit(page.env)).toBe('allow');
    page.unfocused = false;
    await status('r');
    expect(document.getElementById('fbq-focus-notice')).toBeNull();
  });

  it('a hidden or unfocused tab does not hold up a batch without reference images', async () => {
    page.hidden = true; page.unfocused = true;
    data(await enqueue('a', 'a temple at dawn', []));
    expect((await status('a')).state).toBe('waiting_user');
  });

  it('two images, the second fails once: the first stays attached and is not attached twice', async () => {
    data(await enqueue('a', 'Herodotus and the Boatman', [{ name: 'Herodotus' }, { name: 'Boatman' }]));
    // Flow reacts to the first "+" (Herodotus), not to the second one (Boatman)
    const plus = page.picker.plus;
    plus.addEventListener('click', () => { if (page.picker.plusClicks === 1) page.picker.ignorePlus = 1; });
    let s = await status('a');
    expect(s.state).toBe('queued');
    expect(page.picker.chips).toEqual([HERO]);
    expect(gateUserSubmit(page.env)).not.toBe('allow');
    for (let i = 0; i < 10 && s.state === 'queued'; i++) { clock.t += 1_000; s = await status('a'); }
    expect(s.state).toBe('waiting_user');
    expect(page.picker.chips).toEqual([HERO, BOAT]);
    expect(page.picker.itemClicks).toBe(2);                              // Herodotus was picked once only
  });

  it('a sealed batch whose image was removed and cannot be put back is never sent without it: it fails after 5 attempts', async () => {
    data(await enqueue('a', 'Herodotus on a dune'));
    expect((await status('a')).state).toBe('waiting_user');
    page.picker.clearChips();
    page.picker.ignorePlus = Infinity;
    const clicks = page.picker.plusClicks;
    let s = await status('a');
    expect(s.state).toBe('waiting_user');
    expect(gateUserSubmit(page.env)).toBe('not_ready');                  // the user's press is blocked: no send without the image
    for (let i = 0; i < 60 && s.state === 'waiting_user'; i++) { clock.t += 1_000; s = await status('a'); expect(gateUserSubmit(page.env)).not.toBe('allow'); }
    expect(s.state).toBe('failed');
    expect(page.picker.plusClicks - clicks).toBe(REF_MAX_TRIES);
    expect(page.editor.textContent).toBe('');
    expect(page.sends).toEqual([]);
  });
});
