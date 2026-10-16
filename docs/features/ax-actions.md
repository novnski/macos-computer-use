# Precise AX scrolling and background menu commands

## Failure modes (written before implementation)

### Precise scrolling

1. The element is not a scroll area and has no scroll-area ancestor: refuse with
   `not_scrollable`; do not fall back to approximate wheel input silently.
2. The scroll area has no scroll bar for the requested axis (content fits, custom
   scroller, a web view without AX scroll bars): refuse with `scroll_bar_unavailable`.
3. The scroll bar `AXValue` is not settable: refuse with `scroll_value_not_settable`.
4. A position outside 0...1, a non-finite number, or neither axis: `invalid_scroll_position`.
5. The app clamps, snaps (row-aligned scrolling) or animates the value: read the
   value back until it is stable for a bounded time and report requested versus
   achieved; never claim the requested position without readback.
6. A point offset needs the document and visible sizes; when the frames are not
   exposed, refuse with `scroll_geometry_unavailable` instead of guessing.
7. `AXScrollToVisible` is missing (it is public only from the macOS 26 SDK; older
   AppKit and many custom views do not list it): compute the minimal scroll from
   AX frames and set the scroll-bar value instead, and report which strategy ran.
8. `AXScrollToVisible` returns success and nothing moves: detect it by readback
   after a bounded settle, then use the computed scroll-bar strategy. This is not a
   replay: the first action's outcome was observed as "no change".
9. The reveal target is not inside the chosen scroll area, or its frame is not
   exposed: `not_in_scroll_area` / `element_frame_unavailable`.
10. The target is already visible: no input, report `alreadyVisible`.
11. Page actions (`AXScrollPageDown`, `AXScrollDownByPage`, ...) are not exposed:
    page through the scroll bar value by one visible extent, and report it.
12. Nested scroll areas: reveal scrolls the nearest one; report whether the element
    ends up inside the window's visible frame as well.
13. An AX timeout or error during a set: report `accessibility_error`, consume the
    observation and never retry automatically.
14. Stale/foreign observation, changed element, terminated app, Stop, pause,
    intervention or concurrent action: the existing contract codes apply.
15. Any route must not activate the app or move the hardware pointer.

### Menu listing and invocation

1. The app exposes no `AXMenuBar` (agents, accessory apps): `menu_bar_unavailable`.
2. Huge menus (Window lists, Recent Items, Services, history): bound depth, node
   count and AX time, report truncation. The Apple menu and Services are
   system-owned: never listed and never invoked (`menu_item_protected`).
3. A path segment matches nothing (`menu_item_not_found`) or several siblings
   (`ambiguous_menu_item`). Matching is exact after whitespace trim, with "..."
   and the ellipsis character treated as equal.
4. The path names a submenu, separator or non-command: `menu_item_not_command`.
5. The item reports `AXEnabled` false: `menu_item_disabled`, nothing is pressed.
6. Stale enablement: AppKit updates enabled state only when it validates a menu
   (opening it, or processing a key equivalent). A background app may report an
   item enabled that its current context would disable, or the reverse. The
   enabled state is reported with the strategy that produced it; an item that
   validation would disable may still run its action.
7. Lazily built menus (`menuNeedsUpdate:`) can have no children until opened;
   the listing marks such submenus empty rather than inventing children.
8. `AXPress` succeeds but the action reaches no responder (an inactive app has no
   key window, so a nil-targeted action may only reach the app and its delegate):
   the command silently does not run. Only observation can show the effect; the
   result says dispatched, never done.
9. The command opens a modal panel or activates the app itself: compare the
   frontmost app before and after and report `frontmostChanged`; never hide it.
10. Validation strategies that open the menu could show a menu on screen, start
    menu tracking that captures the user's keyboard/mouse, or change focus. Each
    strategy is measured; a strategy that shows a menu is not used by default.
11. Shortcut mapping: `AXMenuItemCmdModifiers` is a bit mask (shift 1, option 2,
    control 4, no-command 8), `AXMenuItemCmdChar` may be upper case, and keys
    such as arrows, Return, Delete or F-keys appear only as
    `AXMenuItemCmdVirtualKey`/glyph. A wrong mapping would press another command.
12. Several items share one shortcut: use the first match in menu order, as
    AppKit does, and report the path that was used.
13. A shortcut the focused view would handle before the menu (key bindings,
    `performKeyEquivalent:` overrides) behaves differently through the menu:
    editing keys keep their existing key-event route.
14. Disabled shortcut item through `press_key`: `shortcut_disabled`, nothing sent.
15. Worker crash or timeout during a press: uncertain outcome, no replay.

## Experiment and decisions

(Filled in from the measured strategy comparison; see below.)
