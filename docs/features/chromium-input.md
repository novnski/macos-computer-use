# Chromium/Electron-safe background pointer input and the ⌘-click question

Status: failure modes written before implementation (2026-10-16). Measurements and the
adopted policy are recorded in the "Evidence" and "Adopted policy" sections below, and
were added after `e2e/chromium-input.ts` produced its result matrix.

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

## Failure modes (listed before implementation)

### Dropped or misrouted events
1. Chromium receives the posted event in the browser process but never forwards it to
   the renderer (no DOM `pointerdown`/`mousedown`/`click`), with no error from macOS.
   The tool would report `dispatched` for a no-op.
2. Only part of a click arrives (down without up, or up without down): a stuck
   button state in the page, a half-started drag or text selection.
3. Window-local location wrong (flipped Y, title-bar offset, Retina scale, second
   display with negative origin): the click lands on another element.
4. Event routed to the wrong window of the app (several Chrome windows, DevTools,
   popups): `windowInfo` picks the first window when the point matches several.
5. Double-click: Chromium uses `clickState`/timestamps; a missing or reset click count
   produces two single clicks instead of `dblclick`.
6. Scroll events are routed but Chromium ignores wheel events without phase
   information or ignores them for background/occluded windows.
7. Drag: `leftMouseDragged` without a matching hardware button state is ignored by
   Chromium, or the drag ends at the wrong point.
8. SkyLight symbol missing on another macOS release (private SPI): must fail with an
   explicit error code, never fall back silently to a route already proven to drop
   input for that app type.
9. `SLEventPostToPid` and `CGEventPostToPid` may be the same function on some releases;
   measuring "two routes" would then compare one route with itself. The capability
   report must say whether they alias.

### User-activation gate
10. The DOM event arrives but `navigator.userActivation.isActive` is false, so
    activation-gated behavior (popups, clipboard write, fullscreen, media play) is
    refused by the page/browser even though the click "worked".
11. The primer click itself has an effect: on a multi-display Mac (-1,-1) is a
    visible point on a display above or left of the main display, possibly over a
    window of the target app; on AppKit it may end editing, close a popover or start
    a window drag. The primer point must be outside the union of all displays and
    must not be sent to apps that do not need it.
12. The primer satisfies the gate only for a short time window; a long hold or a slow
    second click loses it.

### ⌘ semantics
13. ⌘ added to a background click changes the action: web links open in a new
    background tab (`metaKey`), web and AppKit lists toggle/extend selection instead of
    selecting one row, editors run go-to-definition, Finder toggles selection.
    Nothing reports an error; the agent sees "dispatched".
14. Removing ⌘ makes the background app activate, become key, or order its window to
    the front: the user's foreground app changes (violates the background contract).
15. A caller-requested modifier (`key: "cmd"`, `"shift"`) must keep its meaning; the
    route must not drop or duplicate it (⌘ via both flags and a held key).
16. ⌘ held state leaks: flags on the click but no matching `flagsChanged`, leaving
    the app's modifier state inconsistent for later keys.

### Right-click coercion
17. A synthetic `rightMouseDown` arrives in the page as `button: 0` (left click), so a
    "context menu" action follows a link or presses a button instead.
18. A real context menu opens in a background app: a modal menu-tracking loop that the
    user did not ask for and that blocks the target until dismissed.
19. AX `AXShowMenu` is unavailable on web content, or opens Chrome's native menu
    instead of firing the page's `contextmenu` handler.

### Occluded, hidden or off-Space renderer
20. Chromium marks a fully covered window occluded and its renderer hidden
    (`visibilityState: hidden`); input may still be processed but rAF/paint stall, or
    input is dropped until the window is visible again.
21. Window on another Space (user in a full-screen app): AX bounds still report the
    old geometry; event routing may need the window id from `CGWindowList` with
    `optionAll`; the renderer is hidden.
22. Minimized windows have no valid on-screen geometry: refuse rather than click.

### Cursor and foreground disturbance
23. The hardware pointer moves (a route that goes through the HID system/session tap
    warps the cursor).
24. The frontmost app changes during or after the action (activation by the click,
    by the primer, by the synthetic key-focus event, or by Chrome raising itself).
25. The target's window z-order changes (ordered front without app activation).
26. The page sees `document.hasFocus()` flip, firing blur/focus handlers in the user's
    foreground app or the target.
27. Concurrent user input during the action: covered by the intervention monitor; the
    new route must keep `checkAction()` before every non-release event.

### Measurement validity
28. Playwright's default Chromium flags (`--disable-backgrounding-occluded-windows`,
    `--disable-renderer-backgrounding`, focus emulation) hide exactly the behavior we
    measure. The fixture must launch Chrome for Testing directly with a fresh profile
    and read results over a raw CDP `Runtime.evaluate` only (no input domains, no
    emulation).
29. A result read too early reports "not received" for an event still in flight; read
    with a bounded wait and record the latency.
30. A previous case's state (selection, focus, hash, open tab) leaks into the next
    case; reset page state through CDP between cases.
31. Driving the user's own Chrome (`com.google.Chrome`) by bundle ID: the target is
    always addressed by the test browser's PID.

## Evidence (macOS 27.0.1 26A434, Apple M3 Max, two displays; Chrome for Testing 153.0.8010.12)

Only verified on this Mac. Nothing here has been run on macOS 14, 15 or 26.

