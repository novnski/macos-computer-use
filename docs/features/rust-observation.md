# Rust observation parity

Status: RM-024A identity/graph/settable checkpoint complete on 2026-10-20. Adaptive AX read budgets
and renderer accessibility are RM-024B; blocker and compact production formatting are RM-024C.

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
