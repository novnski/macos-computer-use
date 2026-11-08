# Chromium/Electron-safe background pointer input and the ⌘-click question

Status: failure modes written before implementation (2026-10-16); they and the measurements
are in [the research record](chromium-input-research.md). The adopted policy below was added
after `e2e/chromium-input.ts` produced its result matrix.

Audit updates on 2026-10-16: synthetic wheel directions follow what the session does to posted
wheels, measured by the worker (see "Scroll direction under natural scrolling" below; the audit's
first fix, which ignored natural scrolling, reversed every direction on a Mac with it on). On macOS 14, a plain default background click on an accessible
table row/cell label uses `AXSelectedRows` when settable, before any mouse event is sent;
explicit routes/modifiers, editors, buttons, holds and double clicks retain their routes.
See [the audit report](../AUDIT-2026-10-16.md) for the reproduced failures and current evidence.
The VM matrix now runs on its single display, restores the foreground between placements,
excludes only the worker's exact cursor-panel ID from window-order comparisons, and fails
explicitly when verification is blocked.

## Background

`Worker.mouse()` builds an `NSEvent` mouse event, converts it to a `CGEvent`, sets the
window-under-pointer fields, subtype 3, click state and the private
`CGEventSetWindowLocation` window-local point, and posts it with
`CGEvent.postToPid`. For a background target it always added `.maskCommand`
(undocumented since the first commit). Cua reports that Chromium drops `postToPid`
clicks and accepts SkyLight's `SLEventPostToPid`, with an off-screen primer
down/up satisfying Chromium's user-activation gate, and that synthetic right-clicks
on web content may be coerced to left-clicks.

## Failure modes and measurements

The failure inventory (dropped or misrouted events, the user-activation gate, ⌘ semantics,
right-click coercion, occluded/hidden/off-Space renderers, cursor and foreground disturbance,
measurement validity) and the full route × placement × action matrix with its findings are in
[the research record](chromium-input-research.md). In short: every route delivered every
pointer action; ⌘ changed the meaning of every click and a ⌘-click on a Chrome link raised
Chrome; without ⌘ background clicks raised nothing; a fully covered Chrome kept working; on
another Space clicks worked but wheel scrolling was not applied.

## Adopted policy (`native/PointerRoute.swift`)

- AXPress stays first for element clicks (unchanged in `act()`).
- **⌘ is never added** to background pointer events, for every app type
  (`backgroundModifier: "auto"` → none). `"command"` remains as an explicit diagnostic
  override.
- **Chromium/Electron/CEF** (detected from the bundle: `Electron Framework`, `Chromium
  Embedded Framework`, or a `… Helper (Renderer).app`) use `SLEventPostToPid`. It is the same
  code as `CGEventPostToPid` on 27.0.1 and is the route Cua reports Chromium accepts where
  they differ. **Other apps** keep the public `CGEventPostToPid`.
- **No primer by default.** `pointerRoute: "skylight_primer"` sends it on request, at a
  point outside the union of all displays. (-1,-1) is a visible point on this Mac's
  second display, which sits above the main one.
- **Missing SkyLight symbol.** An explicit `skylight`/`skylight_primer` request fails with
  `skylight_unavailable` before any input. `auto` falls back to `pid` and says so in the
  action result (`pointer.fallback: "skylight_unavailable"`). The capability is reported
  in `macos_permissions.pointerInput`.
- Every pointer action result includes `pointer` (route, app kind, whether ⌘ was applied,
  whether the primer was sent).
- A scroll sent to a Chromium app whose windows are all off the current Space returns
  `warning: chromium_window_hidden…`. The event is still dispatched. This path comes from
  the other-Space evidence above. The current suite cannot re-run it, because it may not
  enter full screen.

## Current suite (`e2e/chromium-input.ts`)

The user keeps working while it runs, so it follows `e2e/focus-guard.ts`:
- **No activation, no full screen.** It never activates an app or enters full screen.
  The fixtures start with `open -g -n` (`launchInBackground`). It fails if a test app
  holds the foreground after launch or at the end (`assertUserFocusKept`); a user
  switching apps is reported, not failed.
- **Displays.** The worker is staged by `stageTestWorker`. Test windows go only on a
  display that does not contain the pointer (`NSEvent.mouseLocation`). With no such
  display of at least 1360×840, the run is `blocked`.
