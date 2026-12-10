# Google Flow assisted mode (v0.2.0)

Generates images with **your own Google Flow account and plan**, driven from the Flow Batch Queue side panel.

## Why "assisted"

The live spike (2026-11-21, `g1-route-b-spike.md`) showed:

- Flow accepts script input for the prompt box and for every setting (model, aspect, count).
- Flow **ignores a script click on Generate**: no request is sent. The only ways around that are synthesising other event
  types until one passes, or trusted input through `chrome.debugger`. Both defeat a check Flow has deliberately put there, so this
  extension does neither.
- A script click on a result's **Download** button works and yields the original file (JPEG with Google's C2PA/SynthID
  provenance metadata, which is kept).

So the extension does everything except the Generate press: **one click per prompt is yours**.

## How a batch runs

1. You open a project at `https://flow.google.com/project/…` (signed in) and keep that tab open.
2. In the side panel → Compose, pick a **Generator** "Google Flow: Nano Banana 2.1 / Pro / 2 Lite", an aspect (16:9, 4:3,
   1:1, 3:4, 9:16) and the number of variants per prompt (each variant is one Flow generation with "x1"). The green box shows
   whether the Flow tab is ready.
3. Start. For each job the extension, in the Flow tab:
   - checks that no Flow pop-up is open and the prompt box is free;
   - selects Image, the aspect, x1 and the model in Flow's settings panel, and turns Flow Agent off;
   - writes the prompt into the prompt box, outlines Generate in green and shows "Flow Batch Queue: prompt N is ready.
     Press Generate.";
   - records which results already exist.
4. **You press Enter** (single-keystroke mode, below) or **Generate** (fallback mode).
5. The extension sees the new result row for that prompt, presses that row's Download button, reads the original file from
   Flow's own download, cancels Flow's copy, and saves the file through the queue's Download Manager as
   `Downloads\FlowBatch\Images\batch_…\001.jpg` (your naming setting). Thumbnails, history, ZIP export and restore work as
   for any batch.
6. The next prompt is prepared. Jobs run **one at a time** (one prompt box).

### Single-keystroke mode ("Start each image with: Enter key (auto-focus)", the default)

