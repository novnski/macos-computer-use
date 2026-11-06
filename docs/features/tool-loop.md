# Tool loop: fewer steps and fewer errors per task

The MacArena run of 2026-10-17 (docs/BENCHMARK-2026-10-17.md) lost most episodes to its 15-step
limit. Across 16 valid episodes, 62 of 248 tool calls (25 %) failed and 122 observe, screenshot
or find calls served 79 actions. This document covers the fixes that followed, in the order
they were made: what can go wrong, what the server does now and how each is checked.

## Failure modes, written before implementation

Moved to its own files, because this file has a size limit:

- [1. Fresh state after an action to 10. Clicking what a screenshot shows](tool-loop-failure-modes-1.md)
- [11. Smaller fixes from the failure digests](tool-loop-failure-modes-2.md)
- [12. Round 3 (main 38fee2c; docs/BENCHMARK-2026-10-17.md, ite](tool-loop-failure-modes-3.md)
- [13. Smoke-1 (main 6f91869; OSWorld and MacArena  to 15. An action's own screenshot (round 4; written](tool-loop-failure-modes-4.md)

## Behavior

### Action results (native/Successor.swift, native/Effects.swift)

A successful `macos_click`, `macos_type_text`, `macos_press_key`, `macos_scroll`, `macos_drag`,
`macos_menu {action: "invoke"}` and the other single action tools answer:

```json
{"ok": true, "data": {"effect": {"kind": "changed", "summary": "A window opened (AXWindow \"Batch Panel\")."},
  "observationId": "6F0…", "elements": ["[57] AXButton \"Close panel\" actions=AXPress @571,236 96x32"],
  "message": "Dispatched, not verified. Never replay it blindly.", "operation": "click", "status": "dispatched"}}
```

- `observationId`: the next observation. It holds the previous observation's elements (each
  re-checked when used: role, title, value and frame), the action's target and the focused
  element read again, the elements of windows, sheets and menus the action opened, and the
  newly focused element. Coordinates are allowed in windows still at the frame the previous
  observation saw, and in windows the action opened. It replaces every other observation of the
  app and expires after 60 s like any observation.
- `elements`: the new elements as `macos_observe` text lines (controls and labelled text, at
  most 40; `elementsTruncated` when the bounded read stopped early). Absent when nothing new
  appeared.
- `requiresObservation` is gone and `message` is shorter, so a result without new elements is
  10 bytes smaller than before, ID included.

No successor: errors, actions whose settle was interrupted, a late press while the app is still
busy (12d), batch steps (`macos_batch` keeps its own `finalCapture` rule), `cua` actions
(`successor: false`; each observes first), the CLI (one command per connection) and actions while
a workflow recording runs (its steps need the observation they were decided on). A refusal that
sent nothing keeps its observation (12a); every spent or replaced ID's refusal names why and what
replaced it (12b, native/Retirement.swift).

A result whose effect is `no_visible_change` or `unknown` (click, key, scroll, secondary
action, typing) may end its `message` with hints (native/PhaseTimings.swift `noEffectHint`,
native/QtApps.swift): in a Qt app, an AXPress names a coordinate click at the element's center
("… retry once with a coordinate click at the element's center (x 412, y 230)."), and pointer
or key input asks for a screenshot first; in the background, with a policy that allows the
foreground, `delivery: "foreground"` and `macos_activate_app` (section 11o).

`macos_screenshot` gets no new ID field (its text counts toward the perf gate's screenshot
tokens, which may not grow); its existing `captureId` works as an observation for one action
(section 10), and `macos_observe {includeScreenshot: true}` returns the image and an ID in one
call.

### `js` cells (src/repl-hoist.ts, src/repl-worker.ts, src/cua.ts)

- Each cell is rewritten before evaluation: top-level `let`/`const` become `var`, top-level
  `class X …{}` becomes `var X = class X …{};`. Nothing inside strings, templates, comments,
  regular expressions, blocks, functions or `for (…)` heads changes.
- A `return` outside every function (also inside top-level `if`, `for`, `switch` or `try`
  blocks) ends the cell with that value, as in a function body; `return` alone returns
  `undefined`. Returns in functions, arrows, methods and class bodies are left alone.
- A cell's text is cut at 24 KB with a note (src/repl-worker.ts `capText`); `app.getPixel(x, y)`
  reads a pixel's colour (src/png-pixel.ts).
- A failed capture no longer blocks element or key actions. Coordinate input from the earlier
  image is still refused ("Get a fresh screenshot before coordinate input, or target an element
  index").
- A failed cell that emitted the API guide drops it and adds one line ("The cua API guide is
  withheld from failed cells; it comes with the next successful cua.getApp() or cua.getState(),
  or call cua.rewriteDocumentation()"); that next entry-point cell starts with the guide, and
  other cells keep their own output.
- Errors from the computer-use service keep their own name: `Error: app_not_running: …`, not
  `Error: Error: app_not_running: …`.

### Screenshot window (native/Worker.swift)

Without `windowId`, `macos_screenshot` takes the only window, else the focused window, else the
main window, else the only on-screen window. With more than one window the result says which
(`windowChoice`: `focused`, `main` or `on_screen`) and lists the others (`otherWindows`, up to
8, ID and title). `window_required` remains only when none of these applies; its message and
`details.windows` list the windows. An app without windows fails with `window_not_found`.
`macos_record` still never picks among several windows; its refusal lists them.

### App names (native/Worker.swift `runningApps(matching:)`)

Used by every tool that names a running app (and by the activity timeline): exact bundle ID,
`localizedName`, bundle path or PID; when none matches, the bundle's file name,
`CFBundleDisplayName`, `CFBundleName` and `localizedName`, case-insensitive.

### Paired observations (native/Observation.swift, native/CapturePrivacy.swift)

- Generic failures (`-25200`) of single attribute reads count as absent attributes and are
  reported as `axReadFailures` (attribute and code with a count). `-25204`, `-25202` and an
  API that is off still refuse with `observation_incomplete`, which now says the app did not
  answer and suggests reading again or observing without the image.
- A tree cut by `limit` or `depth` is returned (`truncated: true`) when both reads match. Its
  image is redacted from the observation's secure fields and a window scan
  (`redaction.source: "observation+scan"`). A tree cut by time (`truncatedByTime` on the
  observation) still refuses, with a message to pass a smaller limit or depth, or a windowId.

### Foreground delivery (native/PhaseTimings.swift, native/ForegroundPolicy.swift)

`delivery: "foreground"` on an app in the background, for any operation that sends events,
becomes `foreground: "lease"` (activate once the user is idle, act, restore the user's app,
pointer and Space; user input aborts) when the policy is `always` or `when_idle`. The result
carries `deliveryUpgrade: "foreground_lease"` and the lease report. Under `never` it is
refused with `foreground_blocked_by_policy` naming `delivery: "background"`. Pure AX operations
(`set_value`, `select_text`, `secondary_action`, `scroll_to`, menu invoke) are left as they are.
`foreground_required` (a batch step) and the shortcut refusals (`shortcut_requires_foreground`,
`shortcut_disabled`) name the route the current policy allows instead of "activate the app";
`rich_paste_requires_foreground` names `{foreground: "lease"}`.

### Batch guidance (src/server.ts, src/batch.ts, skills/macos-computer-use/SKILL.md)

The action tools' shared sentence now ends "Steps known in advance (click a field, type,
Return): one macos_batch", and `macos_batch` starts with what it saves ("One call, one model
turn, for steps known in advance"). The skill shows a click, type, Return batch. The default
`tools/list` is 43.1 KB (cap 45 KB), `macos_click` 3,980 B (cap 4,000), `full` 94.7 KB (cap
95 KB): parameter descriptions that repeated what their enums or errors say were shortened.

### Screen Recording restart (native/ScreenAccessRestart.swift, native/Permissions.swift)

- `macos-computer-use-worker --screen-access-probe` prints `granted` or `denied` (preflight
  only) and exits.
- `macos_permissions` reports `screenRecordingPendingRestart` (true when this process reads no
  grant and a new one would). The probe runs only when this process reads none, at most once
  per 2 s.
- A refusal with `screen_recording_permission_required` while a restart is pending becomes
  `screen_recording_restart_required`, and the worker restarts half a second later if nothing is
  in flight: with setup showing it reopens with setup (same arguments, so a daemon keeps its
  socket), otherwise it exits and the next MCP request starts it again.
- While setup shows Screen Recording off, it probes every 2 s off the main thread. When the
  probe says allowed, the row reads "Allowed. Reopening macOS Computer Use Worker to apply it…"
  and setup reopens itself once nothing is in flight; "Reopen App" stays available otherwise.
- "Turn On…" for Screen Recording also queries ScreenCaptureKit's shareable content after the
  request, so the worker is listed in Screen & System Audio Recording.

### Automation prompt (native/AutomationPrompt.swift)

- A script run that reached nothing (`script_timeout` or `automation_permission_required`,
  outcome none) while a prompt naming the helper and its app is on screen fails with
  `automation_prompt_pending`: "macOS is asking the user whether “macOS Computer Use Scripts”
  may control “System Events”…", `details.automationPrompt` {helper, target, windowId, owner}
  and `details.replaced` (the original code).
- `security_dialog_protected` whose window or target is that prompt becomes
  `automation_prompt_pending`; any other `security_dialog_protected` refusal names the prompt in
  its message and `details.automationPrompt` while one is on screen.
- `macos_blockers` (and `includeBlockers`) entries for the prompt carry `automationPrompt`
  {helper, target}.
- The menu-bar panel shows "Waiting for you: Answer the macOS prompt to let scripts control
  System Events" and its header says "Waiting for you · answer the macOS prompt about System
  Events" while the prompt shows (polled every 2 s; while a run with `allowAutomationPrompt`
  waits, once a second). `macos_feedback.automationPrompts` lists the same.

### Screenshot observations (native/CaptureObservation.swift)

`macos_screenshot {app}` registers its capture under `captureId`: one window, its frame at
capture time, no elements, the user's input monitored from the capture on. An action with
`observationId: <captureId>` reads `x`/`y`, `to_x`/`to_y` and `points` as pixels of that image
(refused with `outside_app_window` outside it), converts them to screen points, and then runs
every usual check. Its result has no `observationId` and its message says to capture again or
observe. A later `macos_observe` or action on the app replaces it; display captures register
nothing.

## Verification

Moved to its own file, because this file has a size limit:

- [Full section](tool-loop-verification.md)

