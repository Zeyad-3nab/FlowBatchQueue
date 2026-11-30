# Flow Batch Queue

An independent Manifest V3 Chrome extension that queues prompt batches, runs them with dependencies, retries and crash
recovery, and saves every output with consistent file names. Written from scratch from the specification in
`..\TryAIToday-Extracted\docs\implementation\`; it contains no code or assets from the original extension.

**Generators (v0.2.0):**

- **Google Flow (assisted)**: runs your prompts in your own signed-in Flow project tab with your plan and credits. The
  extension sets the model/aspect/count, fills the prompt, waits for **you to press Generate** (Flow does not accept a
  script click there, and the extension does not work around that), then saves the original image into the batch folder.
  See [`docs/flow-assisted-mode.md`](docs/flow-assisted-mode.md) for how it works, the limits, and a manual test.
  Site access: `https://flow.google.com/*` only.
- **Demo (offline)**: each prompt becomes a locally drawn PNG card, for trying the queue without Flow.

## Build and install

```powershell
npm install
npm run check        # typecheck + lint + tests
npm run build        # → dist\   (add -- --zip for a .zip, -- --dev for source maps, unminified)
```

1. Open `chrome://extensions`, enable **Developer mode**.
2. **Load unpacked** → pick the `dist` folder.
3. Click the toolbar icon: the side panel opens.

To update after changing code: `npm run build`, then press the reload icon on the extension card. Batches, history and
settings live in the extension's IndexedDB/`chrome.storage` and survive reloads and updates.

## Using it

The side panel is one page: top bar (Images/Videos, History, Settings) → Flow status → model and settings chips →
speed → Prompts → Queue, with **Start / Pause / Stop** at the bottom. Settings lock while a batch runs. "Load prompts"
fills the queue without starting; Start on a stopped or finished batch offers *Resume remaining*, *Start a new batch from
the prompts box* or *Run the same prompts again*.

- **Prompts**: one prompt per paragraph (blank line between prompts). `#name` names an output, `@name` uses it as a
  reference (the referencing prompt waits for it), `@[two words]` for names with spaces, `@start:name` / `@end:name` for
  video frames, `\#` and `\@` for literal characters. Errors are shown live and block Start.
- **Queue**: progress, pause/resume/stop, retry failed jobs, regenerate, retry downloads, export ZIP. Jobs whose outcome is
  uncertain (the request may have reached the service) are never resent automatically; you choose *Check again*,
  *Retry anyway* (two-click confirm) or *Dismiss*.
- **History**: finished batches with export, restore (as a new batch) and delete. Retention defaults: 10 finished batches
  per type, 1 GiB of stored outputs (Settings).
- Files go to `Downloads\FlowBatch\Images|Videos\batch_<date>-<id>\001_v1.png` by default.

Closing the panel does not stop a batch: the queue runs in the service worker and resumes after a worker restart or a
browser restart.

## Layout

| Path | What |
|---|---|
| `src/core/` | Pure engine: prompt parser/validator, dependency graph, reducer, retry/throttle, naming, ZIP writer |
| `src/background/` | Orchestrator (tick loop, leases, recovery), Download Manager, command router, history, settings, service worker entry |
| `src/infra/idb/` | IndexedDB schema and CAS store; `src/infra/chrome/` real Chrome ports |
| `src/offscreen/` | Offscreen document that turns stored bytes into blob/data URLs |
| `src/sidepanel/` | Preact side panel; `src/i18n/` string catalog |
| `src/adapters/` | `FlowAdapter` interface, `mock/` (tests, fault injection), `demo/` (shipped, offline) |
| `src/test/` | Fakes (clock, Chrome ports, crash injector), engine runner, system harness |
| `spikes/` | P0 platform spike extension (to run in a disposable profile) |

## Status and known gaps

See `..\TryAIToday-Extracted\docs\implementation\p3-p6-notes.md` for what was built in P3–P6, every deviation from the
specification, and what is still open. In short: the Chrome platform spikes (S1–S7) have not been run yet, and the side
panel has no automated UI tests.
