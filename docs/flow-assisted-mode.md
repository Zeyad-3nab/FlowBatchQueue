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
4. **You press Generate** (or Enter in the prompt box).
5. The extension sees the new result row for that prompt, presses that row's Download button, reads the original file from
   Flow's own download, cancels Flow's copy, and saves the file through the queue's Download Manager as
   `Downloads\FlowBatch\Images\batch_…\001.jpg` (your naming setting). Thumbnails, history, ZIP export and restore work as
   for any batch.
6. The next prompt is prepared. Jobs run **one at a time** (one prompt box).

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

- References (`@name`), video and Flow upscales are not supported in this mode yet.
- Result detection relies on Flow's current page structure (`.batch-container` rows, `data-media-id`, button labels
  "Start generation", "Settings trigger", "Select model family", "Download"). A Flow redesign pauses or fails jobs with
  "Flow's page did not respond as expected" until the selectors are updated in `src/adapters/flow-assist/page.ts`.
- A very long prompt is matched on the part Flow shows. Two queued prompts that share their first ~70 characters could be
  confused if both are generating at once (they never are: one job at a time).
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
