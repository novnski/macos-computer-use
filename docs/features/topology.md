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
13. Minimize and full-screen transitions are asynchronous. Poll a bounded readback;
    report `settled: false` with the last observed state on timeout; never re-issue.
14. macOS or the app activates the target during the operation. Detect the frontmost
    change and report `frontmost.changed`; never silently activate another app.
15. Moving to a display that currently shows a full-screen Space: the window lands on
    that display's desktop Space and is not visible. Report `onScreen`/`spaces`.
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

## Contract

`desktop_layout` returns `displays` (id, UUID, global CG `bounds`, `visibleFrame`
excluding menu bar and Dock, `pixelSize`, `scale`, `isMain`, `isBuiltin`, `name`,
`rotation`, `mirror`, `arrangement` relative to the main display), `spaces`
(per display current Space, Space list with `fullScreen` and owner PID; or
`available: false`), `windows` (layer 0, every app, front to back: `windowId`, owner,
`title` only when CGWindowList exposes it, `bounds`, `displayId`, `spaceIds`,
`zIndex` among on-screen windows, `onScreen`, `alpha`) and `user` (frontmost app, its
focused window and display, hardware pointer and its display).

`desktop_window` operations: `get`, `set_frame` (any of x/y/width/height), `move_to_display`,
`minimize`, `unminimize`, `enter_full_screen`, `exit_full_screen`, `raise`, `close`.
Mutations return `status: "dispatched"`, `before`, `after` (read back), `requested`,
`matched`, `settled`, `frontmost` and `requiresObservation: true`.

## Private API provenance

`native/TopologyPrivate.swift` is the only place these are resolved, with `dlsym` at
runtime: `_AXUIElementGetWindow` (HIServices), `SLSMainConnectionID`,
`SLSCopyManagedDisplaySpaces`, `SLSCopySpacesForWindows` (SkyLight; `CGS` aliases as
fallback). All are read-only and long used by yabai, Hammerspoon, AltTab and Amethyst.
Presence was verified on macOS 27.0.1 (Apple M3 Max) only.
