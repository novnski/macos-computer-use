# Phase 2 app-owned operator state evidence (2026-10-20)

This continues the [Rust migration contract](../RUST-MIGRATION.md), the
[foundation/transport evidence](phase-1-foundation.md), and the
[mutation/policy evidence](phase-1-mutations.md). Task status and dependencies remain canonical in
the [migration tracker](../RUST-MIGRATION-TASKS.md).

## Shared state checkpoint

- the app-owned `LocalEngine` now contains one bounded operator state shared by every connected
  server. It tracks global Pause versus Stop All, active session ids, and per-target stopped-session
  membership. Status output is sorted and bounded; target keys and display names are capped;
- every server has a validated id from `MACOS_COMPUTER_USE_ENGINE_SESSION_ID` or a random UUID. MCP
  can only read status for its own id and call `turn_ended` for that id. There is no MCP mutation for
  Pause, Resume, Stop All or per-target Stop;
- migration-host mode accepts app-side commands through an isolated file to stand in for future
  GPUI buttons. The app parses a complete JSON command, removes the file, then applies it, so a crash
  may lose a command but can never replay it;
- per-target Stop snapshots the sessions active at that moment. A later session is not
  retroactively stopped. `turn_ended` removes only that session from active and stopped memberships
  and deletes empty target rows;
- SSD VM `rust-operator-state`: PASS in 6 s. Three connected MCP servers observed shared
  Pause/Resume, two current sessions were stopped for one target, a later third session remained
  allowed, ending A preserved only B's stopped membership, ending B removed the target, Stop All and
  Resume were shared, and ending C left zero sessions. No app took focus and app shutdown removed the
  socket. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T21-22-07-201Z/summary.json`;
- the exact binary passed all 18 Rust VM suites. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T21-23-23-812Z/summary.json`.

This checkpoint proves ownership and lifecycle only. Applying Pause/Stop decisions before native
read, capture and mutation dispatch remains `RM-037B`; GPUI controls remain `RM-060`.

## Enforcement checkpoint

- every server session id now travels in `RequestControl`, locally and across the engine socket.
  Observe and capture check global Pause before resolving a target, then per-target stopped
  membership before AX or pixel work. Mutations check membership before revalidation and again in
  the atomic consume closure, so a Stop arriving during validation still prevents dispatch;
- worker-self, protected-system and explicit/category user blocks remain in the same pre-native
  target resolver. Operator refusals use stable `operator_paused` or `app_stopped_by_user`, return
  outcome `refused`, do not consume observations, and emit no element, pixel, PNG-byte or successor
  counts;
- operator status and `turn_ended` bypass Pause/Stop so users and lifecycle cleanup cannot lock
  themselves out. App-owned state still has no MCP mutation surface;
- SSD VM `rust-operator-state`: PASS in 9 s against the Batch Fixture. A pre-pause observation could
  not observe, capture or press while paused; after Resume the same token dispatched exactly once.
  Per-target Stop then blocked A/B reads and A's successor without consuming it, while later session
  C observed and pressed. Stop All blocked C's successor, Resume reused it successfully, and all
  refusals were metadata-only. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T21-35-15-771Z/summary.json`;
- the exact binary passed all 18 Rust VM suites. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T21-36-32-002Z/summary.json`.

`RM-037` is complete. GPUI controls remain `RM-060`; foreground authorization and activation
rollback now proceed under `RM-038`.

## Background focus-guard checkpoint

- the app-owned engine now tracks sessions and targets around every Rust mutation. A mutation opens
  a three-second causal window; reads/captures do not. `turn_ended` removes only that session and
  deletes targets without owners;
- a dedicated bounded poller reads the actual window-server front process through
  `_SLPSGetFrontProcess`/`GetProcessPID` (with `NSWorkspace` fallback). `NSWorkspace` alone did not
  update reliably on the background guard thread in the first VM run;
- when a target becomes frontmost inside agent causality without recent HID mouse/modifier/scroll or
  gesture input, the guard restores the previous app through public activation, then AX frontmost
  fallback, and records method/restored state. Activation after the causal window or with recent
  deliberate input is preserved and labeled as user-caused;
- SSD VM `rust-focus-guard`: PASS in 14 s. Pressing the native fixture's `Activate Later` control
  made it take foreground after the Rust action; the guard restored the prior app and emitted
  `target_self_activated`. A later command after 3.4 s stayed frontmost and emitted
  `target_activated_by_user` with `no_agent_action_in_window`. The test restored its original app,
  turn end removed the target, and app shutdown removed the socket. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T21-56-26-964Z/summary.json`;
- the exact binary passed all 19 Rust VM suites. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T21-57-52-491Z/summary.json`.

Persistent foreground policy/idle authorization and foreground leases remain `RM-038B` and
`RM-038C`.

## Persistent foreground-policy checkpoint

- the app-owned engine now loads and atomically persists `never`, `when_idle` or `always` plus a
  5–3,600 second idle threshold in an owner-only file. App control is the only setter; MCP status and
  authorization are read-only. A crash may leave the previous complete file, never a partial mode;
- status includes mode, threshold, CoreGraphics HID-system idle age, current authorization and
  whether persistence is configured. `never` always fails closed; `when_idle` requires the observed
  idle age to meet the stored threshold; `always` authorizes. Global operator Pause takes precedence;
