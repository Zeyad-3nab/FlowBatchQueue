# G1: Google Flow private-API adapter, blocker report (2026-11-21)

Status: **stopped at Phase 1.** No adapter code was written. The task's own rule applied: "Stop and report any
blocker that prevents the remaining functionality from being implemented."

## Finding (checked against the original source, not only the docs)

Every request that creates or changes media in Flow carries a reCAPTCHA Enterprise token. This holds on both backends:

| Original call | Backend | Token field (from `TryAIToday-Extracted/sidepanel.js`) |
|---|---|---|
| generateImage, generateVideo, generateVideoRef / Start / Interp, uploadImage, upsample, upscaleVideoFlow | New Flow `batchexecute` | `[e.recaptcha, 1]` inside the client-context array |
| `flowMedia:batchGenerateImages`, `video:*` | Legacy `aisandbox-pa.googleapis.com` | `recaptchaContext: {applicationType: "RECAPTCHA_APPLICATION_TYPE_WEB", token}` |

Flow wraps the page's public `grecaptcha.enterprise.execute`. Any caller other than Flow's own code gets a token
labelled `extension_hijack_detected` (`recap-capture.js` lines 3–10; `inject.js` lines 56–59). The original got clean
tokens in two ways:

1. `recap-capture.js` traps the `grecaptcha` property assignments at `document_start`. This captures the native
   `execute` before Flow wraps it.
2. `inject.js` `getRecaptcha` calls `execute` from a `setTimeout` trampoline. This hides the extension's frames from
   the call stack.

Both techniques exist to get around an anti-automation control. Phase 5 of the task and the project's standing rules
exclude them. The only remaining option is the public `execute`. Its tokens are marked as extension traffic by
design, so a submit either fails or sends a request that Flow has deliberately flagged. Neither is a legitimate,
supported integration.

The private RPC ids and payloads themselves (`batchexecute` rpcids, positional arrays, XSRF from `WIZ_global_data`)
are undocumented. Google has not authorised third-party use of them, which fails the task's Phase 3 condition.

## Per-phase outcome

| Phase | Result |
|---|---|
| 1 Investigation | Done. Findings above. The G1 analysis documents match the source. |
| 2 Architecture | Unchanged from `g1-flow-adapter-architecture.md` §2–§3. No new design is needed until a route is approved. |
| 3 New Flow | **Blocked.** Every generate/upload/upscale RPC needs the token, and the RPCs are undocumented. |
| 4 Legacy Flow | **Blocked for the same reason** (`recaptchaContext` on every generate call, plus a Bearer token scraped from the session). Whether it still runs cannot be checked without sending requests to Google, which the task forbids. |
| 5 Security | No excluded mechanism was implemented. |
| 6 Queue integration | Nothing to integrate. The demo adapter and all existing features are unchanged. |
| 7 Tests | No new tests, because there is no new code. The existing suite passes: 515/515 (`npm run check`). |

Pieces that would work without the token, such as tab discovery or an XSRF presence check, were deliberately not
built. On their own they cannot generate anything, and they would add `tabs`/`scripting` permissions and host access for no benefit.

## Supported alternatives

- **Route A: official Google generative API with the user's own key (recommended).** Image and video generation are
  documented, run in the service worker, and need no tab and no reCAPTCHA. Usage is billed to the key, not to Flow
  credits, and model names can differ from Flow's. Plan: `g1-migration-plan.md` §2.
- **Route B: drive Flow's visible UI.** Flow's own code requests its own token. Concurrency is 1, it is fragile, and
  it must stop at the first sign of blocking. It is UI automation, not a private-API adapter.
- **Route C: manual assist.** The queue organises prompts and files downloads; the user clicks Generate in Flow.

A private-API route becomes possible only if Google provides a legitimate way to obtain tokens that Flow does not flag,
or publishes an API for Flow.
