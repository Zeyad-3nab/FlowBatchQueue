# P0 spikes (throw-away)

Purpose: turn the Chrome-platform assumptions in `docs/implementation/background-lifecycle.md §1` into measured facts before P2–P4 depend on them. **No network requests, no Google Flow, no original backend.** The extension in `chrome-spikes/` is plain JavaScript (no build) and is not part of the product.

## Safety rules
- Load it **only in a disposable Chrome profile**, never your own: `chrome.exe --user-data-dir="%TEMP%\fbq-spike-profile"` then `chrome://extensions` → Developer mode → *Load unpacked* → `spikes/chrome-spikes`.
- S5 writes up to 1 GiB into that profile's IndexedDB; keep ≥ 5 GiB free. Delete the profile folder afterwards.
- Stop any stage on a verification mismatch, a crash, or low disk; record the stage reached as the ceiling.
- Recent Chrome builds may restrict `--load-extension`; use the *Load unpacked* button instead.

## Procedures (click the toolbar icon to open the runner page; results accumulate in its **Log**; use *export JSON* at the end)

| Spike | Steps | What to record |
|---|---|---|
| **S1 alarms** | Start periodic + one-shot. Leave 5 min. Stop the worker at `chrome://serviceworker-internals`, wait 3 min, check the log. Close **all** Chrome windows, reopen the profile, check `onStartup` and whether alarms still fire (run *clear alarms* first on a second pass to compare) | alarm `late_ms`; real delay of the 6 s one-shot (clamped?); alarms after worker stop; alarms after browser restart |
| **S2 locks** | *run* S2 | whether the worker gets the lock; whether the page's `ifAvailable` request is denied while the worker holds it |
| **S3a** | store 10 MB, *S3a* | download completes; final filename; sha256 of the saved file equals the stored one |
| **S3b** | store ≥ 200 MB blob and run S3a while stopping the worker mid-download; separately *delayed start* with 300 s (stop the worker during the wait) | `bytesReceived` progress over time; whether the URL works after the delay. **Limit:** a local blob copies at disk speed, so a blob download may finish in < 30 s and cannot by itself prove "survives > 30 s in flight"; the delayed-start test proves URL validity over time, and the large-blob run measures the real in-flight duration. If a real > 30 s transfer is needed, record the largest feasible size and its duration |
| **S3c** | *start then destroy offscreen*, later *start then revoke URL*, using ≥ 200 MB; then *S7 search*; then *cleanup* | final state: `interrupted` / stalled `in_progress` / `complete`; `error` string; whether a partial file remains after cancel+erase |
| **S3d** | *find max data: URL* | `largest_ok_bytes` (feeds `dataUrlMaxBytes`) |
| **S3e** | store 500 MB, *S3e* (pick a file) | works from the panel/page with a user gesture; time; bytes |
| **S5** | *run next stage* ×6 with the page open; after stages ≥ 512 MB also close/reopen the page and the profile | per stage: writeMs, readMs, verifiedOk, `usage`/`quota`, JS heap; any error. Then *delete all* and re-run one stage to see reclamation. Force a quota error only if one occurs naturally |
| **S6** | *arm 20/40/70 s timers* and watch which fire; run *4 min with API calls* and *4 min silent* | whether the worker is stopped while timers are pending; whether a long event survives with and without API calls; stop time |
| **S7** | after S3 runs, *search all* | fields available (`exists`, `canResume`, `bytesReceived`, `error`); `cancel` + `erase` behaviour. Renaming by another extension needs a second extension and is optional |

## Output
Put the exported log and your notes into `docs/implementation/spike-results.md` (a template is created when the first results exist). The specification is then updated where reality differs (fallback ladder rungs in `background-lifecycle §6.6`, `dataUrlMaxBytes`, retention ceiling, tick budget).

S8 is **not** part of P0 (moved to G1).
