# Verification record — 2026-10-16

> Recorded before the project was renamed from Desktop Use to macOS Computer Use. The names below
> (`desktop_*` tools, Desktop Use Worker, `dev.novnski.desktop-use.*`, `DESKTOP_USE_*`) are the names that were tested.

The completed implementation is installed as signed worker build
`6b8e4a9fb3d5851d`. Both the direct Claude MCP configuration and Executor were
exercised from the authorized Claude session, and independent repeatable E2E
checks passed. The normal Chrome extension was reloaded and its live connection
verified. The final worker reports Accessibility granted, Screen Recording granted,
a successful ScreenCaptureKit result, zero active sessions/captures, and no paused
or stopped targets. The gateway has zero remaining sessions.

## Passing checks

| Area | Result | Repeatable route | Local evidence |
| --- | --- | --- | --- |
| Native fixture, stdio | 75 recorded steps | `bun run e2e` | `artifacts/e2e-2026-10-16T01-12-31-180Z/result.json` |
| Native fixture, daemon checkpoint | 77 recorded steps | `bun run e2e:native` | `artifacts/e2e-2026-10-16T00-47-55-546Z/result.json` |
| Runtime lifecycle | 39 records | `bun run e2e:runtime` | `artifacts/runtime-1792111088238/result.json` |
| Browser regression | Pause/Resume and retained-object guards | `bun run e2e:browser` | `artifacts/browser-2026-10-16T00-47-14-203Z/result.json` |
| Browser surfaces | 47 MCP calls | `bun run e2e:surfaces` | `artifacts/surfaces-1792113184601/result.json` |
| Browser per-app Stop | 12 records | `e2e/target-stop.ts` (build/run in README) | `artifacts/target-stop-1792111480989/result.json` |
| Per-call stdio gateway | 42 records | `bun e2e/gateway.ts` | `artifacts/gateway-1792111266326/result.json` |
| Real Executor concurrency | 41 records / 38 tool calls | `bun e2e/executor.ts` | `artifacts/executor-1792113227260/result.json` |
| Native setup preview | 64 assertions; injected states | `bun e2e/setup-ui.ts preview` | `artifacts/setup-ui-preview-2026-10-16T01-06-07-072Z/preview.json` |
| Native setup/menu live | 13 recorded steps | `bun e2e/setup-ui.ts live` | `artifacts/setup-ui-live-2026-10-16T01-07-08-835Z/result.json` |
| Chrome setup | 23 assertions; preview and isolated live profile | `bun e2e/setup-ui.ts chrome` | `artifacts/setup-ui-chrome-2026-10-16T00-47-05-710Z/result.json` |
| Installed capture consent | Passive status, bounded recheck, setup and real fixture screenshot | `bun e2e/setup-ui.ts consent --installed` | `artifacts/setup-ui-consent-2026-10-16T01-08-47-514Z/result.json` |
| Metadata map | Counts, generated hashes, implementation paths and document links verified | `bun scripts/export-research-map.ts` | [Map](research-map/README.md) |

Full build and TypeScript/Biome checks passed. Logs and evidence hashes are in
`artifacts/final-20261016/`; earlier checkpoint logs remain in
`artifacts/executor-persistence-20261016/`. The final native stdio, installed consent,
browser surfaces and Executor runs used the corrected native sources. The earlier
daemon checkpoint used build `2194a688940df89f`; it is retained as earlier evidence,
not relabelled as a run of the final build. Preview checks do not prove a live
macOS permission change. Run UI/fixture controllers sequentially so they do not
close each other's setup windows or manipulate the same fixture.

## Concurrency and Stop evidence

The final Executor run overlapped two browser tasks with separate REPL processes
and retained A/B bindings, plus a native fixture task. Both browser counters reached
six with distinct text values; the native fixture reached three clicks with text
`Native C` and no attempted beeps. Ending/resetting A left B usable. The frontmost
app, hardware pointer, modifier flags and selected browser tab were unchanged; all
pre-existing tabs were preserved. Task sessions and disposable fixtures were removed.

