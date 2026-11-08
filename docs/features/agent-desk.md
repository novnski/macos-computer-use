# Agent Desk and escape guard

The Agent Desk is a private virtual display, "macOS Computer Use Agent Desk", that holds the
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
   A new display can also make macOS switch a user display to another mode (a macOS VM's
   display jumped from 1024x768 to 1920x1080): `enable` re-applies each user display's
   previous mode, app-only, and reports `userModesRestored`.
9. **Cursor wanders onto the desk.** Place the desk at the far bottom-right corner
   of the user's display union. macOS snaps it to touch a user display only at a
   corner point, so the pointer can cross only through that exact corner. `status`
   reports the contact type, and the guard reports a `pointer_on_agent_desk` event (once per
   entry, with the point) if the hardware pointer is ever inside the desk. The desk never warps
   the pointer. The E2E's "never reported" check would pass vacuously if the event were never
   emitted, so it also places the pointer inside the desk once and requires the event.
10. **Mission Control and Spaces side effects.** With "Displays have separate Spaces",
    the desk has its own Space and menu bar and Mission Control shows it. This is
    documented, not hidden. A fixed vendor/product/serial identity keeps
    WindowServer from adding a new display record on every run.
11. **Screens blink** when a display is attached or removed. Create only on explicit
    request; never create or destroy speculatively. The E2E does one cycle per run.

### Windows

12. **Window refuses to move** (position not settable, AX error, or the window is still
    off the desk afterwards). Report `window_not_movable` / `window_move_refused` for
    that window and put it back at its original frame. Never retry blindly. When no window
    moved, the refusal's `details.windows` lists each window's own code and whether it was
    put back, plus `movable`, `actionable` and `match` for a `window_not_movable` window.
12a. **Window shown a moment ago reads as not movable** (not yet settable, or not yet matched
    to its window-server row). Nothing is written for that refusal, so its state is read
    again: for up to 1 s by `move`, and for 2 s of sweeps for a new window of a guarded app.
    Only then is it refused or left alone. On the VM an Electron window moved a moment after
    `ready` was refused this way, and the escape guard's new window was refused on its first
    sweep and then ignored for good.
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
21. **Target activates itself** during agent work. This and Space switches are handled
    for every agent target, not only desk targets, by the always-on
    [focus guard](focus-guard.md), which reports `target_self_activated` and
    `space_switch_reverted` under `focusGuardEvents`.
22. **User activated the target on purpose**, or the agent asked for it: not reverted
    (see the focus guard).
23. **No previous app to restore**, or reactivation refused: reported with
    `restored: false` (see the focus guard).

### Lifecycle

24. **Worker crash** leaves the display or stranded windows. The display dies with
    the process. Before moving a window, its original frame is written to a crash
    journal in the engine's desktop state directory. The next worker that obtains the
    journal lock (at startup, or at its next `enable`) restores the windows and clears
    the journal. A worker with a desk, a placed window, a pending recovery or an unsaved
    journal holds the lock, so another worker never restores windows it does not own.
    The MCP session of the crashed worker is not moved to a new one: it answers
    `engine_transport_failed`, and the next session (`mcu mcp`) starts the new worker.
24a. **An idle worker keeps the lock** (it stays running after its client left, as an E2E
    daemon or an app nobody quit). Every other worker's `enable` would fail with
    `agent_desk_owned_by_another_engine` for as long as it runs. The lock therefore marks
    desk ownership, not engine lifetime: a worker gives it up as soon as it has no desk,
    no placed window, no pending recovery and nothing unsaved, including right after a
    startup recovery that found nothing. When `enable` is still refused, the E2E records
    which processes hold the lock file, so the leaking suite can be named.
25. **Worker exit / SIGTERM / SIGINT / SIGHUP.** Restore every window and destroy the
    display before exiting. While the desk exists, signal handlers do this and then
    re-raise with a 2-second fallback, so a stuck main thread cannot make the worker
    unkillable.
26. **turn_ended / client disconnect.** Release that session's windows. Destroy the
    display when no session still references it. A release with nothing placed, pending or
    unsaved takes no input lock and touches no journal, so closing an idle session cannot refuse
    another session's action with `action_busy`. `turn_ended` still lets an action of its own
    session finish first: it waits up to 4 s, without taking the lock, while that session has
    another request in flight and input is held, then fails with `turn_action_still_holds_input`
    (outcome unknown). Disconnect does not wait: it cancels the session's requests first, and the
    lease stays until they finish.
27. **Operator Stop or Pause.** Restore every window and destroy the display.
    **Stop using <app>** restores that app's windows only.
28. **Target app exits.** Drop its windows from the journal; the desk stays.
29. **Concurrent sessions.** References are per session; `disable` from one session
    does not move another session's windows unless `force: true`.
30. **Accessibility missing.** `enable`, `move` and `release` fail with
    `accessibility_permission_required`. Startup recovery keeps the journal until a
    trusted worker can restore it.

## Contract

`macos_agent_desk { action }`:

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

`macos_start_app { app, onAgentDesk: true }` requires an enabled desk. It launches
without activation, moves the app's windows to the desk as they appear and guards
the app. Guard events are delivered in the next successful native result of each
session that uses the target, under `agentDeskEvents`.

Self-activation and Space switches of desk targets are reverted by the
[focus guard](focus-guard.md).

## Private API surface

`native/AgentDesk.swift` resolves `CGVirtualDisplay*` (classes and selectors checked
before use) and `_AXUIElementGetWindow` (with a public CGWindowList frame-match
fallback) at runtime, with provenance comments. `native/FocusGuard.swift` isolates
`_SLPSSetFrontProcessWithOptions` with `GetProcessForPID`, the last revert fallback.
Without the virtual display classes `enable` fails with `agent_desk_unavailable`;
nothing else depends on them.

