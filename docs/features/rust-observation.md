# Rust observation parity

Status: RM-024A identity/graph/settable and RM-024B adaptive read-budget/renderer checkpoints complete
on 2026-10-20. Blocker and compact production formatting are RM-024C.

## Stable native identity

Rust element IDs are now assigned by a bounded engine-wide registry keyed by process and exact
native `AXUIElement` identity (`CFEqual`), not traversal position or `CFHash` alone. The registry
retains Core Foundation references behind one serialized mutex and caps itself at 50,000 entries.
The accessibility crate marks its wrapper non-`Send` conservatively; a small documented wrapper owns
the retained immutable reference and is `unsafe Send` because macOS AX references are thread-safe and
all registry access is mutex-serialized.

IDs remain `rN` for compatibility, but the same element keeps its ID when repeated reads reorder
nearby nodes, when an action successor refreshes it, and when another window opens. Each stored
observation also keeps the identity hash internally (never serialized) so action validation still
binds the exact retained native target and compares role/subrole/identifier/title/description,
secure/settable/value/selection/frame state before mutation.

## Parent graph and settable state

Every non-root row includes `parentId`, naming an earlier row exactly one depth above. Secure controls
remain leaves and never trigger AXValue, children, selection or settable reads. For non-secure value
controls only—checkbox, combo box, pop-up, radio, slider, text area and text field—the bounded
traversal reports `settable: true|false` from AXValue settable state. Unrelated roles omit the field,
avoiding one extra AX message per node across large static trees.

## Evidence

- red graph/settable gate (`rust-observe` and `rust-values` failed as intended):
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T08-20-23-304Z/summary.json`;
- red cross-window renumbering gate:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T08-22-38-249Z/summary.json`;
- focused green for graph, repeated-read identity, settable privacy and successor identity:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T08-29-00-554Z/summary.json`;
- exact 31-suite matrix: all three RM-024A suites and 27 others passed; the key-window fixture alone
  missed its initial secondary active window:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T08-31-56-436Z/summary.json`;
- exact isolated key-window retry: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T08-39-26-933Z/summary.json`.

## Adaptive AX read budget

One request-local budget now owns root selection and every traversal message. It sets a per-element
timeout no later than the absolute 15 s observation deadline and restores the default timeout on all
touched elements when the request ends. An instant `kAXErrorCannotComplete` is an absent/temporarily
unavailable read, not a strike. A cannot-complete consuming at least 80% of its allowance is a real
timeout: the first gets one bounded 3 s retry; success raises later per-read allowance. Three real
timeouts stop all further AX IPC.

A partial tree keeps usable rows, marks `truncated`, and adds
`appUnresponsive: {timedOutReads, stopped}`. When root selection/traversal yields no usable row after
timeouts, the call returns typed `app_unresponsive`; screenshots and later fresh observations remain
available. `truncatedByTime` separately distinguishes the absolute deadline from strike exhaustion.

The native fixture measures:

- one 1.25 s slow role read: 1.273 s wall, 11 elements, no unresponsive diagnostic;
- three 4 s hung role reads: 6.048 s wall, 3 usable elements, exactly 3 strikes, stopped/truncated;
- SIGSTOP process: 6.039 s wall, typed `app_unresponsive` after 3 root-read strikes.

Evidence:

- red missing-diagnostics run:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T08-45-07-389Z/summary.json`;
- final focused artifact with scenario measurements:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T09-06-45-626Z/summary.json`;
- exact 31-suite matrix: B1 and 28 other suites passed; focus/key-window cumulative-state fixtures
  flaked:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T08-56-42-621Z/summary.json`;
- exact isolated retries: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T09-04-32-705Z/summary.json`.

## Chromium renderer accessibility

For detected Chromium-family bundles only, the Rust engine requests renderer accessibility once per
process through the same adaptive budget. It tries `AXManualAccessibility=true` first. When rejected,
it requests `AXEnhancedUserInterface=true`; Chrome may report not-implemented even though that request
publishes its `AXWebArea` roughly two seconds later. A process status cache prevents repeated observe
calls from resetting publication and reports `{manualAccessibility, enhancedUserInterface,
requestedOnce}`. Other app families receive neither attribute.

The focused Chrome-for-Testing fixture removed `--force-renderer-accessibility`. Its red run repeatedly
returned only Chrome UI for 15 seconds. With the Rust request, ordinary repeated observations discover
the labeled DOM scroller/drag target, then all trusted native wheel/foreground-drag cases pass. The
status recorded `manualAccessibility: refused`, `enhancedUserInterface: requested`,
`requestedOnce: true`.

Evidence:

- flag-free red:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T09-10-23-077Z/summary.json`;
- final focused renderer plus hardened foreground drag:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T09-32-15-953Z/summary.json`;
- exact 31-suite matrix: renderer and 29 other suites passed; one background-drag geometric receipt
  assertion coalesced a corner under load:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T09-35-29-258Z/summary.json`;
- exact isolated drag retry: pass:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T09-43-31-949Z/summary.json`.