How Flow handles Enter (read from Flow's ProseMirror keymap on 2026-11-30): plain **Enter** in the prompt box emits the
same `submit` as the Generate button; **Shift+Enter** inserts a line break; Ctrl/Alt/Meta+Enter are not bound to submit.

- When a prompt is prepared, the extension makes the Flow tab the active tab, raises its window (Windows may only flash
  the taskbar button if another app has focus), and puts the caret at the end of the prompt box.
- The box pulses green and the hint says "prompt N is ready. Press Enter ⏎ to generate." If focus leaves the box, the
  outline turns amber and the hint says "Click here (or the prompt box), then press Enter"; clicking the hint refocuses.
  Coming back to the tab refocuses the box unless you are typing in another field.
- **Your Enter press does the generating.** The extension never dispatches keys or clicks. It only watches genuine
  (`isTrusted`) presses and **blocks** one, so Flow never sees it, when:
  - the prompt was already sent (a second Enter, or a held key's auto-repeat);
  - an earlier prompt of ours is still generating (for up to 3 min, e.g. from a second batch);
  - Generate is disabled or a Flow dialog is open.
  Presses about text you typed yourself are left alone.
- If Flow did not take the press (the prompt is still in the box after 6 s, with no new row and no error), the job waits
  for Enter again. Nothing was generated, so there is no duplicate.
- **Fallback:** choose "Generate button" for the original workflow (no tab switching or focusing; press Generate).

### Flow Agent batch mode ("Start each image with: Flow Agent batch (one Enter per batch)")

Uses Flow's own, built-in **Flow Agent** (the "Flow Agent" switch in the prompt box). Validated live on 2026-11-30 with 5
and 20 prompts: one Agent message produced exactly one image per prompt, each row showing the prompt word for word, with
no confirmation asked ("Confirm before generating" left at Always), results in parallel and out of order, all downloadable
as the original JPEG.

**What you do: press Enter (or Flow's send arrow) once per batch.** Nothing else. The extension never sends the message.

1. Each queued prompt is collected on the Flow page into the current batch ("Flow Agent batch 1: 7 of up to 20 prompts
   collected"). Batch size: **Prompts per Agent batch** (5, 10, 20 (default), 30, 50).
2. When the batch is full, or no prompt joined it for 3 s, and the previous batch is fully resolved, and the prompt box is
   empty: the extension switches Flow Agent on, writes **one instruction** into the Agent box, brings the Flow tab forward
   and puts the caret in it. The instruction lists every prompt word for word, numbered, and asks for exactly 1 image per
   prompt with the batch's model and aspect ratio. Identical prompts are named ("Prompts 10 and 11 are intentionally
   identical: generate one separate image for each of them."). Hint: "Flow Agent batch 1 (20 prompts) is ready. Press
   Enter ⏎ (or the send arrow) to send it to Flow Agent."
3. **You send it.** Your genuine press is recognised (`isTrusted` only); a second press, a held key, or a press while
   Flow's send is disabled is blocked. If the instruction is still in the box 8 s later with no Agent activity, Flow did not
   take it and the batch waits for you again.
4. Every job then waits for **its own** result: a new row showing **exactly** its prompt, claimed by that job only. Progress:
   "Flow Agent batch 1: 14/20 images received".
5. Each claimed result goes through the normal path: Download button → original JPEG (preview check, preview fallback per
   File quality) → Download Manager naming → history → ZIP.

**Matching (all modes).** Results are claimed one-to-one in page memory: a result belongs to at most one job, a job takes
at most one result, and a job re-polling gets the same result back. Identical prompts therefore get different rows, never
the same image twice (the validation batch's two "yellow rubber duck" rows: 8ebf34a9 and 9e0b6f2a). A claim belongs to
one submission: a restored or retried job is a new submission and never gets its earlier image back.

**What the Agent says is only a hint.** "All 20 images have been generated" never completes a job. It starts the
**missing-result timer**: a prompt without its row 3 min later (or 15 min after sending if no completion text was seen) is
**missing** and goes into the next batch. Missing in 2 batches ⇒ the job fails ("Flow Agent made no image for this prompt
in 2 batches"; CONTENT_POLICY when the Agent's reply reads like a refusal).

**Rewritten prompts.** A row whose prompt is not exactly one of the batch's prompts is never saved under a job. It is
counted and shown ("1 result matches no prompt (rewritten by the Agent?) and is not saved"); the affected prompt becomes
missing and is retried.

**Extra duplicates.** A second row for an already-claimed prompt is ignored.

**Flow layouts.** Two live layouts are supported. On 2026-11-30 the prompt box had a "Flow Agent" switch. On 2026-12-01 Flow
Agent is a chat panel on the right ("Open session history", "Agent settings") holding the only prompt box, with no switch.
Agent mode is recognised when the prompt box sits in the same container as "Agent settings" (the switch's aria-pressed
cannot be trusted). In the panel layout the batch is written into the Agent panel. If neither exists, the prompts wait with
"Flow Agent is not available in the Flow tab. Open the Flow Agent panel…". In the panel layout the Enter / Generate modes
stop with "Flow shows only the Flow Agent chat…" instead of typing a single prompt into the Agent.

**Agent error replies.** On 2026-12-01 the Agent answered a batch with "Something went wrong. Please try again." A NEW error
reply after the send (older ones in the chat history do not count) is detected. Results that did arrive are kept. The
prompts still without a row get 20 s, then go into the next batch ("Flow Agent replied with an error in Flow Agent batch 1
("Something went wrong. Please try again."); … Press Enter again when it is ready"). A second error for the same prompts
fails them with the Agent's words. The extension does not know why the Agent failed; nothing is retried without your press.

**Refusals.** A result row showing an error keeps the existing classification (policy ⇒ fails, quota ⇒ back to the queue
and pause, rate ⇒ retried later). After the Agent finished, a new "out of credits" / "too many requests" message fails the
prompts that still have no row with that classification.

**Stop / cancel** before you send: the prompt is taken out of the instruction (the box is cleared when none is left).
After sending, a prompt cannot be cancelled in Flow.

### Accuracy rules

- **Right image.** A result counts only if it is new since the prompt was prepared and the prompt was actually submitted.
  While the prompt still sits unsent in the box, matching results (for example an older run of the same prompt) are
  ignored. A row with exactly the prompt wins over a truncated row of another prompt that starts the same. The captured
  original must look like that result's preview (64-bit perceptual hash, at most 12 bits apart). Otherwise it is refused
  and Flow's own download continues normally.
- **Original file.** Flow's Download button is tried twice. With **File quality: Original (preview if needed)** the WebP
  preview is saved if both tries fail, and the job shows "Saved Flow's preview (WebP), not the original file". With
  **Original only** the preview is never saved. The download is retried through the Download Manager and ends as a failed
  download if the original stays unreadable.
- **Errors.** Only error messages that appear after the prompt was prepared count. Each message is classified:
  policy/safety ⇒ the job fails (CONTENT_POLICY, no retry). Out of credits or a limit ⇒ the job goes back to the queue and
  the batch pauses (QUOTA_EXHAUSTED); press Resume when you have credits. "Too many requests" ⇒ the job is retried
  automatically after a backoff (you press Generate again). Anything else ⇒ the job fails and you can retry it.
- **Style.** "Before every prompt" / "After every prompt" wrap the same words around each prompt in the batch. They are
  stored in the batch config, so Run again and Restore keep them.

### Reference images (`@name`)

A prompt can carry reference images ("ingredients" in Flow). The extension attaches them with Flow's own **+ (Add
ingredients)** picker before it writes the prompt; you still press Enter or Generate yourself.

- **An image from your Flow project.** The side panel's **Reference images** card (shown for Flow image batches) lists every
  `@name` in your prompts with **In Flow** / **Not in Flow**, and an **Upload…** button for each (plus a free name field;
  left empty, the picture's file name without its extension is the name: `Kanena.jpg` → `@Kanena`, `Ramesses III.png` → `@[Ramesses III]`).
  Upload sends the picture to the Flow project open in your Flow tab as `<name>.png` (or .jpg, .webp…) through Flow's
  own **+ → Upload media**; Flow titles uploads by file name, so `@Herodotus` finds `Herodotus.png`. If the project already
  has an image of that name, nothing is uploaded unless you press **Replace…** (the newest image of a name is used).
  Uploading by hand in Flow works too (upload it and **Rename** it to the name). The title is matched ignoring case and
  an image extension. Two words: `@[Old Man]`. Videos do not count. PNG, JPEG, WebP, GIF or HEIC, up to 20 MB.
  Live 2026-12-02: a file given to Flow's upload input appeared in the project within ~1 s, titled with its file name,
  and stayed after a reload. The extension's press on "Upload media" never opens the system file dialog: Chrome does not
  let a script click open it, and the extension waits while you are actively clicking in the Flow tab.
- **The result of an earlier prompt in the batch.** `#hero` on one prompt and `@hero` in a later one: the later prompt waits
  for the first, then attaches that exact result (found in the picker by its image URL).
- **In the prompt text** the tag becomes the plain name: `@Herodotus standing at the bow` is sent as `Herodotus standing at
  the bow`.
- **Checked before the batch starts.** Loading a batch looks up every `@name` in the open Flow project and stops with
  "there is no image named "Herodotus" in the open Flow project…" if one is missing. If no Flow tab is open at that moment,
  the check happens when the prompt is prepared instead (the job then fails with the same message).
- **When Flow's picker does not react (Flow Agent batches).** The picker not opening, or no image appearing after the pick,
  is one failed attempt. The next attempt waits 2 s, then 4 s, 8 s and 16 s; nothing is pressed in between, and images
  already attached stay attached. After 5 failed attempts the batch's prompts fail with "Flow's page did not react in 5
  attempts. Open the Flow tab (reload it if needed), keep it in front, then retry this prompt": retry them from the side
  panel. While the Flow tab is in the background, or the keyboard focus is outside the Flow page (in the side panel or
  another window; live 2026-12-08 Flow's picker ignored the pick then), nothing is pressed and no attempt is used: the job
  says what to do ("Click once inside the Flow page…") and the extension brings the tab forward once per batch. A batch is never written or sent without
  its images.
- **Checked when attached.** Each attached image is compared with the picked asset (same image URL). If Flow does not attach
  it, the job reports it instead of sending the prompt without it.
- **Flow Agent batches.** One Agent message carries one set of images, so prompts are grouped by their references: prompts
  with `@Herodotus` go in one batch with his image attached and a line telling the Agent to use it for every image; prompts
  without references go in a batch with no images. If you remove an attached image before sending, it is attached again,
  and the send is blocked until it is back.
- **Your own images are never touched.** If you attached an image yourself, the extension does not remove it and does not
  send a batch with it: the batch waits ("…images attached that the extension did not add…") until you remove it.
- At most 5 images per prompt (Flow does not document its own limit; the extension keeps it small).

## Safety properties

| Situation | Behaviour |
|---|---|
| No Flow project tab, a pop-up is open, or the prompt box holds your own text | Batch pauses ("Waiting for Google Flow"). It resumes by itself within ~30 s once fixed. |
| Service worker restarts or the browser restarts while waiting or generating | Nothing is re-prepared or resubmitted. The job is matched to its result row when it appears. |
| Flow tab reloaded before you pressed Generate | The prompt is written back ("Prompt restored"). Flow was never asked, so no duplicate. |
| You never press Generate | After 30 min the job times out and its prompt is cleared. It is retried later like any timeout. |
| Stop while a prompt waits for you | The prompt is cleared from Flow; nothing is generated. |
| Flow shows a failure for the generation | The job fails with Flow's message (content-policy wording ⇒ CONTENT_POLICY). "Retry" prepares it again. |
| The original download cannot be read | The full-size **WebP preview** is saved instead (file ends `.webp`). Flow's own download continues to your normal Downloads folder. |
| A submit reply is lost | Prepare is retried. It reuses the prompt already in the box; it never generates by itself. |

Never done: calling Flow's private endpoints, touching reCAPTCHA or page tokens, synthesising the Generate click, using
`chrome.debugger`, removing watermarks or provenance metadata. These are enforced by guard tests in
`src/core/engine/engine-extra.spec.ts`.

## Permissions (manifest)

`sidePanel, storage, unlimitedStorage, downloads, alarms, offscreen` + host permission `https://flow.google.com/*` and one
content script on that origin. No `scripting`, `tabs`, `debugger`, `webRequest`, `cookies`.

## Known limits

- Video and Flow upscales are not supported in this mode yet. Reference images must be in the open Flow project (the
  picker is per project). Uploads go into the project open in the Flow tab at that moment.
- Reference images were built from the live picker seen on 2026-12-02 but not yet run end to end in a real Flow tab: in
  particular, whether Flow Agent follows the attached images for every prompt of a batch, and whether Flow keeps or clears
  the images after a send (both cases are handled).
- Result detection relies on Flow's current page structure (`.batch-container` rows, `data-media-id`, button labels
  "Start generation", "Settings trigger", "Select model family", "Download"). Every selector lives in one table,
  `FLOW_UI` in `src/adapters/flow-assist/ui.ts`, with fallbacks for markup seen live (Flow's `flow-*` component tags,
  ARIA roles, "Open session history" for the Agent panel). If a Flow redesign removes an element, the job's error or the
  batch's pause names it and what was looked for (e.g. "Flow's Generate button was not found … (looked for: …)"); fix it
  by updating that table.
- A very long prompt is matched on the part Flow shows. Two queued prompts that share their first ~70 characters could be
  confused if both are generating at once (they never are: one job at a time). Flow Agent batches match exact text only.
- Flow Agent batch mode, not yet validated live by the extension itself (the 5- and 20-prompt runs were done by hand
  with the same instruction): how the Agent reacts to a refused prompt inside a batch, the daily limit on Agent queries,
  and batches larger than 20. The Agent's chat is read through a loose selector and only as a hint; if Flow changes it,
  missing results are detected by the 15-minute deadline instead of 3 minutes after completion.
- Flow Agent batch mode needs the prompt box empty to write a batch; text you type there pauses the next batch until
  cleared.
- Failure detection is heuristic (error words in a result row or toast). If Flow shows an error the extension does not
  recognise, the job keeps waiting until its 30-minute timeout.

## Manual verification (one real image)

Do this in a Chrome profile signed in to Flow. Spends one generation (Flow showed "0 credits" for Nano Banana 2.1 on this
account on 2026-11-21; check the cost in Flow's settings panel before pressing Generate).

1. `npm run build`, then `chrome://extensions` → Developer mode → **Load unpacked** → `FlowBatchQueue\dist`
   (or **Reload** if it was loaded before).
2. Open `https://flow.google.com`, open a project. **Reload the Flow tab once** so the new content script is present.
   Close any "what's new" pop-up.
3. Click the extension icon → side panel → **Compose**. Generator: *Google Flow: Nano Banana 2.1*, Aspect 1:1, Variants 1.
   The status box should turn green ("Google Flow tab ready").
4. Prompt: `a red apple on a white table`. Click **Start batch**.
5. In the Flow tab, check:
   - the prompt box contains the prompt;
   - the settings chip shows Nano Banana 2.1, the square icon and x1;
   - Generate has a green outline, and the hint "prompt 1 is ready. Press Generate." is visible.
6. In Flow's settings panel, confirm the cost line. Close the panel, then **press Generate yourself**.
7. Queue tab: the job shows "Generating in Flow…", then Succeeded with a thumbnail.
8. Check `Downloads\FlowBatch\Images\<batch folder>\001.jpg` exists, opens, and is a JPEG at Flow's resolution
   (1024×1024 for 1:1). Your plain Downloads folder should **not** have a second copy. If it does and the saved file is
   `.webp`, the blob read failed: report it (fallback path, see Known limits).
9. History → Export ZIP: the ZIP contains `001.jpg`.
10. Optional robustness checks (no extra generations):
    - start a 2-prompt batch, and before pressing Generate reload the Flow tab: the prompt comes back;
    - press **Stop**: the prompt disappears from Flow.