- authorization returns stable `foreground_blocked_by_policy` without activating or sending input.
  Only safe labels/codes enter telemetry; the caller's operation label is bounded and never logged;
- SSD VM `rust-foreground-policy`: PASS. Default `never` and a deterministic 3,600-second
  `when_idle` policy denied; `always` authorized. The persisted file was mode 0600, the app host
  exited cleanly, and a second app-host process restored `always` from the same file without focus
  change. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T22-10-39-129Z/summary.json`;
- the exact binary passed all 20 Rust VM suites. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T22-11-46-270Z/summary.json`.

Foreground leases, checkpoints and restoration remain `RM-038C`.

## Foreground key-lease checkpoint

- `mcu_rust_press_key` accepts an explicit schema enum `foreground: "lease"`; omission remains the
  established background route. No boolean or implicit activation is accepted;
- before consumption the app rechecks operator state and foreground policy, captures the previous
  front process, temporarily allows the background focus guard, activates/verifies the target, and
  only then posts session-level CGEvents. The successor AX read occurs while the target remains
  leased; normal completion restores the previous app before returning;
- results include target/previous pid, activation method/status and restore method/status. Default
  `never` refusal activates/sends nothing and leaves the observation reusable;
- SSD VM `rust-foreground-lease`: PASS in 12 s. Default policy refused Escape without an event;
  app-owned `always` then reused the same token, delivered exactly one Escape down/up while the
  fixture reported active, and restored the original frontmost app with positive lease evidence.
  Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T22-23-29-738Z/summary.json`;
- the exact binary passed all 21 Rust VM suites. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T22-24-55-877Z/summary.json`. After the
  required key service/tool source split, the final layout re-passed foundation and lease:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T22-33-30-176Z/summary.json`.

Abnormal lease checkpoints and Space/key-window restoration remain `RM-038C2`/`RM-038C3`.

## Foreground lease abnormal-exit checkpoint

- held leases recheck request cancellation/deadline, operator Pause/per-target Stop, foreground
  policy, target foreground, intervention generation and target process liveness every 10 ms;
- policy/operator failures after dispatch are reclassified as `foreground_lease_interrupted` with
  outcome `unknown` and explicit no-replay wording. Cancellation/deadline, intervention,
  foreground change and target exit retain their existing unknown outcomes;
- RAII cleanup order is invariant: release base key/modifiers where the target still exists, revoke
  the focus-guard allowance, restore the previous app, then cross the engine/MCP boundary. Consumed
  authority remains stale on every abnormal path;
- SSD VM `rust-foreground-lease`: PASS in 22 s. Mid-hold Pause, AbortController cancellation,
  OS-delivered external input and target termination all ended five-second foreground holds early
  and restored the prior app. Pause/cancel/intervention delivered Space-up before terminal handling;
  target-exit release was attempted against the dead process. Replays were stale and app spans were
  `unknown`. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T22-41-57-602Z/summary.json`;
- the exact binary passed all 21 Rust VM suites. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T22-43-33-039Z/summary.json`.

Prior key-window/Space restoration and the bounded window-server fallback remain `RM-038C3`.

## Window-server fallback and activation-loop checkpoint

- front-process reads use isolated `_SLPSGetFrontProcess`/`GetProcessPID` functions with
  `NSWorkspace` fallback. Restoration now tries public activation, AX frontmost, then the isolated
  `_SLPSSetFrontProcessWithOptions` route with exact legacy/yabai/AeroSpace provenance;
- the guard keeps per-target restore timestamps. After three restores within ten seconds it stops
  ping-ponging, preserves the target foreground and emits `target_activation_loop` with structured
  reason/restored state. Older timestamps are pruned and targets remain session-owned;
- SSD VM `rust-focus-guard`: PASS in 16 s. In addition to causal/out-of-window behavior, a renewed
  causal window drove repeated native fixture activations: the guard restored the first three, then
  preserved the next and emitted the bounded loop event. The test restored its original app and
  turn end removed guard state. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T22-53-23-859Z/summary.json`;
- the exact binary passed all 21 Rust VM suites. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T22-54-58-861Z/summary.json`.

## Exact key-window and full-screen Space restoration checkpoint

- a foreground lease now retains the previous app's focused AX window before activating the target,
  falling back to its main window only when no focused window is available. Result metadata states
  independently whether a window was captured and whether that exact window was restored;
- cleanup restores the previous front process first, marks the retained window main, raises it,
  reasserts the owning app as frontmost and verifies the focused window by Core Foundation identity.
  The same cleanup runs through RAII on cancellation and the other abnormal exits covered by the
  preceding lease checkpoint;
- SSD VM `rust-key-window-lease`: PASS in 16 s. A dedicated two-window stand-in made its secondary
  window key and full-screen before the target lease. Both a normal Escape lease and a cancelled
  five-second lease returned to the same active secondary full-screen window; the connected app host
  then exited cleanly and removed its socket. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T23-24-30-520Z/summary.json`;
- the exact binary passed all 22 Rust VM suites. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T23-26-03-748Z/summary.json`.

`RM-038` is complete: persistent policy, idle authorization, focus guarding, bounded activation
rollback, foreground leases, abnormal cleanup and prior app/key-window/Space restoration now have
app-owned implementations and native-fixture evidence. Foreground/menu key routing proceeds under
`RM-040C`; pointer routing remains `RM-041`.
