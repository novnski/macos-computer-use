# Desktop topology and precise window operations

`desktop_layout` (`cua.getLayout()`) reads displays, Spaces, windows and where the
user is working. `desktop_window` (`app.getWindows()`, `app.setWindowFrame()` and
related app methods) changes one target app window through Accessibility, in the
background, without activating the app or moving the pointer.

## Failure modes (written before implementation)

### Layout read

1. Displays are added, removed or rearranged during the read, so displays, frames and
   window membership disagree. Read the CG display list before and after; retry once,
   then fail with `topology_changed`.
2. An `NSScreen` for a `CGDirectDisplayID` is missing or stale. Report `visibleFrame:
   null` with a reason instead of copying the full bounds.
3. Cocoa (bottom-left) and CG (top-left) coordinates are confused, which is wrong for
   any display above or below the main display. Convert against the primary screen's
   height; E2E checks that every visible frame lies inside its display bounds and
   matches an independent NSScreen read from the fixture process.
4. Mirrored displays share bounds. Report mirror state and assign windows only to the
   mirror-set master, never to two displays.
5. The private `SLSCopyManagedDisplaySpaces`/`SLSCopySpacesForWindows`/
   `SLSMainConnectionID` symbols are absent (older or newer macOS). Report
   `spaces.available: false` with `private_api_unavailable`; the layout still succeeds.
6. SkyLight returns an unexpected structure. Type-check every field; treat a mismatch
   as unavailable instead of crashing or guessing.
7. SkyLight Space dictionaries contain unrelated user data (window-set bundle IDs).
   Copy only whitelisted fields: IDs, UUID, type, full-screen owner PID and window.
8. "Displays have separate Spaces" is off: one managed entry covers every display.
   Map it to all displays and report `separateSpaces`.
9. Screen Recording is missing, so `kCGWindowName` is absent. Report
   `titlesAvailable: false` and `title: null`; never fill other apps' titles from AX.
10. Hundreds of windows. Bound by `limit` (default 200, max 1000), on-screen windows
    front to back first, then the rest; report totals and `truncated`.
11. A window spans displays, or lies outside every display (hidden or parked). Use the
    largest intersection; report `displayId: null` when there is none.
12. Minimized windows and windows on other Spaces are not on screen. Report
    `onScreen: false`; Space IDs come from SkyLight when available, `[]` otherwise.
13. Without Accessibility the frontmost app's focused window is unknown. Fall back to
    its front-most on-screen CG window and label the `source`.
14. The pointer lies outside every display during reconfiguration: `displayId: null`.
15. The read must not activate apps, start captures, create event taps or show
    activity; it is refused while the operator has paused computer use.

### Window operation

1. The window ID is unknown, belongs to another app, or the app has several windows
   and none was named: `window_not_found` / `window_required`.
2. R5: two windows with identical frames resolve to the wrong AX element. Use the
   private `_AXUIElementGetWindow` ID; the frame fallback refuses an ambiguous match
   with `ambiguous_window` instead of picking one.
3. The window is on another Space and absent from `kAXWindows`:
   `window_not_accessible`.
4. Missing Accessibility: `accessibility_permission_required`; nothing changes.
5. Operator Pause, Stop all, or per-app Stop: `operator_paused` / `app_stopped_by_user`
   before any mutation; checked again before each AX write.
6. The user is interacting with the target: `user_interaction_active` /
   `user_intervention_requires_observation` before any write.
7. Another native action holds the host lock: `action_busy`.
8. Size change on a non-resizable window: `window_not_resizable`; position not
   settable: `window_not_movable`. Refused before writing anything.
9. The app constrains size (min/max, aspect, content rules). Read back and report the
   actual frame with `matched: false`; do not loop or retry.
10. Non-finite, zero/negative or absurd values: `invalid_frame`. A frame that would
    leave less than a 100x20 pt strip on any display: `frame_offscreen` (no lost windows).
11. Frame/move/raise/full-screen on a minimized window: `window_minimized`; frame or
    move on a full-screen window: `window_full_screen`.
12. Full screen unsupported (no settable `AXFullScreen`): `full_screen_unsupported`.
    Full screen always switches the display's Space and macOS then activates the app,
    so it is refused with `space_switch_not_allowed` unless `allowSpaceSwitch: true`.
