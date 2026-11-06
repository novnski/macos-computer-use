# Retained native AX primitives: failure inventory before implementation

- A secondary action was never observed, disappeared from the target's fresh action
  list, has an invalid name, or targets stale/changed/disabled/secure/protected UI.
  Refuse before consumption. An action timeout consumes authority and is unknown.
- Scroll position is missing, nonfinite or outside 0...1; a page count/direction or
  mode/strategy pairing is invalid. Reject before mutation.
- A target has no enclosing scroll area, geometry, exposed/settable scroll bar,
  content range, readable frame or supported reveal/page action. Report the exact
  missing capability; never substitute a wheel event.
- A requested position is clamped or animated. Bounded readback must report actual
  geometry and tolerance. Two axes validate before the first write; an error after
  either write is unknown and no write is replayed.
- Reveal routes are unavailable, return an error, move in the wrong direction or
  fail to reveal the element. Fall through only after actual readback establishes
  what occurred. An AX timeout ends the operation immediately.
- Paging actions may return attribute-unsupported after scrolling or move a flipped
  view backwards. Inspect the scroll bar and stop after the first opposite page.
- Older AppKit hoists document children and omits content size. Learn geometry only
  from at least two persistent children agreeing on actual movement; otherwise
  report unavailable geometry.
- Overlay and always-visible scroll bars change the visible extent. Read the
  settled public scroller style and include its thickness only for legacy bars.
- A context menu already exists, cannot be opened/discovered, has ambiguous or
  disabled items, or disappears before selection. Do not select an unverified item.
  Bound tree depth, items, reads, popup probes, settling and cleanup.
- A menu appears only after an opener's AX timeout, or after AXShowMenu returned
  -25205, which AppKit also returns after running other handlers. This is an uncertain
  opener; discover its actual menu before deciding, never replay the opener. The
  report carries the AX code as `openerAxError`.
- `menuMethod: "show_menu"` targets a row whose role observations do not read actions
  for, such as an AXGroup view with a menu: its empty list proves nothing, so the
  explicit request rests on the target's fresh action list, checked after identity and
  before consumption, and refuses `unsupported_action` with nothing sent if it is
  absent. A row whose list was read must still list AXShowMenu. `auto` chooses
  AXShowMenu only from a listed row, and an explicit `show_menu` never takes a pointer
  lease. macOS 27.2: an accessibility-element NSView lists AXShowMenu only when it has
  a menu.
- Cancellation, disconnect, Stop, policy changes, intervention or app death occurs
  during any read/write/selection. Stop further action, clean up only the menu this
  call opened, report whether an item was chosen and whether the menu closed.
- Coordinate menu opening uses the existing private coordinate authority and right
  click route; it does not forge an AX element or claim menu success after a click.

VM E2Es use the existing AXActions and NativeActions fixtures, retain complete JSON
receipts and fixture state, verify no foreground/pointer disturbance, and prove
fresh-observation/one-use authority plus menu cleanup. No isolated unit tests.
