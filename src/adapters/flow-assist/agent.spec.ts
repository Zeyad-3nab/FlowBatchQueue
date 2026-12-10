// @vitest-environment happy-dom
/**
 * Flow Agent batch mode, page level: the real page logic (page.ts / agent.ts) over FakeFlowAgentPage's DOM, driven call by call
 * with a manual clock. The simulated user is switched off here (userSendAfterMs = false): presses are made explicitly with
 * gateUserSubmit, exactly as the content script does for a genuine key press or click.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { FakeFlowAgentPage } from '../../test/fakes/flow-agent-page';
import { agentModeOn, gateUserSubmit, handle, focusPrompt, ping, prepare } from './page';
import { AGENT_ABANDON_MS, AGENT_MISSING_AFTER_DONE_MS, AGENT_MISSING_HARD_MS, AGENT_QUIET_MS, AGENT_UNCONFIRMED_SEND_MS, agentWaiting } from './agent';
import { AGENT20_PROMPTS, agentRowHtml } from './fixtures/agent-validation-20';
import { agentBatchSizeOf, agentInstruction, repeatedGroups, squash, type AgentStatusReply, type CsReply } from './shared';

const data = <T>(r: CsReply): T => { if (!r.ok) throw new Error(`${r.code}: ${r.message}`); return r.data as T; };

describe('agentInstruction', () => {
  it('lists every prompt word for word, numbered, with model, aspect and exactly one output each', () => {
    const t = agentInstruction(['A red  apple.', 'A blue car.'], 'Nano Banana 2.1', '1:1');
    expect(t.split('\n')).toEqual([
      'Generate exactly 2 separate images, one image for each numbered prompt below. Use each prompt text exactly as written, word for word, without rewriting, shortening or expanding it. Use Nano Banana 2.1, aspect ratio 1:1, and exactly 1 output per prompt (2 images in total). Do not combine prompts and do not generate anything else.',
      '1. A red apple.',
      '2. A blue car.',
    ]);
  });

  it('names repeated prompts (the validated wording for prompts 10 and 11), including groups of three', () => {
    expect(agentInstruction(AGENT20_PROMPTS, 'Nano Banana 2.1', '1:1')).toContain('Prompts 10 and 11 are intentionally identical: generate one separate image for each of them.');
    expect(repeatedGroups(['a', 'b', 'a', 'c', 'a', 'b'])).toEqual([[1, 3, 5], [2, 6]]);
    expect(agentInstruction(['a', 'b', 'a', 'a', 'b'], 'M', '16:9')).toContain('Prompts 1, 3 and 4 are intentionally identical; Prompts 2 and 5 are intentionally identical: generate one separate image for each of them.');
  });

  it('a single prompt reads naturally; batch size option is clamped', () => {
    expect(agentInstruction(['x'], 'M', '1:1')).toMatch(/^Generate exactly 1 separate image, one image/);
    expect([agentBatchSizeOf({}), agentBatchSizeOf({ agentBatchSize: 5 }), agentBatchSizeOf({ agentBatchSize: 500 }), agentBatchSizeOf({ agentBatchSize: 'x' })]).toEqual([20, 5, 50, 20]);
  });
});

describe('Flow Agent batches on the page', () => {
  let clock: { t: number };
  let page: FakeFlowAgentPage;
  const send = (req: Parameters<typeof handle>[1]) => page.send(9, req, new AbortController().signal);
  const enqueue = (job: string, prompt: string, size = 20) => send({ op: 'agentEnqueue', job, prompt, model: 'Nano Banana 2.1', aspect: '1:1', size });
  const status = async (job: string) => data<AgentStatusReply>(await send({ op: 'agentStatus', job }));
  const hint = () => document.getElementById('fbq-ready-hint')?.textContent ?? '';

  beforeEach(() => {
    clock = { t: 1_000_000 };
    page = new FakeFlowAgentPage(() => clock.t);
    page.userSendAfterMs = false;
  });

  it('Agent mode is detected by its "Agent settings" button even though aria-pressed stays false (live behaviour)', async () => {
    expect(agentModeOn(document)).toBe(false);
    document.querySelector<HTMLButtonElement>('button[aria-label="Flow Agent"]')!.click();
    expect(document.querySelector('button[aria-label="Flow Agent"]')!.getAttribute('aria-pressed')).toBe('false');
    expect(agentModeOn(document)).toBe(true);
  });

  it('collects, then seals after the quiet time: Agent mode on, the instruction in the box, focus and hint; nothing is sent', async () => {
    for (const [i, p] of AGENT20_PROMPTS.slice(0, 3).entries()) data(await enqueue(`j${i}`, p));
    expect((await status('j0')).state).toBe('queued');
    clock.t += AGENT_QUIET_MS;
    const s = await status('j0');
    expect(s).toMatchObject({ state: 'waiting_user', sealedNow: true, batch: { seq: 1, count: 3, sent: false } });
    expect(page.agentMode).toBe(true);
    expect(squash(page.editor.textContent ?? '')).toBe(squash(agentInstruction(AGENT20_PROMPTS.slice(0, 3), 'Nano Banana 2.1', '1:1')));
    expect(hint()).toMatch(/Flow Agent batch 1 \(3 prompts\) is ready/);
    expect(data(await send({ op: 'focus' }))).toEqual({ focused: true });
    expect((await status('j1')).state).toBe('waiting_user');                 // sealed once; other jobs just see it
    expect(page.sends).toHaveLength(0);
  });

  it('a full batch seals at once; a second batch waits until the first is resolved', async () => {
    data(await enqueue('a', 'one', 2)); data(await enqueue('b', 'two', 2));
    expect((await status('a')).state).toBe('waiting_user');
    data(await enqueue('c', 'three', 2));
    clock.t += AGENT_QUIET_MS;
    expect((await status('c')).state).toBe('queued');                       // batch 1 not sent/resolved yet
    expect(gateUserSubmit(page.env)).toBe('allow');
    expect((await status('c')).state).toBe('queued');
  });

  it('the genuine send is recorded once; a second press, a held key, or Flow not ready are blocked', async () => {
    data(await enqueue('a', 'one', 1));
    await status('a');
    expect(gateUserSubmit(page.env, { repeat: true })).toBe('duplicate');
    document.querySelector<HTMLButtonElement>('button[aria-label="Start generation"]')!.disabled = true;
    expect(gateUserSubmit(page.env)).toBe('not_ready');
    document.querySelector<HTMLButtonElement>('button[aria-label="Start generation"]')!.disabled = false;
    expect(gateUserSubmit(page.env)).toBe('allow');
    expect(gateUserSubmit(page.env)).toBe('duplicate');                     // Flow has not emptied the box yet
    expect(hint()).toMatch(/already sent/);
  });

  it('a send that Flow did not take (instruction still there, no activity) goes back to waiting', async () => {
    data(await enqueue('a', 'one', 1));
    await status('a');
    gateUserSubmit(page.env);
    expect((await status('a')).state).toBe('generating');
    clock.t += AGENT_UNCONFIRMED_SEND_MS + 1;
    expect(await status('a')).toMatchObject({ state: 'waiting_user', note: expect.stringMatching(/did not take the send/) });
    expect(agentWaiting(page.env)).toBeDefined();
  });

  it('the Agent finishing is only a hint: a prompt without a row becomes missing 3 min later, not done', async () => {
    data(await enqueue('a', 'one', 2)); data(await enqueue('b', 'two', 2));
    await status('a');
    page.userSendAfterMs = 0;
    page.dropOnSend = { 0: [2] };
    await status('a');                                                       // the user sends; the Agent works
    clock.t += page.generationMs + page.spreadMs + 2_000;
    expect((await status('a')).state).toBe('done');
    expect(page.panelText).toMatch(/All 2 images have been generated/);
    expect((await status('b')).state).toBe('generating');                   // the Agent's words do not complete it
    clock.t += AGENT_MISSING_AFTER_DONE_MS + 1;
    expect(await status('b')).toMatchObject({ state: 'missing', tries: 1 });
    expect(data(await enqueue('b', 'two', 2))).toMatchObject({ batch: 2 }); // re-queued into the next batch
  });

  it('Flow keeps only ~10 result rows in the page (virtualised list): results further down are found by scrolling, and downloaded', async () => {
    page.virtualise(10);
    const prompts = AGENT20_PROMPTS.slice(0, 12);
    for (const [i, p] of prompts.entries()) data(await enqueue(`j${i}`, p, 12));
    await status('j0');
    page.userSendAfterMs = 0;
    await status('j0');                                                      // the user sends; the Agent makes all 12
    clock.t += page.generationMs + page.spreadMs + 2_000;
    await status('j0');
    expect(page.panelText).toMatch(/All 12 images have been generated/);
    expect(document.querySelectorAll('.batch-container')).toHaveLength(10);  // two rows are not in the page
    const got = new Map<string, string[]>();
    for (const [i] of prompts.entries()) {
      const r = await status(`j${i}`);
      expect(r.state, `j${i}`).toBe('done');
      if (r.state === 'done') got.set(`j${i}`, r.mediaIds);
    }
    expect(new Set([...got.values()].flat()).size).toBe(12);                // one result each, none shared
    expect(page.scrollTop).toBe(0);                                         // the list is put back where it was
    // the oldest result is out of the page again; its download scrolls to it first
    const oldest = page.rowIds.length ? [...got.values()].flat().find(id => !page.rowIds.includes(id))! : '';
    expect(oldest).toBeTruthy();
    expect(data(await send({ op: 'download', mediaId: oldest }))).toEqual({ clicked: true });
    expect(page.downloads).toContain(oldest);
  });

  it('a batch the Agent has finished no longer holds up the next one while a result is still missing (live: "10/11" held 3 batches)', async () => {
    data(await enqueue('a', 'one', 2)); data(await enqueue('b', 'two', 2));
    await status('a');
    page.userSendAfterMs = 0;
    page.dropOnSend = { 0: [2] };
    await status('a');
    clock.t += page.generationMs + page.spreadMs + 2_000;
    expect((await status('a')).state).toBe('done');
    page.userSendAfterMs = false;
    data(await enqueue('c', 'three', 2));
    clock.t += AGENT_QUIET_MS;
    expect(await status('c')).toMatchObject({ state: 'waiting_user', batch: { seq: 2, count: 1 } });
    expect((await status('b')).state).toBe('generating');                   // still looked for until its deadline
    clock.t += AGENT_MISSING_AFTER_DONE_MS + 1;
    expect((await status('b')).state).toBe('missing');
  });

  it('an earlier batch\'s "generated" reply still in the chat does not finish the next batch, nor let a third one go while the Agent works', async () => {
    data(await enqueue('a', 'one', 1));
    await status('a');
    page.userSendAfterMs = 0;
    await status('a');
    clock.t += page.generationMs + page.spreadMs + 2_000;
    expect((await status('a')).state).toBe('done');
    expect(page.panelText).toMatch(/have been generated/);                  // stays in the chat history
    page.userSendAfterMs = false;
    data(await enqueue('b', 'two', 1));
    clock.t += AGENT_QUIET_MS;
    expect((await status('b')).state).toBe('waiting_user');
    expect(gateUserSubmit(page.env)).toBe('allow');                         // sent; the Agent shows no progress line yet
    page.editor.textContent = '';
    clock.t += 3_000;
    expect((await status('b')).state).toBe('generating');
    data(await enqueue('c', 'three', 1));
    clock.t += AGENT_QUIET_MS;
    expect(await status('c')).toMatchObject({ state: 'queued', note: expect.stringMatching(/batch 2 to finish/) });
    expect(page.editor.textContent).toBe('');                               // nothing written into the box meanwhile
    page.say('Here is your generated image based on the prompt.');          // a NEW reply: batch 2 is finished
    clock.t += AGENT_QUIET_MS;
    await status('b');
    expect((await status('c')).state).toBe('waiting_user');
  });

  it('without any completion hint, the hard deadline after sending applies', async () => {
    data(await enqueue('a', 'one', 1));
    await status('a');
    gateUserSubmit(page.env);
    document.querySelector('.agent-chat-panel')!.textContent = 'progress_activity Generating 1 image…';
    page.editor.textContent = '';                                            // Flow took it
    await status('a');
    clock.t += AGENT_MISSING_HARD_MS - 1000;
    expect((await status('a')).state).toBe('generating');
    clock.t += 2000;
    expect((await status('a')).state).toBe('missing');
  });

  it('a quota toast after the Agent finished fails the prompts that have no result as quota (requeue + pause upstream)', async () => {
    data(await enqueue('a', 'one', 1));
    await status('a');
    page.userSendAfterMs = 0; page.dropOnSend = { 0: [1] };
    await status('a');
    clock.t += page.generationMs + page.spreadMs + 2_000;
    await status('a');
    const t = document.createElement('mat-snack-bar-container'); t.textContent = 'You are out of credits'; document.body.append(t);
    expect(await status('a')).toMatchObject({ state: 'failed', kind: 'quota' });
  });

  it('an unsent batch whose jobs were stopped no longer holds up the next batch (its instruction is cleared)', async () => {
    data(await enqueue('a', 'one', 1));
    expect((await status('a')).state).toBe('waiting_user');                 // in the box; the user never sends it
    clock.t += 5_000;
    data(await enqueue('c', 'three', 1));
    const q = await status('c');
    expect(q).toMatchObject({ state: 'queued', note: expect.stringMatching(/Waiting for Flow Agent batch 1.*press Enter/) });
    clock.t += AGENT_ABANDON_MS;                                             // 'a' is no longer polled (stopped in the panel)
    const s = await status('c');
    expect(s).toMatchObject({ state: 'waiting_user', batch: { seq: 2, count: 1 } });
    expect(page.editor.textContent).toBe(agentInstruction(['three'], 'Nano Banana 2.1', '1:1'));
    expect((await status('a')).state).toBe('lost');                        // if it ever asks again, the adapter re-queues it
    expect(page.sends).toHaveLength(0);
  });

  it('a stopped prompt leaves a sealed batch: the instruction is written again with the prompts still followed', async () => {
    data(await enqueue('a', 'one', 2)); data(await enqueue('b', 'two', 2));
    expect((await status('a')).state).toBe('waiting_user');
    clock.t += AGENT_ABANDON_MS + 1;
    expect((await status('b')).state).toBe('waiting_user');
    expect(page.editor.textContent).toBe(agentInstruction(['two'], 'Nano Banana 2.1', '1:1'));
  });

  it('batches from another project in the same tab are dropped; a sent one there is given up, not waited for', async () => {
    const href = page.env.href;
    page.env.href = () => 'https://flow.google.com/project/aaaaaaaa-0000-4000-8000-000000000001';
    data(await enqueue('a', 'one', 1));
    await status('a');
    gateUserSubmit(page.env);                                                 // sent in the other project
    page.editor.textContent = '';
    data(await enqueue('x', 'two', 1));                                       // collected there, never sealed
    page.env.href = href;                                                     // the user opens another project in this tab
    page.editor.textContent = '';
    data(await enqueue('c', 'three', 1));
    expect(await status('c')).toMatchObject({ state: 'waiting_user', batch: { count: 1 } });
    expect((await status('a')).state).toBe('missing');
  });

  it('a sent batch in this project is not given up while its job is paused (its images may still come)', async () => {
    data(await enqueue('a', 'one', 1));
    await status('a');
    expect(gateUserSubmit(page.env)).toBe('allow');
    document.querySelector('.agent-chat-panel')!.textContent = 'progress_activity Generating 1 image…';
    page.editor.textContent = '';                                            // Flow took it
    clock.t += AGENT_ABANDON_MS + 1;
    data(await enqueue('c', 'three', 1));
    expect(await status('c')).toMatchObject({ state: 'queued', note: expect.stringMatching(/batch 1 to finish/) });
    expect((await status('a')).state).toBe('generating');
  });

  it('a sent batch whose jobs were stopped is settled on the page, so the next batch is written (live 2026-12-03)', async () => {
    data(await enqueue('a', 'one', 2)); data(await enqueue('b', 'two', 2));
    await status('a');
    expect(gateUserSubmit(page.env)).toBe('allow');
    document.querySelector('.agent-chat-panel')!.textContent = 'progress_activity Generating 2 images…';
    page.editor.textContent = '';                                            // Flow took it
    await status('a');
    const scroller = document.querySelector('.scroller')!;
    const tmp = document.createElement('div');
    tmp.innerHTML = agentRowHtml('e1e1e1e1-0000-4000-8000-00000000000a', 'one');
    scroller.prepend(tmp.firstElementChild!);                                 // 'one' arrived; 'two' never does
    data(await enqueue('c', 'three', 1));                                     // a and b are no longer polled from here on
    clock.t += AGENT_ABANDON_MS + 1;
    expect(await status('c')).toMatchObject({ state: 'queued', note: expect.stringMatching(/batch 1 to finish/) });
    clock.t += AGENT_MISSING_AFTER_DONE_MS;
    expect(await status('c')).toMatchObject({ state: 'waiting_user', batch: { seq: 2 } });
    const r = await status('a');                                              // if 'a' resumes, it gets its own image back
    expect(r).toMatchObject({ state: 'done' });
    expect((await status('b')).state).toBe('missing');
  });

  it('a stopped batch whose send Flow never took is cleared at once (the instruction stays in the box, no activity)', async () => {
    data(await enqueue('a', 'one', 1));
    await status('a');
    expect(gateUserSubmit(page.env)).toBe('allow');                         // recorded, but Flow did not take it
    data(await enqueue('c', 'three', 1));
    clock.t += AGENT_ABANDON_MS + 1;
    expect(await status('c')).toMatchObject({ state: 'waiting_user', batch: { seq: 2 } });
    expect(page.editor.textContent).toBe(agentInstruction(['three'], 'Nano Banana 2.1', '1:1'));
  });

  it('cancel before sending removes the prompt from the instruction; the last one clears the box; after sending it is refused', async () => {
    data(await enqueue('a', 'one', 2)); data(await enqueue('b', 'two', 2));
    await status('a');
    data(await send({ op: 'agentCancel', job: 'a' }));
    expect(page.editor.textContent).toBe(agentInstruction(['two'], 'Nano Banana 2.1', '1:1'));
    data(await send({ op: 'agentCancel', job: 'b' }));
    expect(page.editor.textContent).toBe('');
    data(await enqueue('c', 'three', 1));
    await status('c');
    gateUserSubmit(page.env);
    const r = await send({ op: 'agentCancel', job: 'c' });
    expect(r).toMatchObject({ ok: false, code: 'REFUSED' });
  });

  it('enqueue is idempotent for a waiting job (lost reply) and refuses a batch with other settings', async () => {
    const a = data(await enqueue('a', 'one'));
    expect(data(await enqueue('a', 'one'))).toEqual(a);
    const other = await send({ op: 'agentEnqueue', job: 'b', prompt: 'two', model: 'Nano Banana Pro', aspect: '16:9', size: 20 });
    expect(other).toMatchObject({ ok: false, code: 'BUSY' });
  });

  it('our own unsent instruction does not make the prompt box "busy"; the classic prepare refuses to overwrite it', async () => {
    data(await enqueue('a', 'one', 1));
    await status('a');
    expect(ping(page.env).busy).toBe(false);
    await expect(prepare(page.env, { prompt: 'x', modelLabel: 'Nano Banana 2.1', aspect: '1:1', jobLabel: 'p' })).rejects.toMatchObject({ code: 'BUSY' });
    expect(focusPrompt(page.env)).toEqual({ focused: true });
  });

  it('a rerun of identical prompts: the unsent batch takes the press, not the earlier sent one', async () => {
    data(await enqueue('a', 'one', 1));
    await status('a');
    expect(gateUserSubmit(page.env)).toBe('allow');
    page.editor.textContent = '';
    data(await enqueue('a2', 'one', 1));
    clock.t += AGENT_QUIET_MS;
    document.querySelector('.agent-chat-panel')!.textContent = 'All 1 images have been generated';
    await status('a');                                                       // batch 1 resolves (missing later) …
    clock.t += AGENT_MISSING_HARD_MS + 1;
    await status('a2');                                                       // a2 is still followed (polled) all along
    await status('a');
    expect((await status('a2')).state).toBe('waiting_user');                 // … then batch 2 (same text) is written
    expect(gateUserSubmit(page.env)).toBe('allow');
  });
});

describe('Flow layouts (live 2026-11-30 and 2026-12-01)', () => {
  it('Agent mode detection: switch layout off/on, side-panel layout, no Agent', () => {
    new FakeFlowAgentPage(() => 0, 'switch');
    expect(agentModeOn(document)).toBe(false);
    document.querySelector<HTMLButtonElement>('button[aria-label="Flow Agent"]')!.click();
    expect(agentModeOn(document)).toBe(true);
    new FakeFlowAgentPage(() => 0, 'panel');
    expect(agentModeOn(document)).toBe(true);                                  // no switch; the box sits in the Agent panel
    new FakeFlowAgentPage(() => 0, 'none');
    expect(agentModeOn(document)).toBe(false);
  });

  it('an "Agent settings" button elsewhere on the page (not around the prompt box) does not mean Agent mode', () => {
    new FakeFlowAgentPage(() => 0, 'switch');
    const stray = document.createElement('button'); stray.setAttribute('aria-label', 'Agent settings');
    document.querySelector('.scroller')!.append(stray);                         // e.g. inside the results area
    expect(agentModeOn(document)).toBe(false);
  });

  it('Enter/Generate modes in the side-panel layout: a clear "only the Agent chat" message, before touching Flow\'s settings', async () => {
    const page = new FakeFlowAgentPage(() => 0, 'panel');
    let settingsClicks = 0;
    document.querySelector('button[aria-label="Settings trigger"]')!.addEventListener('click', () => { settingsClicks++; });
    await expect(prepare(page.env, { prompt: 'x', modelLabel: 'Nano Banana 2.1', aspect: '1:1', jobLabel: 'p' }))
      .rejects.toMatchObject({ code: 'NO_SESSION', message: expect.stringMatching(/Flow shows only the Flow Agent chat/) });
    expect(settingsClicks).toBe(0);
  });

  it('the Agent panel text is read from the Agent\'s own container, without the instruction being typed', async () => {
    const { agentPanelText } = await import('./agent');
    const page = new FakeFlowAgentPage(() => 0, 'panel');
    page.say('Something went wrong. Please try again.');
    page.editor.textContent = 'Generate exactly 2 separate images';
    const t = agentPanelText(document);
    expect(t).toMatch(/Something went wrong\. Please try again\./);
    expect(t).not.toMatch(/Generate exactly/);
  });
});

describe('Flow Agent detection when the layout changes (ui.ts fallbacks)', () => {
  const pageWith = (layout: 'switch' | 'panel' | 'none', clock = { t: 1_000_000 }) => {
    const page = new FakeFlowAgentPage(() => clock.t, layout);
    page.userSendAfterMs = false;
    const send = (req: Parameters<typeof handle>[1]) => page.send(9, req, new AbortController().signal);
    return { page, clock, send };
  };

  it('the panel layout is still detected when "Agent settings" is renamed ("Open session history" remains)', () => {
    new FakeFlowAgentPage(() => 0, 'panel');
    document.querySelector('button[aria-label="Agent settings"]')!.setAttribute('aria-label', 'Session settings');
    expect(agentModeOn(document)).toBe(true);
    document.querySelector('button[aria-label="Open session history"]')!.setAttribute('aria-label', 'History');
    expect(agentModeOn(document)).toBe(false);                                 // nothing left to recognise: not guessed
  });

  it('a stray "Open session history" in the results list is not Agent mode, even when rows lose ".batch-container"', () => {
    new FakeFlowAgentPage(() => 0, 'switch');
    for (const r of document.querySelectorAll('.batch-container')) r.className = 'row';
    const stray = document.createElement('button'); stray.setAttribute('aria-label', 'Open session history');
    document.querySelector('flow-batch-info')!.append(stray);
    expect(agentModeOn(document)).toBe(false);
  });

  it('no Agent panel: the batch stays collected with a clear note; nothing is written or sent', async () => {
    const { page, clock, send } = pageWith('none');
    data(await send({ op: 'agentEnqueue', job: 'j1', prompt: 'a red apple', model: 'Nano Banana 2.1', aspect: '1:1', size: 20 }));
    clock.t += AGENT_QUIET_MS + 1;
    expect(data<AgentStatusReply>(await send({ op: 'agentStatus', job: 'j1' })))
      .toMatchObject({ state: 'queued', note: expect.stringMatching(/^Flow Agent is not available in the Flow tab/) });
    expect(page.editor.textContent).toBe('');
  });

  it('an Agent panel that renders late: the next status poll finds it and writes the batch instruction (the user still sends)', async () => {
    const { page, clock, send } = pageWith('none');
    data(await send({ op: 'agentEnqueue', job: 'j1', prompt: 'a red apple', model: 'Nano Banana 2.1', aspect: '1:1', size: 20 }));
    clock.t += AGENT_QUIET_MS + 1;
    expect(data<AgentStatusReply>(await send({ op: 'agentStatus', job: 'j1' })).state).toBe('queued');
    const marker = document.createElement('button');                       // Flow finishes rendering the Agent controls
    marker.setAttribute('aria-label', 'Agent settings');
    document.querySelector('flow-prompt-box')!.append(marker);
    clock.t += 1_000;
    const s = data<AgentStatusReply>(await send({ op: 'agentStatus', job: 'j1' }));
    expect(s).toMatchObject({ state: 'waiting_user', sealedNow: true });
    expect('note' in s ? s.note : undefined).toBeUndefined();
    expect(squash(page.editor.textContent ?? '')).toContain(squash('1. a red apple'));
    expect(agentWaiting(page.env)).toBeDefined();                              // waits for the user's own press
  });
});