- **Chromium column needs `MACOS_COMPUTER_USE_E2E_FOREGROUND=1`.** Chrome for Testing took the
  foreground from the user's app when launched with `open -g -n` and a startup window
  (`artifacts/chromium-input-2026-10-16T13-06-48-362Z`, failed at the launch assertion).
  Chrome activates itself when it shows a browser window, and native pointer input
  needs a real window, so headless is not an option. In that mode Chrome starts with
  `--no-startup-window`, and the page window is created with CDP `Target.createTarget`
  (`newWindow`, `background`) and `Browser.setWindowBounds`. Whether that window also
  takes the foreground is not verified. The Chromium evidence is the matrix in
  [the research record](chromium-input-research.md#matrix).
- **Other skips.** Foreground cases, and the ⌘-click Chrome link case (measured to
  activate Chrome), also need `MACOS_COMPUTER_USE_E2E_FOREGROUND=1`. Otherwise they are
  recorded as skipped. When they run (the VM sets it), a ⌘-link row that raises Chrome is listed
  in `measuredRaises` instead of failing the "no test app came to the front" check. On macOS 27
  only `skylight_primer` raised Chrome (runs `2026-11-07T08-52-19-415Z`, `2026-11-07T21-33-45-846Z`
  and every W6 run); `pid` and `skylight` did not. Making a background ⌘-click not raise Chrome
  is engine work, tracked for W5.
- **Front restored after a raise.** With foreground tests, after a row brings a test app to the
  front the suite reactivates the original app (`restoredFrontAfter` in the records), so the next
  background row starts from a real background placement. Before this (PR #20), one raise left
  Chrome in front and every later background row, including all seven adopted-policy rows,
  failed its precondition without acting.
- **Measurement rows run on request.** Every background and occluded row runs by default, all
  actions on every explicit route (pid, skylight, skylight_primer, with and without ⌘): the
  suite-wide "no test app came to the front" check applies to them, and any of them may raise its
  app (a ⌘-click on a link does). Explicit-route rows with the app already in front cannot show
  that and only measure delivery, which nothing asserts; they run with
  `MACOS_COMPUTER_USE_E2E_ROUTE_MATRIX=1` (or any `MACOS_COMPUTER_USE_E2E_FILTER`). The adopted
  policy's rows (route `auto`) and the AX rows always run.
- **AppKit target window.** The target fixture is shown at launch as its app's key
  window (`makeKeyAndOrderFront`, no activation). With only `orderFront`, AX listed no
  windows for this never-active app (`kAXWindows` empty, main window -25212), so
  `macos_observe` saw no controls.
- **Cover window.** The cover window for occlusion uses `orderFrontRegardless` (no activation).
- **Addressing.** Chrome's PID comes from CDP `SystemInfo.getProcessInfo`, and targets
  are always addressed by PID.
- **Reading results.** Page results are read over raw CDP `Runtime.evaluate`. The page is
  a `file://` URL, because Chrome's network service got `ERR_ADDRESS_INVALID` for loopback
  inside the command sandbox.
- **User activity.** A case disturbed by real user activity (pointer moved, another app
  brought forward, intervention monitor) is recorded and retried once.

Latest background-only runs: `artifacts/chromium-input-2026-10-16T13-20-48-355Z`, and
after merging main `artifacts/chromium-input-2026-10-16T13-27-44-699Z`. Both `passed`
with the same counts.
- 148 rows: 112 skipped (the Chromium column and foreground cases), 36 run, 21 pass.
- All 15 non-passing rows are the AppKit ⌘ measurement rows: delivered with ⌘, wrong meaning.
- The adopted policy rows passed 5/5. Every pointer-route `none` row passed for `pid`,
  `skylight` and `skylight_primer`, and so did AXPress.
- Frontmost app, hardware pointer and target activation were unchanged in all 36 rows.
- The target window reported `onScreen: false` throughout: the display without the
  pointer was showing another Space. These AppKit rows therefore also cover delivery to
  a window off the current Space. The z-order check reported `unknown`, since off-screen
  windows have no on-screen order.

## Not verified
- macOS 14.2–26, Intel, and any real Electron app. The bundle detection covers Electron,
  but no Electron fixture was run.
- Whether `SLEventPostToPid` differs from `CGEventPostToPid` on older releases.
- The Chromium column under the focus-guard rules, which needs `MACOS_COMPUTER_USE_E2E_FOREGROUND=1`.
  This includes whether Chrome's CDP-created background window takes the foreground.
- The `chromium_window_hidden` warning path under the current no-full-screen suite.
- The z-order raise check against an on-screen target.
- Drag in Chromium, and canvas or game apps.

## Scroll direction under natural scrolling (hotfix after 4acd59c)

Commit 4acd59c stopped applying the natural-scrolling preference to synthetic wheel deltas,
based on a Chromium run in a macOS 27 VM. On this Mac (natural scrolling on,
`com.apple.swipescrolldirection = 1`) a background `macos_scroll` "down" then scrolled the
AppKit fixture up, and the worker replied `{"scroll":{"moved":true,"route":"wheel_event"}}`
(`eval-bench` worktree: `artifacts/bench-main-4acd59c-2026-10-16T20-13-57-018Z`, scroll 5/10;
`artifacts/bench-scroll-probe-2026-10-16T20-20-56-358Z`, scrollY 300.5 → 0 for "down").
On 7f4529b all 10 scrolls went the requested way.

### Failure modes (listed before the fix)

1. One fixed wheel sign is right on one Mac and wrong on another: the system applies the
   user's natural-scrolling inversion to synthetic wheel events in some sessions (this Mac)
   and not in others (the VM run behind 4acd59c). "down" scrolls up.
2. App types disagree: AppKit reads `NSEvent.scrollingDeltaY`, Chromium reads the raw CG
   point deltas, so a correction made for one may break the other.
3. The preference is read wrongly: `com.apple.swipescrolldirection` missing (fresh user or
   VM) is treated as "on" while the system behaves as "off", or a changed setting is not
   seen by a running worker.
4. The effect check verifies movement but not direction. A wrong-way scroll is reported as
   `moved: true` and the scroll-bar fallback never runs.
5. After a wrong-way wheel, the fallback computes its target from the moved position (the
   net result is short or still wrong), or a late wheel tail moves the area again after the
   scroll bar was set.
6. At an edge, no movement is possible ("up" at the top). That is not a wrong direction,
   and it must not be reported as success either.
7. The direction cannot be measured: no AX scroll-bar value (Chromium web scrollers), so the
   result must say `unverified`, not claim the requested direction.
8. AppKit smooths a wheel event into a train of events over about 250 ms. A check that
   reads too early sees partial or no movement and runs the fallback on top of the wheel.
9. Horizontal scrolling inverts independently of vertical (wheel 2), or the axis is
   swapped, so left/right fail while up/down pass.
10. The "direction inverted from device" CG field (raw value 137, behind
    `NSEvent.isDirectionInvertedFromDevice`) is not in the public `CGEventField` enum. It
    may be ignored or absent on another release, so the direction check must back it up.
11. Tests pass vacuously: a "down" from the top cannot move the wrong way, so the fallback
    rescues it. Direction tests must start mid-document, on both axes.
12. Covering the other preference by changing the user's setting. Not allowed; the
    natural-scrolling-off case stays unverified on this Mac.

### Measurements

This Mac: macOS 27.0.1 (26A434), Apple M3 Max, natural scrolling on. A scratch probe
(`artifacts/scroll-probe-2026-10-16T20-47-51-590Z`, not part of the suites) posted one background
wheel event of 120 px to the AppKit fixture's text area, starting at x 300, y 600. The fixture
logged every scroll event it received.

| posted delta for the request | field 137 | received in AppKit | moved |
|---|---|---|---|
| −120 for "down" (4acd59c) | not set, 0 or 1 | 0, +22, +32, +35, … (12–14 events) | up (y 600 → 324) |
| +120 for "down" (7f4529b) | not set or 1 | 0, −22, −32, … | down (y 600 → 876) |
| +120 for "up" (4acd59c) | not set or 1 | negative | down (y 876) |
| −120 for "right" / +120 for "left" (4acd59c) | not set or 1 | reversed | x 24 / x 576 |

- The window server flips the delta itself: the received CG point delta (field 96) equals the
  flipped `scrollingDeltaY`. It also smooths one posted event into a train of events.
- Field 137 (`NSEvent.isDirectionInvertedFromDevice`) arrived exactly as posted. Setting it changed
  neither the sign nor the movement, so marking a synthetic event as "already inverted" does
  nothing here.
- Chrome on this Mac behaved like AppKit. The 2026-10-16 12:48 host matrix
  (`.claude/worktrees/agent-acb12b0764557dd21/artifacts/chromium-input-2026-10-16T12-48-32-668Z`),
  run with the preference-based sign that existed until 4acd59c, scrolled Chrome down for
  "down" (`scrollTop` 634 foreground, 720 background and occluded). So no per-app mapping is needed.
- The VM differs per session, not per app. In the macOS 27, 15 and 14 VMs, a posted wheel arrived
  once, unsmoothed and not inverted: the AppKit fixture received −300 for "down" and +150 for
  "up" after 4acd59c (`artifacts/vm/mcu-macos-27/2026-10-16T19-17-53-967Z`, e2e
  `fixture-state.json`), and +300 for "down" before it
  (`artifacts/vm/du-macos-14/2026-10-16T17-16-21-541Z`). Chrome got DOM `deltaY: -300` for a
  posted +300 (`artifacts/vm/mcu-macos-27/2026-10-16T19-05-24-403Z`). The guest has no
  `com.apple.swipescrolldirection` value, so the preference reads as on there.

### Adopted mechanism (`native/WheelDirection.swift`)

- The worker measures whether this session inverts posted wheels. It posts one 40 px toward-end
  wheel event to its own process and reads the sign `NSApp.nextEvent` delivers, skipping the
  train's leading zero. The result is cached per natural-scrolling value; the preference is read
  fresh on every scroll from the global domain (`CFPreferences`, missing = on). If nothing arrives
  within 0.5 s, the preference decides, as before 4acd59c.
- The probe's own smoothed train is drained (until 150 ms pass without an event, at most 1 s)
  before the real event is posted. Otherwise the target's train started with the probe's
  remainder: +11 before −18, −33, … on a "down".
- The target then receives a negative delta toward the end. The worker posts the opposite sign
  where the session inverts. The result reports `scroll.wheelInversion`:
  `{inverted, source: "measured" | "preference" | "override", naturalScrolling}`.
- `MACOS_COMPUTER_USE_WHEEL_INVERTED=0|1` in the worker's environment overrides the
  measurement, for a session where it is wrong or unavailable. The native E2E sets the opposite
  value in a second stdio worker to force a genuinely wrong-way wheel.
- The effect check reads the requested axis of the enclosing AX scroll area before and after.
  `scroll.direction` is `requested`, `opposite`, `none` or `unverified`; `unverified` means the
  axis has no readable value, or nothing to scroll. `opposite` and `none` both run the scroll-bar
  fallback, from the starting position, after a wrong-way wheel's tail has settled. The result is
  then `route: "scroll_bar"` with `wheel: "opposite" | "ignored"` and the final `direction`.
  The `moved` flag is gone, so a wrong-way scroll is never reported as moved.
- Chromium web scrollers expose no scroll-bar value here, so Chrome scrolls report
  `direction: "unverified"`. Their direction comes from the measured session sign.

### Verification (2026-10-16)

This Mac, natural scrolling on, background delivery, worker `inverted: true, source: measured`:
- `bun run e2e` passed (`artifacts/e2e-2026-10-16T21-45-12-084Z`; with the details below also
  `artifacts/e2e-2026-10-16T21-08-50-982Z`). The AppKit text area moved from y 600 / x 300 the
  requested way through the wheel itself (`route: wheel_event`, `direction: requested`): down to
  947, up to 253, right to 647, left to 0. Each received 13–14 smoothed events, all pointing
  the requested way. The forced wrong-way wheel went up (delivered 0, −27, −40, −44). The
  result was `wheel: "opposite"`, `route: "scroll_bar"`, `direction: "requested"`, and the
  area ended at y 750: the start plus the requested 150.
- Before the fix, the same requests on 4acd59c went the other way in all four directions (the
  probe table above).
- The first run with the self-probe failed the wheel-sign check. The fixture's train began
  with the probe's remainder (+11), so the probe's train is now drained
  (`artifacts/e2e-2026-10-16T20-57-47-572Z`).
- `bun e2e/chromium-input.ts` was `blocked` here: only the built-in display was connected, and
  the suite needs a second display without the pointer (`artifacts/chromium-input-2026-10-16T21-45-32-081Z`).

macOS 27 VM (`mcu-macos-27`; all VMs were stopped and the run held the E2E lock),
`artifacts/vm/mcu-macos-27/2026-10-16T21-46-29-509Z`. The worker reported `inverted: false,
source: measured` while the preference read as on, the case the pre-4acd59c code got wrong:
- `native` passed (`e2e-2026-10-16T21-46-35-450Z`). Background and foreground, each direction
  moved exactly 150 px through one unsmoothed wheel event with the requested sign. The forced
  wrong-way wheel was repaired as on this Mac.
- `chromium-input`, filtered to `scroll$`, passed 5/5: Chrome background, foreground and
  occluded, and the AppKit scroller in the background and foreground. Each went down, up,
  right and left from mid-document; one DOM/AppKit wheel event of 300 px each, all with the
  requested sign. Chrome reports `direction: "unverified"` (no scroll-bar value).
- An earlier unfiltered VM run (`artifacts/vm/mcu-macos-27/2026-10-16T21-13-37-045Z`) stopped
  making progress after `chromium/background/skylight/command/right_click`, before any scroll
  row. The guest agent stopped answering and the VM was stopped. Its `native` failure was a
  harness bug since fixed: the wrong-way test's second worker invalidated the main session's
  observation.

### Not verified
- Natural scrolling off on a Mac (the user's setting was not changed). The worker measures
  rather than assumes, so it should send the plain sign there; no run shows it.
- Chrome on this Mac with the new code (the suite was blocked; the evidence for inversion in
  Chrome on this Mac is the 12:48 matrix run with the old preference-based sign).
- Electron apps, other macOS releases on real hardware, Intel, and macOS 14/15/26 VMs for this change.
- What makes a session invert (a pointing device with scroll acceleration attached is a
  guess); the worker measures the effect, not the cause.

