# Tool loop: Verification

Part of [Tool loop](tool-loop.md).

Build and checks on macOS 27.0.1 (this session): `bun run build` and `bun run check` pass
(`check-tool-budget`: default 43.1 KB, `macos_click` 3,980 B). The E2E suites and the speed gate
are run centrally by the orchestrating session; the checks added for each item:

| Item | Suite | Check |
| --- | --- | --- |
| 1 | `bun e2e/batch.ts` | "single actions return the next observation": a 36-character `observationId` and `requiresObservation: false`; the used ID is stale; the returned ID clicks again; "Open now" returns the panel's "Close panel" line, whose ID closes it; a target whose frame changed after the authorizing read is refused with `element_changed` and no ID; after "Grow window" a point beyond the window is refused with `outside_app_window` and never runs |
| 2 | `bun e2e/runtime.ts` | `let`/`const`/`class` declared again in a second cell (a class followed by `(`), strings and blocks untouched; after `js_reset`, a failing `cua.getApp` returns under 1,500 characters without the guide or a doubled `Error:`; the next plain cell keeps its own output and the next `cua.getState` cell carries the guide |
| 2 | `bun e2e/coherence.ts` | after a failed paired capture, a coordinate click is refused ("fresh screenshot") and an element click runs |
| 3 | `bun e2e/coherence.ts` | with two fixture windows, `macos_screenshot {app}` returns `windowChoice` focused or main and the other window in `otherWindows` |
| 4 | `bun e2e/coherence.ts` | a copy of the fixture with its own file name, `CFBundleName` and `CFBundleDisplayName`: `macos_observe` resolves all three (one in lower case) and `cua.getApp` the file name |
| 5 | `bun e2e/coherence.ts` | `macos_observe {includeScreenshot, limit: 1}` returns one image with `truncated: true` and `redaction.source` `observation+scan` (it was refused) |
| 6 | `bun e2e/lease-video.ts` | under `never`: `delivery: "foreground"` is refused with `foreground_blocked_by_policy` naming `delivery "background"`, and a background shortcut refusal names the policy; with `MACOS_COMPUTER_USE_E2E_FOREGROUND=1` under `always`: `delivery: "foreground"` runs as a lease (one activation, the key handled once, the user's app restored) |
| 7 | `bun run check` | tool budget |
| 8 | `bun e2e/permissions.ts` | the probe exits with `granted` or `denied`; with Screen Recording granted it says `granted` and nothing is pending |
| 9 | `bun e2e/blockers.ts` | the protected stand-in worded like the prompt ("“macOS Computer Use Scripts” wants access to control “Blockers Fixture”"): its blocker entry names the app, a click over it and observing it fail with `automation_prompt_pending` (target, helper, the app in the message), `macos_feedback.automationPrompts` lists it, and the stand-in received no input |
| 10 | `bun e2e/coherence.ts` | a click at the Increment button's pixel position in a half-scale screenshot, with its captureId: dispatched without a next ID, the fixture counts it; the same captureId again is stale; pixels outside the image are `outside_app_window`; a batch with a captureId is `invalid_batch` and nothing more is clicked |
| 11 | `bun e2e/coherence.ts`, `bun e2e/batch.ts` | Safari listed once; observing it while it is not running says it is installed and names `macos_start_app` (coherence); `macos_type_text "Grace Hopper\n"` submits the field once with the text and reports `submitted: "return"` (batch, case "a trailing newline in a one-line field presses Return") |
| 11f | `bun e2e/coherence.ts` | `macos_start_app {app: <fixture>, open: [file]}` answers `opened`, the running fixture receives the file and stays in the background; a missing file is `file_not_found` |
| 11i | `bun e2e/run.ts` | `macos_type_text "Line one\nLine two"` into the fixture's rich text view in the background: the view holds both lines and received the Return key (keyDown 36) |
| 11j | `bun e2e/batch.ts` | "Slow press" blocks the fixture for 7 s: `macos_click` answers ok with the -25204 message and no next ID, and the press lands once |
| 11m | `bun e2e/batch.ts` | the coordinate click after "Grow window" is refused with a message saying the window moved, resized or opened |
| 11n | `bun e2e/perception.ts` | the core profile publishes exactly its declared tools (now with `macos_activate_app`); `bun run check` keeps the budget |
| 11p | `bun e2e/coherence.ts` | while the fixture animates, `macos_observe {includeScreenshot: true}` answers with `screenshotSkipped.code` `observation_changed` and no image (it used to fail) |
| 11q | `bun e2e/coherence.ts` | a status label changing 100 times a second: the paired read returns one image with `coherence.mode` `validated_layout` and the label in `coherence.volatile`; with the window title changing too, the read still refuses (tree alone) |
| 2d | `bun e2e/runtime.ts` | `return 1` answers `1`; a cell declaring `const r = 1` that returns early from an `if` answers `'first 1'`; the next cell declares `const r = 2` again |
| 11t | `bun e2e/batch.ts` | "a Qt app's no-effect click names the next route" (last case): after the fixture maps a file at `…/QtCore.framework/Versions/5/QtCore`, an AXPress on No-op names a point within 1 pt of its center; a coordinate click there presses No-op once and asks for a screenshot |
| 11u | `bun e2e/blockers.ts` | the AX-modal stand-in (now closable, only "Flagged Done"): the report has `closeButton` and `closeButtonElementId`, the refusal names `macos_press_key "escape"` and `closeButtonElementId`; the alert (with Cancel) gets no Escape line |
| 11v | `bun e2e/waits.ts`, `bun e2e/coherence.ts` | `launched` without `bundleId` names `conditions[0].bundleId`, an element wait without app says `pass app`; `open` with the document's `file://` URL opens it, `https:` and a relative path are refused as `open[1]` |
| 2d | `bun e2e/runtime.ts` | round 2's "await is only valid in async functions" (554ef923, ddba99e4) was the `return` in the same cell defeating Node's top-level-await detection: four cells with `await` and a `return` (optional call, loop, async callbacks, a block) answer their values |
| 2e | `bun e2e/runtime.ts`, `bun e2e/batch.ts` | 1 MB written comes back under 26 KB with "[output truncated: 1,000,000 bytes of text, the first 24,576 shown" and no data hint; 200,000 bytes listed as numbers name `app.getPixel`; 20,000 characters pass whole (runtime). `getPixel` at the magenta target, beside it and at the last pixel equals the suite's own PNG decoding, the target reads magenta, and a point outside the image throws (batch) |
| 11x | `bun e2e/batch.ts` | with the fixture's window hidden for 1 s, `macos_observe {includeScreenshot}` waits and returns one image; hidden for good, it returns the tree alone with `screenshotSkipped.code` `window_not_found` after at least 2.5 s |
| 11y | `bun e2e/structured-actions.ts` | `tell application id "<fixture>" to activate` then `return 7`: the script answers 7 with `activationSkipped` naming `misc/actv`, and the fixture is not frontmost |
| 11z | `bun e2e/ax-actions.ts` | `["Actions", "Delegate Command…"]` runs Delegate Command; `["Actions", "No Such Command"]` lists the menu's items |
| 11aa | `bun e2e/batch.ts` | reusing a spent ID names the returned ID; `observationId` is among the first two keys of an action result |
| 11ab | `bun e2e/blockers.ts` | the save sheet reports `filePanel: true`, the alert sheet does not (System Settings itself is not driven on this Mac) |
| 11ac | `bun e2e/coherence.ts` | after a screenshot, with the status label changing 100 times a second, a `js` click at the image's Increment point runs; a second click after input from the same image is still refused |
| 11ad | `bun e2e/coherence.ts` | the window title animates for 0.6 s while `macos_observe {includeScreenshot}` runs: one image, `captureAttempts` ≥ 2; animating throughout, the tree alone as before |
| 11ae | `bun e2e/batch.ts` | the target widened in place after the observation: a batch click on it presses it once |
| 11af | `bun e2e/coherence.ts` | for the fixture, an https URL is refused as not opening web pages, `ftp:` as a URL, an `x-apple.systempreferences:` link as one for System Settings (no Settings window is opened here) |
| 11ag | `bun e2e/ax-actions.ts`, `bun e2e/structured-actions.ts` | "Twin Command" and its Option alternate: the path runs the primary. The -1743 mapping needs a target that refuses after the check passes; it is not reproduced here |
| 12a, 12h | `bun e2e/batch.ts` | "a refusal that sent nothing keeps its observation": `press_key cmd+ctrl+shift+9` (`shortcut_requires_foreground`) and `set_value "loud"` on the step slider (`invalid_input`, "takes a number … Nothing was sent") leave the observation usable: `set_value "0.5"` with it steps the fixture's not-settable slider from 0.75 to exactly 0.5 (`route: increment`); `set_value "60"` sets the NSSlider (`route: value`, read back 60) |
| 12b, 12i | `bun e2e/batch.ts` | "stale IDs name what replaced them": a captureId sent after a click returned the next observation names it ("replaced by a newer observation" and the ID); an unknown ID says "not known to this session"; screen points passed with a captureId name the pixel they are and "pixels per point", and the same capture then clicks Increment. In the 9-step batch, the replaced mid-batch capture has no `observationId`, and reusing the batch's authorizing ID names "earlier macos_batch" and the batch's ID |
| 12c | `bun e2e/agent-desk.ts guard` (foreground mode) | `macos_activate_app` of the activator fixture answers `status: "frontmost"`, `isFrontmost: true`, an `activation.method`, and the fixture is in front by `lsappinfo` and reports itself active (`NSApp.isActive`); it is not reverted |
| 12d | `bun e2e/batch.ts` | "a press that opens a dialog and answers late": "Dialog press" keeps its press running while a dialog is up; `macos_click` answers ok with "-25204 … unconfirmed", a next observation and the dialog's "Dismiss dialog" line, whose ID dismisses it; a batch [Dialog press, Increment] answers `status: "unconfirmed"` (not an error), step 0 dispatched, step 1 not executed, the final capture lists the dialog and dismisses it, and the count is unchanged. 11j's Slow press still answers without an ID |
| 12e | `bun e2e/coherence.ts` | a sheet that keeps filling in, without notifications, until the fixture has counted the paired read's first before-and-after reads of it, then stops: `macos_observe {includeScreenshot}` returns one image with `captureAttempts` ≥ 2 |
| 12f | `bun e2e/blockers.ts` (foreground mode) | the modally run alert's window is in the observation's `windows` |
| 12g | `bun e2e/system-ui.ts` | `macos_observe {app: "com.apple.dock"}` lists Finder's `AXDockItem` with AXPress and AXShowMenu; a coordinate click at its center is refused (`outside_app_window`, no window to click, or the app under an auto-hidden Dock); under the `never` policy, a click on the Finder item is `foreground_blocked_by_policy` naming the Dock item; `macos_screenshot` of the Dock says it is system UI. Nothing is pressed |
| 11r | `bun e2e/permissions.ts` | `macos_permissions.automationPrompt` is `never` unset and `allow` after `defaults write <test worker ID> AutomationPrompt allow` (removed again; no script runs, nothing prompts) |

### Not verified here

- The Screen Recording restart and the "Turn On…" listing need a Mac where the grant changes
  while the worker runs; this Mac must not show permission prompts. Check in a macOS 15 guest:
  turn the switch on with setup open (setup should reopen by itself and show Allowed), and with
  setup closed (a screenshot should answer `screen_recording_restart_required`, then work).
- A real Automation prompt (and a script run ending as `automation_prompt_pending`) needs a
  Mac whose Scripts helper has not been allowed for the app; this Mac must not prompt. The
  blockers suite uses a protected stand-in with the prompt's wording.
- The menu-bar wait (11w): AppKit keeps an Accessibility menu bar even with no main menu, so
  the fixture cannot produce a regular app without one; only a guest run (Preview opened in the
  background) shows it.
- `runScript` starting a stopped app and the System Events lookup (11ah), and -1743 from a send
  (11ag): this Mac's Scripts helper is not set up for runs (structured-actions suite), and no app
  here refuses an event after the check passes.
- Activation (12c) in the host gate: it takes the user's focus, so `agent-desk.ts guard` checks it
  only in foreground mode; the guests (round 4) show it on System Information, Notes and Preview.
- Qt's dialog levels (12f) come from Qt's Cocoa platform code and the transcripts (window 50 not
  in the list); no Qt app runs here. Anaconda in round 4 shows whether its dialog is captured.
- The Dock's actions (12g): pressing or opening a Dock item's menu changes the user's Dock or
  opens apps, so only reading is automated.
- The `-25200` tolerance was derived from the MacArena transcripts (Preview, TextEdit, Safari,
  Notes, Xcode, Finder); the fixture never fails reads that way, so only the MacArena rerun
  shows it.