13. Minimize and full-screen transitions are asynchronous. Poll a bounded readback;
    report `settled: false` with the last observed state on timeout; never re-issue.
14. macOS or the app activates the target during the operation. Detect the frontmost
    change and report `frontmost.changed`; never silently activate another app.
15. Moving to a display that currently shows a full-screen Space: the window lands on
    that display's desktop Space and is not visible, and leaves `kAXWindows`. Report
    `hiddenSpace` with a warning; the session keeps the resolved AX element (`match:
    "retained"`) so it can move the window back.
16. Moving to a display: unknown display `display_not_found`. A window larger than the
    target visible frame shrinks when resizable; otherwise it is pinned to the visible
    origin and `clamped` is reported.
17. Close: only the window's AX close button, only for operation `close`; absent or
    disabled `close_unavailable`; a remaining window (save sheet) is reported.
18. Every attempted mutation, including a failed one after an AX write, invalidates the
    app's observations; the JS binding requires a fresh read before coordinate input.
19. A worker timeout during a transition has an unknown outcome; never replay.
20. AX writes go only to the target window element; no CG events, so the hardware
    pointer and other apps' windows stay unchanged (E2E compares both).
21. The user's input reaches the target while a window operation is pending: refused
    before any write; `get` is an explicit window-state read that re-authorizes window
    operations (never an older observation's element input).

### Smart placement (written before implementation)

The user works on the *focus display*: the display holding the frontmost app's focused
window, else the display under the hardware pointer, else the main display. Agent windows
go to an *agent display*: any other display, preferring the least visible user activity.

1. One display: there is no agent display. Windows stay where they open; nothing is
   activated or moved (`placement.reason: "single_display"`).
2. The focus display cannot be determined (no frontmost app, no AX, pointer between
   displays): fall back to the pointer display, then the main display, and say which.
3. Several candidates: score visible user activity (pointer present, a full-screen
   Space shown, share of the visible frame covered by on-screen user windows); agent
   apps of this session do not count as user activity. Ties are deterministic.
4. The only candidate shows a full-screen Space (for example the user's video): the
   window lands on that display's hidden desktop Space. It does not switch Spaces and is
   reported (`hiddenSpace: true`); it is still captured and reachable in this session.
5. Never move a user window. `desktop_start_app` moves only windows that appear after
   it launched the app: every window of a fresh launch, only new windows of an app that
   was already running. Only standard windows and dialogs move; panels, sheets,
   minimized and full-screen windows do not.
6. A window can appear before the AX observer is registered (AX not ready right after
   launch). A bounded CG scan backs up `kAXWindowCreatedNotification`.
7. The app repositions a new window after creation (state restoration). Verify after a
   short settle and re-apply at most once; report what happened.
8. The user is touching the app, the operator paused, or the app was stopped: do not
   move; retry only while quiet and within a deadline, then record it as skipped.
   Per-app Stop and session end stop the watcher and release its observer and tap.
9. Another native action holds the host lock: defer the move, never interleave.
10. The app activates itself on launch (R6): not prevented by placement; detected and
    reported in the watcher status (`activatedItself`).
11. The focus display changes while the app opens windows: decide per window, keeping
    the app's previous agent display while it is still not the focus display.
12. `move_to_agent_display` with no agent display: `no_agent_display`; already there:
    `unchanged`. Placement decisions are exposed in `desktop_layout` (`userFocusDisplay`,
    `agentDisplay`, `placement`) so the agent can explain them.
13. The Agent Desk's private virtual display is the preferred agent display while it is
    enabled (`Placement.preferredAgentDisplay`), and only when it is not the focus display.
    `desktop_start_app` with `onAgentDesk: true` hands the launch to the Agent Desk, which
    manages and restores those windows; placement does not also watch it.
14. The user cannot see a window on a hidden desktop Space. This is intended (it does not
    disturb the user and stays capturable), and it is always reported: `hiddenSpace` in the
    `desktop_start_app` result and in each placement event, in every move result, per
    window in `desktop_layout`, and as `placement.hiddenSpaceWindows`.
15. The always-on focus guard reverts agent-caused activations and Space switches. An
    explicitly allowed full-screen change allows the target's activation first; the
    guard's raise-only Space revert can still undo it (foreground run pending).

## Contract

`desktop_layout` returns `displays` (id, UUID, global CG `bounds`, `visibleFrame`
excluding menu bar and Dock, `pixelSize`, `scale`, `isMain`, `isBuiltin`, `name`,
`rotation`, `mirror`, `arrangement` relative to the main display, current Space),
`spaces` (per display current Space, Space list with `fullScreen` and owner PID; or
`available: false`), `windows` (layer 0, every app, front to back: `windowId`, owner,
`title` only when CGWindowList exposes it, `bounds`, `displayId`, `spaceIds`,
`zIndex` among on-screen windows, `onScreen`, `alpha`), `user` (frontmost app, its
focused window and display, hardware pointer and its display), `userFocusDisplay`,
`agentDisplay` and `placement` (focus source, reason, scored candidates, this
session's placement watchers and their events).

`desktop_window` operations: `get`, `set_frame` (any of x/y/width/height), `move_to_display`,
`move_to_agent_display`, `minimize`, `unminimize`, `enter_full_screen`, `exit_full_screen`
(both need `allowSpaceSwitch: true`), `raise`, `close`. Mutations return `status` (`dispatched` or `unchanged`), `before`,
`after` (read back), `requested`, `matched`, `settled`, `frontmost`, `hiddenSpace` when
the window ended on a Space that is not shown, and `requiresObservation`.
`desktop_start_app` takes `placement: "agent_display"` (default) or `"none"` and returns
the decision and whether a watcher started. cua: `cua.getLayout()`, `app.getWindows()`,
`setWindowFrame`, `moveWindowToDisplay`, `moveWindowToAgentDisplay`, `minimizeWindow`,
`unminimizeWindow`, `enterFullScreen`, `exitFullScreen`, `raiseWindow`, `closeWindow`.

## Verified behavior (macOS 27.0.1, Apple M3 Max, built-in 3456x2234 + external 1920x1080)

- `_AXUIElementGetWindow` resolves both identical-frame twins and every native-suite
  observation window (`match: "window_id"`).
- The external display sits above the main display (CG y = -1080); visible frames match
  an independent NSScreen read in the fixture process.
- A window moved to a display showing a full-screen app lands on that display's hidden
  desktop Space; no display switches Spaces. It leaves `kAXWindows`, and the retained
  element moves it back.
- Entering full screen on a background window switches its display to the new Space;
  about a second after the frame settles macOS makes that app frontmost. The tool waits
  for it and reports `frontmost.targetActivated`.
- Exiting full screen can bring the window back at an older frame (macOS 26 and 27 VMs
  restored the launch frame). `exit_full_screen` then sets the frame the worker recorded when
  it entered full screen and reports `frameRestored` with AppKit's frame and the result.
- AXRaise on a background app makes the window the app's main window but leaves the
  on-screen order unchanged (reported as `frontWithinApp: false`, `matched: false`).
- During a full-screen Space transition CGWindowList reports the departing Space's
  windows at shifted positions; they return when the animation ends (the E2E compares
  other apps' frames only once the window server is still).
- AppKit keeps a closed NSWindow's CG row when `isReleasedWhenClosed` is false; close
  is confirmed by the destroyed AX element.
- Placement: user focus on the built-in display (focused window), agent display = the
  external display showing a full-screen video Space; all three windows of a fresh
  launch, including one created 2 s later, moved there without activation or a Space
  switch; a relaunch kept the existing windows and moved only a new one.

Default runs are background-only. Full screen in/out, the companion-frontmost checks and
operator Pause/per-app Stop through the status menu need `DESKTOP_USE_E2E_FOREGROUND=1`.
Full screen in/out passed in an earlier foreground run
(`artifacts/topology-2026-10-16T12-46-47-518Z`); Pause/Stop are not yet verified live.

## Private API provenance

`native/TopologyPrivate.swift` is the only place these are resolved, with `dlsym` at
runtime: `_AXUIElementGetWindow` (HIServices), `SLSMainConnectionID`,
`SLSCopyManagedDisplaySpaces`, `SLSCopySpacesForWindows` (SkyLight; `CGS` aliases as
fallback). All are read-only and long used by yabai, Hammerspoon, AltTab and Amethyst.
Presence was verified on macOS 27.0.1 (Apple M3 Max) only.