The targeted Stop E2E presses the actual status menu and waits for native stop
readback. Both existing browser owners are refused, a held Shift is released,
no additional click reaches either page, Finder remains usable, a new browser
owner succeeds, and the selected foreground tab stays selected. Its Chrome profile
and native daemon are isolated from the normal profile.

The authorized Claude session also used its **actual direct MCP tools** and
**actual Executor execute calls**, not only test scripts. Both retained JavaScript
bindings across separate calls. Native per-app Stop refused the fixture while its
same-task Chrome tab continued; `turn_ended` cleared the block without losing the
bindings, and `session_close` invalidated the Executor ID.

After activation, Claude separately verified **normal Chrome per-app Stop** through
Executor on the installed build. Session A's tab action and subsequent observation
were refused with `app_stopped_by_user`; its native fixture still reached `Clicks: 2`.
Fresh session B created a tab and produced `Saved: B allowed after stop`. Stop released
A's owned temporary tab. Final cleanup left only the original user tab, zero
sessions/targets/stopped entries and a hidden idle status item. Local menu and
browser readback images are in `artifacts/claude-ui-20261016/connectors/`.

Separate tabs can work alongside native tasks. Conflicting native input remains
`action_busy`; simultaneous edits to the same field/tab are not promised to be
conflict-free. The implementation does not silently replay an uncertain action.

## Capture-consent finding and resolution

The old installed process returned:

```text
com.apple.ScreenCaptureKit.SCStreamErrorDomain Code=-3801
The user declined TCCs for application, window, display capture
```

Its stored Screen Recording preflight was still true, and macOS displayed a
screen/audio consent prompt. The first post-reload model check and
`artifacts/surfaces-1792111757739/result.json` were blocked by that state. These are
retained failed checkpoints. The prompt also exposed a real UI issue: preflight
alone could show Allowed while capture was refused.

Commit `54b4a4b` records actual capture outcomes, returns the stable
`screen_recording_consent_required` error, distinguishes unknown/checking/declined/
unconfirmed/confirmed states, disables completion when appropriate, and provides
an explicit bounded recheck. Passive metadata reads do not capture or prompt.
The setup poll only reads recorded state; a known refusal is not retried merely
because setup opens. Recheck uses a discarded 2×2 screenshot with audio disabled.

The normal signed update and idle-worker restart replaced the old process. The
fresh installed worker then passed the real capture recheck, fixture screenshot,
surface suite and model-driven browser Stop. **No permission setting or consent
button was changed.** The earlier macOS prompt was left unanswered; it did not
block the fresh worker. The new UI's declined branch is verified by injected
preview state, not by a live refusal after the replacement.

A simultaneous second consent-test controller failed to find the setup window
because the successful controller had closed it; the passing installed run above
is the valid evidence. Other harness corrections bind tests to their exact browser
instance and worker PID, propagate the isolated socket into child MCP clients, and
wait for the asynchronous menu action before asserting refusal.

## Repository and research boundary

Changes were pushed incrementally: `481e948` (browser/runtime surfaces),
`0d726b9` (persistent gateway and local handoff removal), `f1ca06d` (UI),
`1cd3156` (per-app Stop integration), `c6c75b9` (research map), and `54b4a4b`
(capture-consent state). Local handoffs/replies are not tracked. Research inputs
and test artifacts remain ignored. The committed map contains metadata and
independent implementation references for all **220 audited features** and
**20,176 selected native addresses**. Its **89 direct native feature links** are
distinguished from inferred hints and unmapped helpers.

Known parity limits remain explicit in [PARITY.md](PARITY.md) and
[the follow-up map](research-map/FOLLOWUPS.md): physical-user intervention debounce,
coherent paired state/screenshot capture, reference paste acknowledgement and
host-specific services are not universally reproduced. A passing fixture/platform
run does not certify every third-party app or account-dependent capability.
