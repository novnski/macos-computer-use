# Agent Desk and escape guard

The Agent Desk is a private virtual display, "Desktop Use Agent Desk", that holds the
agent's target windows. The user never looks at it, so the agent's windows do not
appear on the user's screens, and the system still treats them as visible: Chromium
does not throttle them as occluded and ScreenCaptureKit still captures them. The
escape guard keeps a target's new windows on the desk and undoes a target's
self-activation. The desk is opt-in and exists only between an explicit
`enable` and its release.

## Failure modes (written before implementation)

Each item lists the failure and the required behaviour. Codes follow
[the failure contract](../FAILURE-CONTRACT.md).

### Creation and private API

1. **Classes or selectors missing** (private CoreGraphics API removed or renamed in a
   later macOS). Resolve every class/selector at runtime. When one is missing, `status`
   reports which one and `enable` fails with `agent_desk_unavailable`. Never crash.
2. **Creation refused** (`initWithDescriptor:` returns nil, `applySettings:` returns NO,
   or the display ID is 0). Fail with `agent_desk_creation_failed`, record the reason in
   `status.capability.lastCreationError`, and release any partial object.
3. **Display never comes online** in `CGGetOnlineDisplayList` or `NSScreen.screens`
   within the deadline. Tear the display down and fail with `agent_desk_not_online`.
   Never return a display ID the window server does not list.
4. **Requested mode ignored** (reported on macOS 26: the display always runs its
   preferred mode). Report the actual point bounds, pixel size and scale read back
   from CoreGraphics; never assume the requested size.
5. **ScreenCaptureKit does not list the display.** Report `sckListsDisplay: false`
   (or `null` without Screen Recording permission). Window capture uses
   desktop-independent window filters, so it is checked separately by the E2E.
6. **Termination by the system** (the termination handler fires or the display
   disappears from the online list). Mark the desk lost, restore journaled windows to
   their original frames, and report an `agent_desk_lost` event.

### User's screens and arrangement

7. **User windows reshuffled on attach or detach.** Never move a window that is not a
   desk target. The E2E snapshots every non-fixture window before and after the full
   cycle and fails on any move; overlay windows that apps reposition themselves on a
   display change are reported separately with their owner.
8. **User displays move** when the arrangement is changed. Only the desk's origin is
   configured, with `kCGConfigureForAppOnly`, so it reverts when the worker exits.
   `enable` reads the user's display bounds back and reports `userDisplaysMoved`.
9. **Cursor wanders onto the desk.** Place the desk at the far bottom-right corner
   of the user's display union. macOS snaps it to touch a user display only at a
   corner point, so the pointer can cross only through that exact corner. `status`
   reports the contact type, and the guard reports a `pointer_on_agent_desk` event if
   the hardware pointer is ever inside the desk. The desk never warps the pointer.
10. **Mission Control and Spaces side effects.** With "Displays have separate Spaces",
    the desk has its own Space and menu bar and Mission Control shows it. This is
    documented, not hidden. A fixed vendor/product/serial identity keeps
    WindowServer from adding a new display record on every run.
11. **Screens blink** when a display is attached or removed. Create only on explicit
    request; never create or destroy speculatively. The E2E does one cycle per run.

### Windows

12. **Window refuses to move** (position not settable, AX error, or the window is still
    off the desk afterwards). Report `window_not_movable` / `window_move_refused` for
    that window and put it back at its original frame. Never retry blindly.
13. **Full-screen window** (own Space; AX moves are ignored or break the Space).
    Refuse with `window_fullscreen`; never exit full screen implicitly.
14. **Minimized window.** Skip with `window_minimized`; never unminimize it, which would
    show it on the user's screen.
15. **Window larger than the desk.** Shrink it to fit and restore the original size on
    release.
16. **Window the target app moves back** (re-centering after launch). Put it back on the
    desk during a short grace period after placement. After that, a window that leaves
    the desk is treated as the user's choice: it is no longer managed and a
    `window_left_agent_desk` event is reported.
17. **Restore fails** (app resized it, window closed, app quit). Report the actual frame
    and `restored: false`; a closed window or exited app is dropped from the journal.
18. **Wrong window restored** (PID reuse, identical frames). Journal entries carry PID,
    bundle ID, launch date and CGWindowID; restore only when all match.

### Escape guard

19. **New window or sheet appears on the user's screen.** AXObserver window-created
    notifications plus a periodic sweep move new windows of a desk target to the desk
    immediately. Sheets stay attached to their parent on the desk. A brief flash
    before the move is still possible; the E2E measures how long the window stayed
    on a user display.
20. **Observer cannot register** (app still launching). Retry on every sweep while
    still sweeping.
21. **Target activates itself** during agent work. Re-activate the user's previous app
    (NSRunningApplication, then the AX frontmost attribute as fallback), restore its
    main window when possible, and report `target_self_activated` in the next result.
22. **User activated the target on purpose** (mouse click or Command-Tab in the last
    600 ms) or the agent called `desktop_activate_app`. Do not revert; report it as
    `target_activated_by_user` or `agent`.
23. **No previous app to restore** or reactivation refused. Report `restored: false`.

### Lifecycle

24. **Worker crash** leaves the display or stranded windows. The display dies with
    the process. Before moving a window, its original frame is written to a crash
    journal next to the worker socket. The next worker that obtains the journal lock
    restores the windows and clears the journal. A live worker holds the lock, so
    another worker never restores windows it does not own.
25. **Worker exit / SIGTERM / SIGINT / SIGHUP.** Restore every window and destroy the
    display before exiting. While the desk exists, signal handlers do this and then
    re-raise with a 2-second fallback, so a stuck main thread cannot make the worker
    unkillable.
26. **turn_ended / client disconnect.** Release that session's windows. Destroy the
    display when no session still references it.
27. **Operator Stop or Pause.** Restore every window and destroy the display.
    **Stop using <app>** restores that app's windows only.
28. **Target app exits.** Drop its windows from the journal; the desk stays.
29. **Concurrent sessions.** References are per session; `disable` from one session
    does not move another session's windows unless `force: true`.
30. **Accessibility missing.** `enable`, `move` and `release` fail with
    `accessibility_permission_required`. Startup recovery keeps the journal until a
    trusted worker can restore it.

## Contract

`desktop_agent_desk { action }`:

- `status` reports capability (classes and selectors present, last creation result),
  the display (ID, bounds, pixels, scale, contact), managed windows, journal and the
  last recovery. It does not create anything.
- `enable { width?, height?, hiDPI? }` creates the desk (default 1920x1080 points, 1x)
  or adds this session as a user of the existing desk.
- `move { app, windowId? }` (moveToAgentDesk) moves one window, or all windows of the
  app, to the desk and guards that app.
- `release { app?, windowId? }` restores this session's windows to their original frames.
- `disable { force? }` releases this session's windows and destroys the desk when no
  session still uses it.

`desktop_start_app { app, onAgentDesk: true }` requires an enabled desk. It launches
without activation, moves the app's windows to the desk as they appear and guards
the app. Guard events are delivered in the next successful native result of each
session that uses the target, under `agentDeskEvents`.

## Verified on this Mac only

macOS 27.0.1 (26A434), Apple M3 Max, built-in Retina display plus one external
1920x1080 display, separate Spaces per display. A standalone probe created a
1920x1080 virtual display in about 0.1 s. Its initial origin was (1728, 0), to the
right of the main display. Requesting the union corner placed it at (1728, 1117), which
touches the main display only at its bottom-right corner. No layer-0 window moved.
A third-party overlay (DockDoor, layer 25) repositioned itself when the display
attached. Everything below macOS 27 is unverified.
