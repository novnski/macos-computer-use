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

## Explicit activation and frontmost reads

`macos_activate_app` sends AppKit's `ActivateAllWindows` option to the retained
running process. The existing confirmation checks the WindowServer front process
and the Accessibility keyboard focus. The topology fixture independently verifies
that both original companion windows are above the competing windows and keep
their IDs and frames. The tool uses one activation request, with no bundle reopen.

The all-window CoreGraphics inventory retains off-Space windows. Topology joins
the ordered on-screen layer-0 list by window ID to compute zIndex. In a headless
engine, Workspace's front app can lag because its main run loop is idle. The
application snapshot resolves the existing WindowServer front PID and includes
that process when Workspace's running list omits it. Protected and worker apps
stay filtered. The WindowServer query and its Workspace fallback are shared
with foreground confirmation. App-launch notifications still depend on Workspace.

## Agent Desk failure evidence

The full VM matrix on `c53a6a70` recorded Reminders window 173 moving 92 points
vertically on normal detach and on SIGKILL detach, with the same dimensions and
unchanged user display geometry. `rust-desktop-surfaces` recorded the same window
movement. A physical comparison is still required to isolate the cause, and the
strict checks remain active.

In the same crash run the target frame already matched the journal before
replacement startup, while the replacement reported no recovery receipt.
The Agent Desk E2E isolates its journal so only the crashing engine and its
replacement can consume it. Recovery resolves the exact journal PID and keeps
the entry if AppKit cannot resolve a kernel-live process. The crash E2E still
requires the exact window's recovery receipt and journal removal.
