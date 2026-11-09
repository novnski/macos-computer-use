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

## Background Command-click contract

Native background Chromium Command-click is unsupported on the macOS 27 target. A trusted
Command-link click can open an inactive tab and still cause Chrome to activate its containing
window. The engine refuses the background request before consuming the observation or posting
input and returns `chromium_command_click_requires_foreground`. This applies to both element
and coordinate clicks. An AX role or pointer route cannot certify how the target handles the
gesture.

An explicitly authorized foreground click can use `foreground: "lease"` with `key: "cmd"`
and the default pointer route. It follows the existing foreground policy and lease restoration.
To open a known URL directly in a background tab, use `browser.tabs.new({url, visible: false})`
on a connected browser. [Browser tab API](../BROWSER-API.md)
The background refusal sends no input and gives no permission to activate. Unmodified background
clicks keep their existing contract.

The arm64 macOS 27.0 (26A428) guest gate for build d0de5e9673403223 reproduced app activation
or window-order raises after correct trusted Command-tab effects, even with the synthetic focus
envelope omitted. Independent guest commands confirmed the OS and architecture, and the fixture
reported one AppKit screen. Live CDP identified Chrome for Testing 156.0.8078.4. Static readback
of the selected bundle confirmed that version and its declared executable after the run. One plain SkyLight pass did not survive repeated
observations. The route aliases CoreGraphics in that guest. These are failed background-capability
results and remain recorded as such.

Chromium independently requests a window show for gesture-driven navigation while removing
active-tab insertion for a background tab. Showing an already visible browser widget can activate
it. [Pinned navigation delegate](https://github.com/chromium/chromium/blob/156.0.8078.4/chrome/browser/ui/browser_web_contents_delegate/browser_web_contents_delegate.cc#L531-L537) · [Pinned tab normalization](https://github.com/chromium/chromium/blob/156.0.8078.4/chrome/browser/ui/navigator/browser_navigator.cc#L413-L419) · [Pinned browser show](https://github.com/chromium/chromium/blob/156.0.8078.4/chrome/browser/ui/views/frame/browser_view.cc#L1519-L1543) · [Pinned Cocoa activation](https://github.com/chromium/chromium/blob/156.0.8078.4/components/remote_cocoa/app_shim/native_widget_ns_window_bridge.mm#L990-L999)

## Adopted policy (`native/PointerRoute.swift`)

- AXPress stays first for element clicks (unchanged in `act()`).
- **⌘ is never added** to background pointer events, for every app type
  (`backgroundModifier: "auto"` → none). Explicit background Chromium Command-click is
  refused before input as described above.
- **Chromium/Electron/CEF** (detected from the bundle: `Electron Framework`, `Chromium
  Embedded Framework`, or a `… Helper (Renderer).app`) use `SLEventPostToPid`. The macOS 27.0
  (26A428) guest reported that the resolved symbol aliases `CGEventPostToPid`. **Other apps**
  keep the public `CGEventPostToPid`.
- **No primer by default.** `pointerRoute: "skylight_primer"` sends it on request, at a
  point outside the union of all displays. (-1,-1) is a visible point on this Mac's
  second display, which sits above the main one.
- **Missing SkyLight symbol.** An explicit `skylight`/`skylight_primer` request fails with
  `skylight_unavailable` before any input. `auto` falls back to `pid` and says so in the
  action result (`pointer.fallback: "skylight_unavailable"`) for permitted unmodified input.
  The capability is reported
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
- **Command-click coverage.** The native background trusted Meta/new-tab/no-raise requirement
  remains an unsupported capability with retained failure evidence. Background Command-click
  cases assert explicit refusal, no DOM events, no extra tab and unchanged foreground, window
  order and pointer. After each verified link refusal, the same observation must support one
  unmodified same-tab click and then reject a spent-authority probe without another effect.
  A separate explicit foreground lease must produce one trusted Command click and one exact
  destination tab while preserving the original document. An uncertain supported call stops
  the reuse sequence. There is no measured-raise exemption.
- **Front restored after a raise.** With foreground tests, after a row brings a test app to the
  front the suite reactivates the original app (`restoredFrontAfter` in the records), so the next
  background row starts from a real background placement. Before this (PR #20), one raise left
  Chrome in front and every later background row, including all seven adopted-policy rows,
  failed its precondition without acting.
- **Measurement rows run on request.** Every background and occluded row runs by default, all
  actions on every explicit route (pid, skylight, skylight_primer, with and without ⌘): the
  suite-wide "no test app came to the front" check applies to them. Background Chromium
  Command-click combinations must refuse before input; supported combinations must preserve
  window order. Explicit-route rows with the app already in front cannot show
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

See [Scroll direction under natural scrolling (hotfix after 4acd59c)](chromium-scroll-direction.md#scroll-direction-under-natural-scrolling-hotfix-after-4acd59c).

### Failure modes (listed before the fix)

See [Failure modes (listed before the fix)](chromium-scroll-direction.md#failure-modes-listed-before-the-fix).

### Measurements

See [Measurements](chromium-scroll-direction.md#measurements).

### Adopted mechanism (`native/WheelDirection.swift`)

See [Adopted mechanism (`native/WheelDirection.swift`)](chromium-scroll-direction.md#adopted-mechanism-nativewheeldirectionswift).

### Verification (2026-10-16)

See [Verification (2026-10-16)](chromium-scroll-direction.md#verification-2026-10-16).

### Not verified

See [Not verified](chromium-scroll-direction.md#not-verified).