## Verification

Run under the shared suite lock, one display cycle per run:

```sh
bun run build
lockf -t 5400 -k ~/Library/Caches/macos-computer-use/e2e-suite.lock bun e2e/agent-desk.ts
lockf -t 5400 -k ~/Library/Caches/macos-computer-use/e2e-suite.lock bun e2e/agent-desk.ts crash
```

The self-activation step steals the user's focus by design, so it runs only with
`MACOS_COMPUTER_USE_E2E_FOREGROUND=1` and is recorded as skipped otherwise. Fixtures launch
in the background (`open -g -n`, or `macos_start_app` without activation), and the
suite fails if the frontmost app differs before and after it.

Failure modes of the E2E's own cases (written before they were implemented):

- **Pointer probe.** The fixture's warp is ignored or lands outside the desk: read the point
  back and record the step as blocked, not as a product result. The event can lag by one
  sweep (150 ms): wait up to 3 s. The pointer must go back to its baseline point, read back;
  otherwise the step fails. The existing "hardware pointer unchanged" check runs first.
- **Self-activation report.** The guard delivers `target_self_activated` in the session's
  next result, which is usually the agent's own click: collect that result as well as
  `status`. The Rust event names the target `targetPid` and the restored app `previousPid`.
- **Crash.** After the kill, the old session must answer `engine_transport_failed` and
  must not reach a new worker by itself (a silent migration fails). A new session must
  report a new pid. Its `lastRecovery` must show the window restored and the journal file
  must be gone; a missing record fails, even if macOS put the window back by itself.
- **Ownership refusal.** If `enable` is refused as owned by another engine, record the
  pids and commands holding `owner.lock` with the refusal.

The E2E launches the signed build from the stable `stageTestWorker` path (one Screen
Recording approval), on an isolated worker socket, with two fixture apps built from
`e2e/AgentDeskFixture.swift`. The fixture binary also provides read-only probes:
`CGGetOnlineDisplayList`, the full `CGWindowList`, the hardware pointer and the
frontmost app, plus PNG colour statistics. It writes
`artifacts/agent-desk-<timestamp>/result.json` (crash mode:
`artifacts/agent-desk-crash-<timestamp>/`) and the captured desk window image.

## Rust state on the macOS 27 VM (November 2026)

The Rust engine reports `focusGuard`, `virtualDisplaysOnline`, `journalPath`, `destroyed`,
`placement.contact`, `display.inScreenList`, `window_guarded` and `pointer_on_agent_desk`, and
`start_app` with `onAgentDesk` no longer fails with `action_busy`. W2 sessions
`2026-11-08T00-07-37-150Z` and `2026-11-08T04-59-02-142Z` ran a desk user before `agent-desk` and
`marks` after the desk suites:

- An idle engine no longer holds the desk lock (item 24a), so a worker left running by an
  earlier suite no longer refuses `enable`.
- The focus guard reverts and reports self-activation; the report arrives in the session's next
  result, usually the agent's own click (`targetPid`, `previousPid`, `restored`).
- After the worker is killed, its session answers `engine_transport_failed`; a new session
  starts a new worker, which restores the window from the journal and records it.
- A just-shown window is read again before a move is refused (item 12a); the escape guard
  and an Electron window moved right after `ready` both work.
- Still open: "no user window (layer 0) moved over the full cycle". The attach check passes, but
  Reminders' window alternates between y 263 and 171 on each detach, and in PR #4's run
  Calculator and TextEdit moved on the first attach. `enable` reports no user display moved or
  mode changed, and the desk sends nothing to non-target windows. Telling this VM behaviour from a
  product effect needs a run on real hardware, so the check stays strict.

## Verified on this Mac only

macOS 27.0.1 (26A434), Apple M3 Max, built-in Retina display plus one external
1920x1080 display, separate Spaces per display. Everything below macOS 27 is
unverified, as is `hiDPI: true` (never created here).

- The desk comes online in about 0.13 s at (1728, 0), to the right of the main
  display. Requesting the union's bottom-right corner (1852, 1117) is snapped to
  (1728, 1117): corner-only contact with the main display, so no edge is shared.
  ScreenCaptureKit lists the display; NSScreen lists it at scale 1.
- No layer-0 window and no user display moved on attach, during the run or after
  removal. A third-party overlay (DockDoor, layer 25) repositions itself on every
  display change and returned to its place after removal; the E2E reports it as a
  warning, not a pass.
- A moved window reports `NSWindow.occlusionState` visible on the desk. A
  ScreenCaptureKit window capture of it is 480x352 px with 90% of pixels the
  fixture's fill colour.
- A window the app opened later on the main display reached the desk within about
  30 ms (upper bound, sampled every 50 ms) through the AX window-created observer.
  It returned to the frame AppKit first gave it on release.
- Each regular app also owns per-display 30-point-high layer-0 windows that are not AX
  windows; they are never moved.
- macOS ignored `NSApp.activate(ignoringOtherApps:)` from the background fixture.
  LaunchServices activation (`openApplication` with `activates`) succeeded. The
  guard restored the user's app with the public activation call after about 64 ms in
  front, restored its key window, and reported `target_self_activated`. The AX and
  SkyLight fallbacks were not needed in that run. That revert logic now lives in the
  focus guard; its foreground step has not been re-run since the move.
- Launch with `onAgentDesk` kept the user's app in front, and the hardware pointer
  did not move.
