# Rust wheel input

Status: RM-042A1 complete on 2026-10-20; effect settlement and scrollbar repair remain RM-042A2.
The canonical task order is in [the Rust migration tracker](../RUST-MIGRATION-TASKS.md), and the
legacy behavior/research baseline remains in [Chromium input](chromium-input.md#scroll-direction-under-natural-scrolling-hotfix-after-4acd59c).

## MCP and authority contract

`mcu_rust_scroll` requires a one-use Rust observation, an element from that observation, one of
`up|down|left|right`, and an optional pixel magnitude from 1 through 3,000 (default 300). The engine
revalidates the exact element identity/frame and current window, then routes through the finite
element center. Raw coordinates are not accepted in this checkpoint.

Background is the default. It uses the completed pointer plan, target/window CoreGraphics fields,
top-left window-local location and PID/SkyLight posting without activating the target or moving the
hardware cursor. `foreground: "lease"` requires `pointer_route: auto`, activates the observed target
under the app-owned foreground policy, moves the real cursor, posts at the session tap, then restores
the exact cursor, previous app, key window and full-screen Space.

The result adds:

```json
{
  "action": "CGEventScroll",
  "scroll": {
    "direction": "down",
    "amount": 300,
    "deltaX": 0,
    "deltaY": -300,
    "wheelInversion": {
      "inverted": false,
      "source": "measured",
      "naturalScrolling": true
    }
  },
  "pointerRoute": { "route": "pid", "windowId": 123 }
}
```

This reports the calibrated event sent. It does not yet claim that target content moved in the
requested direction; RM-042A2 owns settled effect readback and the Accessibility scrollbar repair.

## Session direction calibration

A fixed sign is incorrect across macOS sessions. Physical sessions can invert and smooth a posted
wheel while the lab VM delivers it once, unchanged, even though both read natural scrolling as on.
Before the first target wheel, the app-hosted engine:

1. reads `com.apple.swipescrolldirection` fresh from the global preference domain (missing means on);
2. installs a PID-local, listen-only CoreGraphics scroll tap;
3. posts one −40 px HID wheel to its own PID;
4. reads delivered point-delta field 96, falling back to integral field 11;
5. drains 750 ms so a physical session's smoothed tail cannot contaminate the target event; and
6. caches `{natural, inverted, source}` until the preference value changes.

If no tap can be installed or no nonzero event arrives, the result uses `source: preference`;
`MACOS_COMPUTER_USE_WHEEL_INVERTED=0|1` is an explicit diagnostic override. The VM E2E intentionally
omits that override and proves the important case `naturalScrolling: true`, `inverted: false`,
`source: measured`.

The scroll constructor is an isolated Create-Rule wrapper around the public
`CGEventCreateScrollWheelEvent2` ABI. Enabling the `core-graphics` crate's broad `highsierra` feature
suppressed the already-proven PID mouse route in the macOS 27 VM, even before any wheel request. The
local wrapper leaves the existing `elcapitan` feature set and pointer behavior intact.

## Cancellation and failure behavior

- invalid amount/direction/route refuses before calibration, observation consumption or target input;
- foreground-policy refusal activates nothing and keeps the observation reusable;
- target dispatch is preceded by final operator, intervention and observation checks;
- after dispatch, a checked 150 ms foreground dwell covers cancellation, deadline, Pause/Stop,
  target exit, policy/front-process change and external input;
- cleanup restores cursor/app state asynchronously even when the MCP client aborts immediately;
- a post-dispatch failure consumes authority, never replays the wheel and requires a fresh observe.

## Native-fixture evidence

The dedicated `RustScrollFixture.swift` keeps wheel responder behavior isolated from the mouse-event
regression fixture. `rust-scroll-routing` proves exactly one routed AppKit event for every direction,
measured sign metadata, target/source PID and element center, inactive background/cursor preservation,
invalid amount refusal, foreground-policy refusal, normal foreground restoration, and cancellation
after receipt with no second event.

- pre-implementation `tool not found`:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T03-38-19-932Z/summary.json`;
- corrected focused pointer compatibility:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T04-27-29-787Z/summary.json`;
- corrected focused wheel transport:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T04-28-55-155Z/summary.json`;
- final composed-router focused gate:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T04-46-25-235Z/summary.json`;
- exact corrected 27-suite Rust matrix from a clean VM boot:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T05-03-46-176Z/summary.json`.

## Pending RM-042A2 behavior

The next checkpoint adds a two-axis mid-range scroll area plus deterministic ignored/opposite modes,
reads requested-axis movement after settlement, and repairs ignored or opposite delivery through a
revalidated settable AX scrollbar computed from the original position. It must not send a second
wheel after an uncertain first dispatch.
