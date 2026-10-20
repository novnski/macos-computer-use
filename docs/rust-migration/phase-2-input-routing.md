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

## Foreground pointer failure contract (written before RM-041B implementation)

1. Merely requesting foreground delivery must not move the pointer or activate the target until
   operator state, the foreground policy, target identity/window, event construction and
   observation consumption all succeed. Default `never` leaves the observation reusable.
2. The real cursor position is captured before target activation. Cursor ownership is created only
   after the app lease starts, so unwind order is always held button-up, cursor restore, then prior
   app/key-window/Space restore.
3. Foreground input uses the session event tap and the real cursor; PID/SkyLight route overrides are
   invalid with `foreground: "lease"`. Background behavior and route provenance remain unchanged.
4. A cursor warp or reassociation failure after movement owns an uncertain outcome and still tries
   to restore the captured point. The result never claims restore from a requested coordinate; it
   compares a fresh system cursor read within a one-point tolerance.
5. Click holds and pointer-move dwell periods retain the same 10 ms cancellation, deadline,
   operator, policy, front-process, intervention and target-liveness checkpoints as key leases.
6. Cancellation, Pause/Stop, policy changes, user input, target exit, transport loss and graceful
   host shutdown cannot leave a button held, cursor displaced, target frontmost or the wrong user
   key window/Space active. Every post-dispatch failure is non-replayable and consumes authority.
7. A dedicated two-window user stand-in stays on its secondary full-screen window. The pointer
   target starts on another Space; normal and abnormal cases must restore that exact user window
   and the exact pre-action cursor, not merely any app window or a nearby foreground process.

## Foreground pointer lease checkpoint

- `mcu_rust_click` and `mcu_rust_move` now accept only explicit `foreground: "lease"` for session
  pointer delivery. Any PID/SkyLight override with foreground is invalid before policy/authority;
  the background routes and provenance from RM-041A are unchanged. Default `never` refuses before
  activation or observation consumption, and the same observation succeeds after the app changes
  policy to `always`;
- foreground preparation validates the exact AX element/window and all-Space CG window while still
  backgrounded. Inside the authorized lease it activates all target windows, marks/raises the
  retained AX window, optionally refreshes its on-screen CG mapping, then finalizes session events.
  The real cursor is captured before activation and warped only after authority consumption;
- cursor ownership is nested inside the app/window lease. Button-up runs first, a checked 150 ms
  post-input dwell lets apps that read `NSEvent.mouseLocation` handle release at the target point,
  then cursor RAII restores and verifies the prior point within one screen point before the foreground
  lease restores the previous process, exact key window and full-screen Space;
- controlled cursor warps can surface as WindowServer mouse-moves with source PID zero. The
  intervention monitor keeps a four-entry, one-second list of exact expected coordinates and
  ignores only mouse-moves within one screen point of those points; any other user movement still changes
  generation and interrupts. Move/click holds retain 10 ms cancellation, operator, policy,
  foreground, intervention and liveness checkpoints;
- `rust-pointer-foreground`: PASS in the final three-suite pointer gate. Policy refusal and invalid
  route sent nothing; normal click/move reached the active target with the real cursor and restored
  it; cancellation, Pause, external-process input and target exit released held input and restored
  cursor plus the user's secondary full-screen window. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T03-05-05-845Z/summary.json`;
- the red artifact predated the schema/runtime and failed before policy with the target off-Space:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T01-37-56-839Z/summary.json`;
- the exact final binary and stabilized fixtures passed all 26 Rust VM suites from a cold guest.
  Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T03-23-06-595Z/summary.json`.

`RM-041B` and parent `RM-041` are complete. Scroll/wheel and drag-path routing proceed under
`RM-042`.

## Wheel-transport failure contract (written before RM-042A1 implementation)

1. A wheel needs one fresh observation and one observed element with a finite frame in a current
   app window. Raw coordinates, stale element geometry and a center outside the observed window
   refuse before authority is consumed.
2. Direction is a closed `up|down|left|right` enum and amount is 1–3,000 pixels. Invalid direction,
   amount, delivery or route sends no probe or target event and leaves authority reusable.
3. A fixed sign is unsafe: physical sessions may invert and smooth posted wheels while lab VMs do
   not. The engine measures the sign delivered to its own PID through a listen-only event tap,
   caches it per fresh natural-scroll preference, reports `measured|preference|override`, and drains
   a possible smoothed tail before dispatching the target event.
4. Background delivery uses the observed center, exact CoreGraphics window-local envelope and
   existing PID/SkyLight selection without activating the app or moving the real cursor. AppKit may
   clear the two window-under-pointer fields before readback; receipt by the retained target view,
   source/target PID, center point and engine-selected window form the durable route proof.
5. Foreground delivery accepts only `foreground: "lease"` plus `pointer_route: auto`, uses the
   session event with the real cursor, and reuses the nested cursor/app/key-window/Space cleanup.
   Policy refusal occurs before observation consumption or input.
6. After the target wheel is posted, every 10 ms checkpoint covers cancellation, deadline,
   Pause/Stop, policy/front-process changes, intervention and target liveness. Abnormal exit restores
   cursor/app state and never replays the already-posted wheel; its observation stays consumed.
