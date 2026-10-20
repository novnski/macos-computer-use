# Phase 2 Rust input-routing evidence (2026-10-20)

This continues the [first mutation evidence](phase-1-mutations.md), the
[operator/foreground evidence](phase-2-operator-state.md), and the
[Rust migration contract](../RUST-MIGRATION.md). Task status and dependencies remain canonical in
the [migration tracker](../RUST-MIGRATION-TASKS.md).

## Foreground-session and menu-shortcut routing checkpoint

- `mcu_rust_press_key` now requires exactly one authority route. `observation_id` retains the
  revalidated physical-event path; `app` permits only a matching app-menu shortcut through AXPress.
  Holds and `foreground: "lease"` remain invalid on the app route, and invalid mixed/missing
  authority refuses before resolving or activating a target;
- app-menu lookup is bounded to two seconds, 3,000 items and six levels, skips the Apple menu and
  Services, matches native single-stroke key equivalents or Electron-style title chords such as
  `[⌘K ⌘T]`, refuses unknown/disabled/incomplete reads, and revalidates the retained item and
  shortcut immediately before dispatch. Operator state, protected/app blocks, cancellation,
  intervention and focus-guard rollback apply around the same route; no synthetic key event is sent;
- the physical parser now covers the production US key map for letters, digits and punctuation in
  addition to navigation keys. Results name `background_event`, `foreground_session` or `menu`;
  foreground events continue through the app-owned policy/lease and exact prior-window restore;
- SSD VM `rust-key-routing`: PASS in 12 s. It proved missing/mixed authority and app-only hold/lease
  refusals, unknown and disabled menu commands, native and title-encoded menu matches, Pause before
  dispatch, rollback after a menu command deliberately activated its app, background
  Command+Shift+B with no menu dispatch, `never` refusal without consuming the observation, and the
  reused observation's foreground session chord while active followed by exact user-focus restore.
  Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T23-58-44-912Z/summary.json`;
- the exact binary and final E2E passed all 23 Rust VM suites from a cold guest. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T00-09-57-114Z/summary.json`.

`RM-040C` is complete. Pointer routing proceeds under `RM-041`; settled reads and typed text remain
`RM-039`/`RM-040D`.

## Pointer-route failure contract (written before RM-041 implementation)

1. A click or move without one fresh observation and one observed element could target state the
   caller never saw. Raw screen coordinates remain out of this checkpoint; the exact element is
   revalidated and its finite centre must still lie in its current app window.
2. Invalid button, count, duration, route or modifier input must fail before authority is consumed.
   An unavailable explicit SkyLight route never falls back; only `auto` may choose the public PID
   route and report why.
3. Every event names the target PID and window in its CoreGraphics fields and receives the
   top-left window-local location through the isolated `CGEventSetWindowLocation` symbol. Missing
   window identity or routing support refuses before dispatch.
4. Background PID/SkyLight events never post to the session/HID tap, activate/raise the target,
   or move the hardware pointer. The result reports requested/selected route, app-kind decision,
   SkyLight symbol/alias provenance, window id, point and whether a primer was sent.
5. The optional SkyLight primer is a complete off-screen down/up pair before the real press. All
   primer and action events are constructed before the observation is atomically consumed.
6. Once a real button-down is posted, an RAII owner holds its matching button-up. Success,
   cancellation, deadline, Pause/Stop, external input, target exit, transport loss and host
   shutdown all release exactly once where possible before an error crosses the engine boundary.
7. Any failure after the first dispatched event is outcome `unknown`, retires the observation and
   says to observe before deciding what happened; the server never replays it.
8. External events from another process invalidate or interrupt the action, while the engine's
   own pointer events are ignored by the intervention monitor through their real source PID.
9. A target that exits mid-hold returns promptly; release is still attempted to the original PID,
   and a restarted process cannot inherit the consumed authority.
10. Foreground/session posting, hardware-cursor movement and exact cursor/app/window restoration
    are excluded from RM-041A and remain the separately gated RM-041B checkpoint.

## Background pointer transport checkpoint

- the Rust migration catalog now exposes `mcu_rust_click` and `mcu_rust_move`. Both require a
  single-use observation plus an element id, revalidate exact element identity/frame, derive its
  finite center and AX window, map that window to a current layer-zero CoreGraphics window, and
  refuse before consumption when any part of that proof is unavailable. Raw coordinates remain
  outside this checkpoint;
- background events use AppKit's exact mouse-event envelope plus the reference PID-local key-focus
  event, `CGEventSetWindowLocation`, target/window fields and a private-source PID. `auto` selects
  public PID delivery for AppKit and SkyLight for detected Chromium bundles; explicit PID,
  `SLEventPostToPid` and off-screen SkyLight-primer routes report symbol availability and whether
  SkyLight aliases the public function on this OS. None posts to a session/HID tap or moves the
  hardware pointer;
- click down/up pairs and optional primer pairs are fully constructed before atomic observation
  consumption. A nested RAII owner releases the button before the synthetic key-focus envelope on
  success or any error. Every 10 ms of a hold checks cancellation/deadline, operator state,
  intervention generation and target liveness; post-dispatch failures are non-replayable and
  telemetry outcome `unknown`;
- `rust-pointer-routing`: PASS in 9 s. It proved invalid count/duration left authority reusable,
  background move and PID/SkyLight/primer clicks reached the exact window/element center with the
  engine-host source PID, target/window routing fields and button-up, while the target stayed
  inactive and both the hardware pointer and user's foreground remained unchanged;
- `rust-pointer-cleanup`: PASS in 10 s. Cancellation, Pause and external-process mouse input each
  returned promptly after one engine down/up pair; target exit after a unique right-button down
  returned `app_terminated`, attempted cleanup and left the observation stale. Evidence for both:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T01-24-11-018Z/summary.json`;
- the original red artifact failed with `tool not found`, before runtime implementation:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T00-23-57-426Z/summary.json`;
- the exact final binary and stabilized fixtures passed all 25 Rust VM suites from a cold guest.
  Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T01-26-35-168Z/summary.json`.

`RM-041A` is complete. Foreground session delivery and exact cursor/app/window/Space restoration
remain `RM-041B`.
