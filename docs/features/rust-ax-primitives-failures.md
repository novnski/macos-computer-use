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

## C4 set-value obligations: failure inventory before implementation (2026-11-08)

Covered by `e2e/rust-ax-primitives-set-value.ts` against `e2e/RustAXValueFixture.swift`. The
fixture counts every Accessibility value setter call that reaches it, so the count is independent
of the engine's own result.

- A Stop applied while set-value is still validating its target is missed, and the value is
  written anyway; or it is caught, but after the AX setter already ran.
- A Stop is honoured, but the reply says `dispatched`, reports an unknown outcome, or spends the
  authority, so the caller cannot tell that nothing was sent.
- A Stop wins for one request, and then a delayed or retried setter call still reaches the app.
- Stop all (Pause) is checked at a different point from per-app Stop, so one of them can lose the
  race while the other wins.
- The final Stop check runs before a read that can block (a WindowServer list, an AX read), so a
  Stop that lands during that read is ignored.
- One set-value sends the AX setter twice (a retry after an AX error or a timeout, or a second
  write for verification), or sends none and still reports `dispatched`.
- A refused set-value (stale, reused or secure target) still calls the setter.
- A setter call arrives late, after the reply, so a count read straight after the reply hides it.
- An observation read or settable query is mistaken for a setter call, which inflates the count.

The fixture pause is deterministic. Armed after an observation, it holds the next value or
settable read of the field, which comes from set-value's pre-dispatch target validation, on the
fixture's main thread until the test has applied Stop and seen its receipt. It gives up after
0.8 s, inside the engine's 1 s read budget, and records who released it, so a timeout is never
mistaken for a Stop. Slider set-value uses stepped dispatch and is not counted here.

Contract. Every action that spends observation authority through `consume_observation` passes one
final gate: Stop, Pause and cancellation are read again in the same step that consumes the
authority, under the observation store lock (the operator lock is a leaf below it). Reads that can
block, such as the WindowServer list for distraction tracking, now happen before that gate. A Stop
applied before the gate always wins: nothing is sent, the reply is `app_stopped_by_user` or
`operator_paused` with outcome `refused`, and the authority stays unspent. Set-value calls the AX
setter straight after the gate with nothing that can block in between, so a Stop applied after it
finds the value already sent. Before 2026-11-08 the WindowServer read sat between the last Stop
check and the setter, so a Stop that landed during it was ignored.
