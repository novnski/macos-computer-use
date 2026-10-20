# Rust drag input

Status: RM-042B1 background transport complete on 2026-10-20. Foreground ownership is RM-042B2;
ignored-slider effect repair is RM-042B3. Canonical ordering lives in the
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
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T06-22-25-560Z/summary.json`.
