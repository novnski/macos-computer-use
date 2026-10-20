# Rust drag input

Status: RM-042B complete on 2026-10-20: background transport, foreground ownership and ignored-slider
effect repair. Canonical ordering lives in the
[Rust migration tracker](../RUST-MIGRATION-TASKS.md).

## Authority and schema

`mcu_rust_drag` accepts one fresh Rust observation, 2–20 finite global screen points, and an optional
diagnostic background pointer route. Every point must fit one `AXWindow` that was present in that
observation. The engine revalidates that exact window identity/frame, maps it to the current
CoreGraphics window, and checks every point against both observed and current bounds before consuming
authority. Invalid length, non-finite data, mixed-window/outside points, stale state or unavailable
window routing sends no event and leaves the observation reusable.

Raw points therefore do not grant arbitrary desktop authority: they are bounded by a window the
caller just observed and the engine just revalidated.

## Path transport and cleanup

A two-point path uses 20 evenly spaced drag samples. A path with 3–20 inputs uses 10 samples per
non-zero segment; duplicate consecutive inputs are skipped but remain part of `inputPoints`. All
down, dragged and corresponding up events are fully constructed before atomic observation
consumption.

After left-down, an RAII release owner always holds an up event. Immediately before each dragged
event, it replaces that event with an up at the next point. Consequently cancellation, deadline,
Pause/Stop, external-process intervention, target exit, transport loss or host shutdown releases at
the last delivered point exactly once. Every 10 ms step checks app liveness, control/operator state
and the intervention generation. A post-down failure consumes authority and is never replayable.

Background input reuses PID/SkyLight/primer planning, the exact window-local envelope and synthetic
focus release. The target remains inactive; user foreground and hardware pointer stay unchanged.
The result reports `CGEventPointerDrag`, pointer-route provenance, input/dispatched point counts,
samples per segment and `buttonReleased`.

## Foreground ownership

`foreground: "lease"` requires `pointer_route: auto` and the app-owned foreground policy. The engine
validates the observed/all-Space window while backgrounded, begins the app/key-window lease at atomic
authority consumption, activates/raises that retained window, rechecks every path point against its
current bounds, and rebuilds the session events with the activated window mapping.

The real cursor is captured before activation and owned inside the outer app lease. It moves to the
start before down and to every interpolation point before the corresponding session event. A measured
30 ms foreground sample dwell prevents AppKit from handling an event after the cursor has advanced;
background samples remain 10 ms. The release owner includes its own 50 ms error-path dwell, preserving
unwind order even on cancellation: up is handled at the last point, then cursor restores, then the
previous app/key window/full-screen Space restores. Success retains the existing checked 150 ms final
dwell.

Policy refusal and a foreground PID/SkyLight override send nothing and preserve authority. Normal,
cancellation and Pause cases all restore the user's exact secondary full-screen window and cursor.

## Ignored-slider effect repair

Before consuming authority, the engine hit-tests the start point and climbs at most four AX parents
for a slider. It retains exact identity, frame, value, min/max, orientation and settable state. After
the one drag and matching up, a bounded 30 ms read loop waits 90 ms of quiet after movement or 150 ms
for unchanged value (300 ms maximum).

If mouse events changed the value, `route: "mouse_events"` is verified and no fallback runs. An
unchanged value may use one AX set only when a fresh start-point hit finds the identical slider and it
is still settable. The endpoint fraction uses horizontal x or inverted vertical y, then maps through
the original min/max. A second bounded read must reach that exact target. Unverified AX errors return
an unknown post-dispatch outcome and are never retried; changed/unsettable sliders remain on the mouse
route with zero fallback mutations. Cancellation occurs before effect repair and likewise produces
zero sets.

## Native-fixture evidence

`RustDragFixture.swift` exposes one observed drag pad and records target/source PID, window fields,
screen event points, active state and hardware cursor. `rust-drag-routing` proves:

- 1-point, 21-point and outside-window refusals preserve the same observation for a valid drag;
- a five-input/four-segment path dispatches 40 samples, reaches each corner within one interpolation
  step, and ends with one up at the exact endpoint;
- AppKit may coalesce received dragged events (29 of 40 in the first run), so geometric corner proof,
  engine dispatch count and exact endpoints—not a fragile receipt count—establish fidelity;
- cancellation and Pause during a 190-sample path each produce one up at the last received move,
  with no later events; and
- target exit after down returns `app_terminated`; the release owner still attempts its up to the
  original PID. The same 28-suite matrix retains the external-input proof in
  `rust-pointer-cleanup`, which uses the identical checkpoint and release owner.

Evidence:

- pre-implementation `tool not found`:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T06-05-40-889Z/summary.json`;
- final focused B1 with target exit:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T06-29-17-028Z/summary.json`;
- exact clean-boot 28/28 Rust matrix:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T06-22-25-560Z/summary.json`;
- B2 red (unknown foreground stayed on background route and refused the off-Space path):
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T06-34-42-630Z/summary.json`;
- B2 focused green with per-event cursor equality and exact full-screen restoration:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T06-59-36-233Z/summary.json`;
- exact 29-suite matrix: both drag suites and 25 others passed; `rust-focus-guard` and
  `rust-key-window-lease` hit unrelated cumulative activation/start-state flakes:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T07-02-33-723Z/summary.json`;
- exact isolated retry of those two suites: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T07-09-43-321Z/summary.json`;
- B3 red (normal mouse drag worked; effect metadata absent):
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T07-15-11-225Z/summary.json`;
- B3 focused green: normal, ignored one-set repair, unsettable/replaced zero-set, cancellation zero-set:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T07-21-43-560Z/summary.json`;
- exact 30-suite matrix: all drag/pointer/scroll and 26 other suites passed; the same two cumulative
  focus/key-window fixtures flaked:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T07-24-14-981Z/summary.json`;
- exact isolated retry of those two suites: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T07-31-14-548Z/summary.json`.