### SkyLight and CoreGraphics are one function here
`dlsym` resolves `CGEventPostToPid` and `SLEventPostToPid` to the same address
(0x197278a2c in this boot), and `CGEventSetWindowLocation` is likewise
`SLEventSetWindowLocation`. The worker reports this as
`macos_permissions.pointerInput.skylight.aliasesCGEventPostToPid: true`. So "pid vs
SkyLight" cannot differ on 27.0.1. Cua's report (Chromium drops `postToPid`) either
applies to releases where the two functions differ, or to events built without the
fields this worker already sets (subtype 3, click state, window-under-pointer ids,
window-local location).

### Chromium needs the enhanced-interface flag for web AX
Chrome for Testing 153 rejects `AXManualAccessibility` (`kAXErrorAttributeUnsupported`,
-25205). Its `AXWebArea` appears about 2 s after `AXEnhancedUserInterface` is set, even
though that call reports `kAXErrorNotImplemented` (-25208). Setting it again on every
observation kept the web tree from ever appearing (each set seems to restart Chrome's
delay), so the worker now requests it once per process, and only for apps detected as
Chromium (`native/ChromiumAccessibility.swift`). Without this, AX element ids never
reached web content in Chrome.

### Matrix
Artifacts:
- `artifacts/chromium-input-2026-10-16T12-38-22-422Z`: first 18-row Chromium `pid` subset.
- `artifacts/chromium-input-2026-10-16T12-39-51-644Z`: first full matrix. Its occluded and
  other-Space rows were broken by real user input.
- `artifacts/chromium-input-2026-10-16T12-48-32-668Z`: full matrix, 167 rows, 135 pass;
  every failure is explained below.

These three runs predate the no-activation rule. They placed targets with
`macos_activate_app` on the test apps, and the other-Space column put a fixture window
in full screen. The current suite no longer does either; see "Current suite".

Cells: `pass` means delivered, correct meaning, frontmost app, hardware pointer and
target z-order unchanged, and the AppKit target not activated. `meta` means delivered
with ⌘/`metaKey`, so the meaning is wrong. `+front` means the frontmost app also changed.

| app | placement | route | ⌘ | button | link | list select | input focus | right | double | scroll | AXPress | AXShowMenu |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| chromium | foreground | pid / skylight / skylight_primer | none | pass | pass | pass | pass | pass | pass | | | |
| chromium | foreground | ax / auto | auto | pass | pass | pass | pass | pass | pass | pass | pass | pass |
| chromium | background | pid / skylight / skylight_primer | command (old default) | meta | meta+front | meta (toggles) | pass | meta | meta | | | |
| chromium | background | pid / skylight / skylight_primer | none | pass | pass | pass | pass | pass | pass | | | |
| chromium | background | ax / auto | auto | pass | pass | pass | pass | pass | pass | pass | pass | pass |
| chromium | occluded (fully covered) | pid / skylight_primer / auto | none | pass | pass | pass | pass | pass | pass | pass | | |
| chromium | other Space (renderer hidden) | pid / skylight_primer / auto | none | pass | pass | pass | pass | pass | pass | not applied | | |
| appkit | foreground | pid / skylight / skylight_primer / auto | none | pass | pass | pass | | pass | pass | | pass | |
| appkit | background | pid / skylight / skylight_primer | command (old default) | meta | meta (new tab) | meta (toggles) | | meta | meta | | | |
| appkit | background | pid / skylight / skylight_primer / auto | none | pass | pass¹ | pass | | pass | pass | | pass | |

¹ One `skylight/none/link_click` attempt saw the frontmost app change to pid 62200, a
non-test app (the user), while the fixture itself was not activated. Every other
front change in that run went to pid 62200 too, except the three ⌘ link rows.

Findings:
- **Delivery.** All three routes delivered every Chromium and AppKit pointer action,
  in front, behind, fully covered and on another Space. No dropped events.
- **User activation.** `navigator.userActivation.isActive` was true inside every
  delivered Chromium handler, with or without the primer, so the primer is unnecessary.
  It is also not harmless: the AppKit fixture's window received the primer down/up as
  real mouse events at window-local (-1250, 1642).
- **Right-click.** Synthetic right-clicks reached web content as `button: 2` with
  `contextmenu` and `auxclick`. They were never coerced to left clicks. `AXShowMenu` on
  web content fires a non-located `contextmenu` (button -1) without user activation.
- **⌘ (the old background default).** ⌘ changed the meaning of every Chromium and AppKit
  click: `metaKey` on all DOM events, list toggling instead of selecting, a new tab for
  links, "open in new tab" for the AppKit link button. A ⌘-click on a Chrome link
  also made Chrome the frontmost app in all three routes (pid 85150 → 85153, the browser).
- **No ⌘ needed.** Without ⌘, background clicks did not activate either app. Their
  windows stayed non-key (`document.hasFocus()` false, AppKit `isKeyWindow` false),
  frontmost and hardware pointer were unchanged, and the target was not raised. The
  per-PID key-focus event already sent for background delivery is enough.
- **Occlusion.** A fully covering window from another app did not make Chrome report
  `visibilityState: hidden` within 3 s, and all actions including scrolling worked.
- **Another Space.** Clicks still worked with `visibilityState: hidden`, but Chromium
  did not apply wheel scrolling (`scrollTop` stayed 0).
- **Foreground right-click.** In front, Chrome recorded `contextmenu` but no
  `mouseup`/`auxclick` for the right button. Behind, it recorded both. This was not
  investigated further.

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
  takes the foreground is not verified. The Chromium evidence is the matrix above.
- **Other skips.** Foreground cases, and the ⌘-click Chrome link case (measured to
  activate Chrome), also need `MACOS_COMPUTER_USE_E2E_FOREGROUND=1`. Otherwise they are
  recorded as skipped.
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