7. Direction/effect settlement and the AX-scrollbar repair for ignored or opposite wheel delivery
   remain RM-042A2. RM-042A1 reports the calibrated event sent, not unobserved content movement.

## Wheel transport and calibration checkpoint

- Feature contract: [Rust wheel input](../features/rust-wheel-input.md).
- `mcu_rust_scroll` takes a one-use observation, observed element, four-way direction and optional
  1–3,000 pixel amount. It revalidates the retained element/window and uses the completed pointer
  plan, window-local routing envelope, synthetic background focus, operator/intervention guards and
  successor observation contract. Result metadata includes requested direction/amount, actual X/Y
  delta, calibration source and complete pointer-route provenance;
- calibration posts a −40 px HID wheel to the engine host's own PID and reads the delivered point
  delta from a PID-local listen-only CoreGraphics tap. The VM proves the important mismatch case:
  the global natural-scroll preference reads on but the delivered sign is not inverted. A 750 ms
  drain protects a physical session's smoothed tail, an unavailable probe reports and caches the
  preference fallback, and `MACOS_COMPUTER_USE_WHEEL_INVERTED=0|1` remains an explicit diagnostic
  override;
- background wheels leave the target inactive and hardware cursor/user foreground unchanged.
  Foreground wheels use the existing app/cursor lease, checked 150 ms post-dispatch dwell and exact
  restoration. Cancellation after the native fixture receives its one wheel restores asynchronously,
  emits no second wheel and returns no false success;
- the pre-implementation artifact failed specifically with `tool not found`:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T03-38-19-932Z/summary.json`;
- `rust-scroll-routing`: PASS in 19 s with no calibration override. It proved one exact AppKit event
  for up/down/left/right, `source: measured`, invalid amounts without authority consumption,
  foreground-policy refusal, normal foreground restoration and post-dispatch cancellation without
  replay. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T03-56-10-434Z/summary.json`.
- enabling the `core-graphics` crate's broad `highsierra` feature only to expose its scroll
  constructor suppressed pre-existing PID mouse delivery in the VM: the initial 27-suite matrix
  failed all three pointer suites while wheel delivery still passed. A clean guest and restored
  pointer fixture reproduced it. RM-042A1 therefore retains the existing `elcapitan` feature set
  and isolates the public `CGEventCreateScrollWheelEvent2` Create-Rule ABI in the scroll module;
  both focused pointer and wheel suites then passed. Failed evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T04-08-10-825Z/summary.json`; focused corrected
  pointer:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T04-27-29-787Z/summary.json`; focused corrected
  wheel:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T04-28-55-155Z/summary.json`;
- the final size-safe composed router passed catalog plus wheel in one focused run:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T04-46-25-235Z/summary.json`. The exact
  corrected binary then passed all 27 Rust VM suites from a clean guest boot. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T05-03-46-176Z/summary.json`.

`RM-042A1` completed calibrated transport; the following checkpoint adds effect verification and
repair before multi-point drag under `RM-042B`.

## Wheel effect and repair checkpoint

- the dedicated native fixture is now a real two-axis `NSScrollView` starting mid-range. Its AX
  scrollbar proxies expose deterministic normal, ignored, opposite, missing, unsettable and delayed
  modes without changing system settings;
- the engine retains the enclosing scroll area and requested-axis scrollbar before authority is
  consumed. Post-wheel readback checks control state every 30 ms, waits 90 ms of quiet after movement
  or 300 ms for confirmed no movement, and reports `requested|opposite|none|unverified` plus normalized
  before/after values and content range;
- ignored/opposite delivery may perform one AXValue set only after revalidating the same area and bar.
  It computes from the original position, not the wrong-way intermediate point; missing/unsettable or
  changed bars perform no fallback. Every settle and the set boundary are cancellation/intervention/
  liveness checkpoints, and no wheel is replayed;
- the red suite reached the native view then failed on absent effect metadata:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T05-15-59-388Z/summary.json`;
- focused A2 passed all normal/repair/refusal/cancellation rows in 20 s:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T05-25-12-598Z/summary.json`;
- the final exact focused A2 suite passed after the AX-set error contract was tightened:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T05-42-32-419Z/summary.json`. In the exact
  clean-boot matrix, A2 and 25 other suites passed; `rust-pointer-foreground` alone hit its known
  fixture-clear race when cleanup `left_up` arrived after `clearGeneration`:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T05-44-54-757Z/summary.json`. Its exact isolated
  retry passed:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T05-51-34-272Z/summary.json`. The preceding A2
  binary also recorded a single 27/27 matrix before the error-only tightening:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T05-31-34-835Z/summary.json`. After the staged
  size gate split public scroll schemas into their own include, the exact rebuilt catalog+A2 focused
  gate also passed:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T05-58-47-773Z/summary.json`.

`RM-042A2` and parent `RM-042A` are complete. Multi-point drag proceeds under `RM-042B`; its
background contract and evidence live in [Rust drag input](../features/rust-drag-input.md).
