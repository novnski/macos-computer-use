# Rust desktop surfaces

The native owner serializes virtual display lifetime, retained AX windows and status-item
authority. All coordinates are global CoreGraphics points, including negative origins.
The existing Agent Desk, system UI and topology failure inventories remain the contract.

## Failure inventory before implementation

1. Missing private display classes/selectors: capability read is passive; enable fails.
2. Attach refused, offline, mirrored or user geometry changed: release partial ownership,
   report the actual state, restore saved public display modes where available.
3. AX absent, ambiguous window, fullscreen/minimized, PID reused or process identity changed:
   refuse the move; no app activation or ordinary-window display substitute.
4. Journal lock held, symlink, invalid ownership, failed durable write: refuse adoption
   before any AX write. Recovery checks process launch identity and exact CG window ID.
5. User input or Pause/Stop: stop automatic adoption; restore managed windows. A window
   deliberately moved off the desk after the settling grace is relinquished.
6. Session release: release only its ownership. Last session, stop, disconnect and owner
   shutdown restore windows before dropping the actual virtual display object.
7. Window restoration fails: retain journal evidence for next recovery and report failure.
8. Status-item list is stale, belongs to another session, truncated, or process/item changed:
   refuse. Consume fresh authority once before dispatch, including uncertain outcomes.
9. External input/foreground change while a menu is open: cancel the menu using AXCancel;
   close on every exit and report an unconfirmed closure. Never replay AXPress.
10. Notification/Dock reads: bounded AX traversal, no button presses, mark incomplete reads.
11. Space SPI absent: report unavailable, preserve ordinary public topology information.
12. Display rotation: report CGDisplayRotation readback; portrait geometry in a VM is not
    evidence of hardware rotation. Multi-monitor and rotation acceptance require hardware.

## Required verification

Run Rust desktop E2Es only in the existing macOS VM workflow, recording JSON and PNGs.
The suites must compare frontmost PID, pointer, non-target windows and physical display
geometry through a complete enable/adopt/release cycle. Exercise new-window guarding,
per-session release, one-shot menu selection, denied authority and SIGKILL recovery.
Hardware-only acceptance remains explicit until a real multi-display/rotation run exists.

## Private API provenance

The virtual display bridge resolves the same CGVirtualDisplay classes and selectors used
by `native/AgentDesk.swift`; provenance is Chromium
`ui/display/mac/test/virtual_display_mac_util.mm`, DeskPad and BetterDisplay. These APIs
are undocumented and checked at runtime. Display placement and mode restoration use
public CoreGraphics with app-only configuration. Space membership reads resolve the
existing SkyLight SLS/CGS read-only symbols used in `native/TopologyPrivate.swift`.

Run `bun run vm run 27 rust-desktop-surfaces` after the centralized Rust build/check.
The suite leaves `artifacts/rust-desktop-surfaces-*/summary.json`, private engine
receipts/trace, and `desk-window.png` with independently measured colour statistics.
Static checks do not establish native acceptance.

`LocalEngine::desktop_has_active_ownership()` participates in owner liveness;
`cleanup_desktop_for_shutdown()` synchronously acknowledges restoration and keeps
failed entries in the journal. Session end/disconnect waits for its cleanup result.

The explicit `rust-desktop-space-guard` VM suite enables the foreground gate. It
creates a real fullscreen escape window on a user display, captures an exact companion
window before/after, and requires a confirmed `space_switch_reverted` event plus equal
physical-display Space IDs. It is excluded from the ordinary suite matrix. A private
Agent Desk Space is excluded from user-Space baseline checks.

## Frontmost app in a headless engine host

NSWorkspace's frontmost application, running list and notifications change only while the main
run loop runs in a common mode. The VM-only `--engine-host` sleeps its main thread, so they froze
at first use: placement reported Terminal while a companion the test had activated was in front,
and the Space guard captured no focus baseline (its frontmost app disagreed with the window
server), so it never reverted a background app's Space escape.

Running the main run loop in the engine host fixed both, but every foreground lease then failed
`pointer_warp_failed` (session `2026-11-08T09-27-17-006Z`), so it was not kept. Instead,
`native::applications()` takes the frontmost app from the window server's front process (the app
receiving key events, which leases already trust), resolved by direct PID lookup with the same
protected/worker filters, and adds it to the running list when Workspace's list lags. Placement,
the Space guard baseline and system reads share it; the Space guard's restoration remains a real
AX raise with a real read-back. Workspace notifications (wait conditions on app launch and
termination) still do not arrive in the headless host.
