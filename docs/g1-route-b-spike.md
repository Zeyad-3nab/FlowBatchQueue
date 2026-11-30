# G1 Route B: Flow UI automation spike (2026-11-21)

Read-only inspection of the owner's signed-in Flow (`flow.google.com`, PRO tier) in an existing project. **Nothing was
generated, downloaded or changed.** The one write was typing test text into the prompt box and clearing it again, without submitting.

## Findings

| Question | Result |
|---|---|
| Session | `flow.google.com/project/<uuid>`; signed-in state visible (tier chip `flow-user-tier-chip`). Project list on `/` as `a[href^="/project/"]`. |
| Interruptions | A "what's new" changelog dialog covered the editor on load. **Escape did not close it**; it needed arrow → "Get started". The adapter must detect overlays and pause for the user (or close known ones). |
| Prompt input | `flow-rich-text-editor` → `div.ProseMirror[role=textbox][contenteditable=true]`, `aria-label="What do you want to create?"`. |
| Synthetic input | `focus()` + `document.execCommand('insertText')` updates Flow's editor state: **Start generation** goes from disabled to enabled, and `selectAll`+`delete` disables it again. **Untested:** whether a script click on Start generation is accepted (reCAPTCHA Enterprise may score it low). |
| Generate | `button[aria-label="Start generation"]` (disabled while empty). Next to it: `button[aria-label="Flow Agent"]` (switch, must stay off), `button[aria-label="Add ingredients to the prompt box"]`. |
| Settings | `button[aria-label="Settings trigger"]` (chip shows model, aspect, count) opens a panel of Angular Material toggles (`button[role=radio]`, `aria-checked`): Image/Video; 16:9, 4:3, 1:1, 3:4, 9:16; thinking Low/Medium/High; count x1–x4. Model: `button[aria-label="Select model family"]` → `[role=menuitem]`: Nano Banana Pro, Nano Banana 2 Lite, Nano Banana 2.1. Toggle ids (`mat-button-toggle-N`) are auto-generated ⇒ select by visible text. The panel shows the cost ("Generating will use 0 credits" for Nano Banana 2.1 on this account). |
| Results | Virtualised list of `div.batch-container` rows. Each row has `flow-batch-info` (prompt text, model, aspect, created date) and `flow-image-tile img[data-media-id=<uuid>]`. |
| Tile image | `https://flow.google.com/asb/…`, same origin, fetchable with the session: **WebP preview**, full pixel size (1376×768 for 16:9), 268 KB. Not the original file. |
| Original file | Per-row `button[aria-label="Download"]`, no menu ⇒ it starts a browser download directly. Format and URL are **untested** (clicking it saves a file). |
| Progress / completion | **Untested** (needs a real generation). Plan: snapshot the `data-media-id`s before submit; completion = a new row whose prompt matches ours with the expected tile count and loaded images. |
| Concurrency | **Untested.** One prompt box per tab. Whether a second submit is allowed while one is running is unknown. |

## Proposed strategy (pending approval)

- **Permissions:** optional host permission `https://flow.google.com/*` requested at runtime, plus `scripting`. No `debugger`, no `tabs` needed beyond `chrome.tabs.query` by URL with the host permission.
- **Submit:** content script in the owner's open Flow project tab. Make sure no dialog is open; Agent off; set the settings by visible text; insert the prompt; click Start generation. Never touch `grecaptcha`.
- **Detect:** MutationObserver + polling for the new row. A Flow error toast or a refusal ⇒ mapped error. Overlay, sign-in page or CAPTCHA ⇒ `NO_SESSION`/`ABUSE_BLOCK` ⇒ pause for the user.
- **Retrieve:** primary path clicks the row's Download button and catches the resulting download with `chrome.downloads.onCreated` / `onDeterminingFilename`, redirecting it into the batch folder. Fallback: the WebP preview (labelled as such).
- **Duplicate safety:** `submitIsIdempotent:false`. If the click happened but no row appeared ⇒ `indeterminate`, never an automatic resubmit.
- **Concurrency 1** per tab, a stagger between submits, and a stop at the first sign of blocking.

## Live tests (owner-approved, 2026-11-21)

### Test 1: one scripted generation (result: **rejected silently**)

- Settings were set by script clicks on the toggles: Image, 1:1, Nano Banana 2.1, x1 (thinking level High, the existing value). The panel showed
  "Generating will use 0 credits" (visually confirmed). Flow Agent was off.
- The prompt "a red apple on a white table" was inserted with `execCommand('insertText')`. Start generation became enabled.
- One `HTMLElement.click()` on `button[aria-label="Start generation"]`.
- **Result:** nothing happened. After 44 s the prompt was still in the box, with no new row or tile, no progress element,
  no toast or dialog and no console output. Resource timing shows **no network request after the click**, so nothing
  reached Google and no credits were used.
- Interpretation: the Generate control does not act on an untrusted (`isTrusted=false`) click. It may require trusted
  input, or it may listen to pointer events that a plain `click()` does not dispatch. Which one was **not investigated**: per the owner's
  instruction the test stopped at the first rejection, with no other event types, no Enter key and no retries.
  The prompt was cleared afterwards; the button returned to disabled.

### Test 2: one scripted Download click (result: **works**)

- One `click()` on `button[aria-label="Download"]` of an existing row (media `2eeba0ee…`, Nano Banana 2.1, 16:9).
- Chrome saved `Downloads\Donkeys_arriving_with_grain_sacks_2eeba0ee.jpg` straight away (no menu, no prompt).
- File: **JPEG** (`FF D8 FF E0`, JFIF), **1376×768**, **1,082,963 bytes**. It contains C2PA/JUMBF content credentials,
  the IPTC `trainedAlgorithmicMedia` source type and a SynthID reference.
- Compared with the tile preview (WebP, 1376×768, 268,646 bytes): same pixel size, about 4× the bytes, provenance metadata
  intact. This is the original file Flow serves for the image at its generated resolution. 2K/4K versions exist
  only through Flow's upscale, which was not tested.
- File name pattern `<label>_<first 8 chars of media id>.<ext>` lets a download be matched to its `data-media-id`.

### Consequence for Route B

Retrieval is feasible: script click on Download, catch it with `chrome.downloads`, rename it into the batch folder. **Submission is not
feasible with ordinary script input**. The only ways left to press Generate by script are synthesising different events
until one passes, or trusted input through `chrome.debugger`. The first is probing a check, and the second was excluded in
`g1-flow-adapter-architecture.md` §1.4. Remaining legitimate shapes: **Route C (assisted)**: the extension fills the prompt
and settings, the **user presses Generate**, and the extension detects, downloads and files the result.
