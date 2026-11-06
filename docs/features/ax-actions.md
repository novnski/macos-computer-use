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

## API

- `macos_scroll_to {observationId, elementId, mode, ...}`: `reveal` (elementId is the
  element), `position` (`vertical`/`horizontal` fractions, 0 = top/left), `page`
  (`direction`, `pages`). Optional `strategy`: `auto`, `scroll_to_visible`,
  `make_rect_visible`, `scroll_bar`, `page_action`. Returns `scroll.before`/`after`
  (scroll bar values, offsets, document-space `visibleRect`), `achieved`,
  `withinTolerance`, the strategy used and every attempt.
- `macos_menu {action: "list", app, menu?, depth?, limit?}` and
  `macos_menu {action: "invoke", observationId, path}`.
- cua: `app.scrollIntoView(i)`, `app.scrollTo(i, {vertical, horizontal})`,
  `app.scrollPage(i, direction, pages)`, `app.getMenu({menu, depth})`,
  `app.invokeMenu("File > Export…")`.
- `press_key` in the background first looks for an enabled menu item with the
  same shortcut (letters, symbols and virtual keys such as arrows). The result
  then carries `route: "menu"` and `menuPath`.
- `macos_scroll` sends wheel events. When the target lies in an accessible scroll area that
  did not move within 0.3 s (earlier macOS VM runs saw wheel events posted to a process
  ignored while clicks still arrived), or that moved away from the requested end, it sets that area's
  scroll bar to the starting position plus the requested distance instead. The result's
  `scroll.route` is `wheel_event` or `scroll_bar`; neither moves the pointer. `scroll.direction`
  is what the scroll bar showed afterwards: `requested`, `opposite`, `none` (no movement, for
  example at the end) or `unverified` (no readable scroll-bar value, as for Chromium web
  scrollers). After a fallback, `scroll.wheel` says why: `ignored` or `opposite`. See
  [Scroll direction](chromium-input.md#scroll-direction-under-natural-scrolling-hotfix-after-4acd59c).
- `macos_drag` sends mouse events. On macOS 15 and earlier AppKit's slider tracking follows
  the real mouse button, so a drag posted to the process never moves a slider (clicks work).
  When the start point is on a settable `AXSlider` that did not move, the slider's value is set
  at the end point's position instead (`drag.route: "slider_value"`).
- Where AppKit exposes neither `AXContentSize` nor a single document element (macOS 15 and
  earlier hoist a plain document view's children into `AXContents`), a position scroll
  measures the document length from how far the content moved per unit of scroll-bar value
  (two children must agree within 0.5 pt). Later geometry reports `contentSizeSource:
  "measured_from_scroll"`, so offsets, scroll-bar paging and computed reveal work there.
- Scroll geometry excludes always-visible (legacy) scroll bars, which appear with a mouse
  attached or "Show scroll bars: Always": `visibleLength`, `maxOffset` and `visibleRect` use the
  area minus their thickness. Overlay scroll bars take no space.

## Experiment and decisions

Measured on macOS 27.0.1 (Apple M3 Max, two displays) with
`e2e/AXActionsFixture.swift`, an AppKit app launched with `open -g` and never
activated. Repeat with `bun e2e/ax-actions.ts` (under the shared E2E lock); the
artifact's `scrollTable` and `menuTable` hold the comparison below.

### Scrolling

| Route | Result |
| --- | --- |
| Scroll-bar `AXValue` (public) | Exact: 0.5 gave y = 1811.0 = 0.5 × (4000 − 378); every case was within 0.2 pt. Value 0 is the top for flipped and non-flipped documents. Applied without animation. |
| `AXScrollToVisible` on the element | Runs the element's own implementation. AppKit returns -25205 even when it scrolled, so success is judged by readback only. Stock AppKit labels do not list it. |
| `AXMakeScreenRectVisible` on the scroll area (undocumented) | Minimal scroll, same final offset as the computed scroll-bar route (2573 vs 2573.5). Listed and settable on every NSScrollView tested. |
| Computed scroll bar (frames + `AXContentSize`) | Minimal scroll up or down on both axes. Needs the document size: AppKit's `AXContentSize`, else a single exposed document element. |
| `AXScroll{Up,Down,Left,Right}ByPage` (scroll area) | Pages by visible − 10 pt, returns -25205 when it worked, and the vertical direction is **inverted for a flipped document** (down moved 368 pt up). Correct for non-flipped documents and horizontally. |
| Wheel (`macos_scroll`, existing) | 300 pt requested, 720 pt scrolled: approximate. |

Decisions: `position` always uses the scroll bar. `reveal` (auto) tries
`AXScrollToVisible` when the element lists it, then `AXMakeScreenRectVisible`,
then the computed scroll bar. It moves to the next route only when the previous
one was unavailable or was observed not to reveal the element; a timeout stops
it. `page` (auto) uses the scroll bar (visible − 10 pt, like AppKit). AX page
actions are used only when no settable scroll bar exists, and they fail with
`page_direction_inverted` after the first page that moved the wrong way.

These routes read the element's live action list, not the observation's. An observation
row lists actions only for roles that may have them: an `AXScrollArea` row lists none, and
an `AXStaticText` row lists them only when it has an identifier. A stock label has none, so
the most common row pays for no extra read. `macos_secondary_action` takes only an action
the row listed and the element still declares. It has no readback to judge by, so AppKit's
-25205 after the handler ran reports `accessibility_action_outcome_unknown`, never a replay.

### Menus in a background app

| Strategy | Window-responder command enabled? | Ran? | Disturbance |
| --- | --- | --- | --- |
| `AXPress` an item whose target is explicit (delegate, NSApp, submenu item) | yes | **yes**, with `NSApp.isActive == false` | none: frontmost app, window order and pointer unchanged, no menu tracking, no window on screen |
| Reading the menu's `AXChildren` | — | — | AppKit validates the menu (`menuNeedsUpdate`, `willOpen`, `didClose`, `validateMenuItem:`) at most about once per second, with no key or main window |
| `AXPress` an item that validated disabled | no | no, but AX returns success | none |
| Worker key-focus event (type 21) then validate and press | no | no | none |
| Set `AXMain` on the window, then validate and press | no (`NSApp.mainWindow` stays nil) | no | none measured; foreground-class (changes window state), gated |
| `AXPress` the menu-bar item (opens the menu), then `AXCancel` | no | no | starts menu tracking in the target; no window appeared on screen; foreground-class, gated |
| Context-dependent `validateMenuItem:` on a window responder | always disabled in the background, whatever the context | no | none |

So a background app's commands with an explicit or app-level target run safely
through `AXPress`. Commands that need the key window's responder chain (Copy,
Paste, Undo, Select All, Close, text transformations) validate as disabled, and
no tested public route makes them valid without activation. Opening menus is not
used. Decisions: list and invoke only items reported enabled; refuse disabled
items with `menu_item_disabled`/`shortcut_disabled` and an explanation; never
activate. Upper-case key equivalents are reported with the Shift bit (`K` + ⌘
is `shift+cmd+k`), so chord matching is exact.

### Verification (2026-10-16)

`bun e2e/ax-actions.ts` with `MACOS_COMPUTER_USE_E2E_FOREGROUND` unset passed 60 of 60
checks (`artifacts/ax-actions-2026-10-16T13-05-39-006Z/result.json`). The
frontmost app, the hardware pointer and the fixture's inactive state were
unchanged throughout, and the worker's menu routes started no menu tracking.
The `AXMain` and menu-opening strategies are foreground-class and were skipped
in that run. Their rows in the table above come from the earlier ungated run
(`artifacts/ax-actions-2026-10-16T12-55-09-409Z`). `bun run e2e` passed
(`artifacts/e2e-2026-10-16T13-06-54-867Z`, foreground steps skipped by its gate).

### Not verified

- Third-party, Catalyst, SwiftUI, Chromium/Electron and WebKit scroll areas and
  menus; only the AppKit fixture was exercised. `AXMakeScreenRectVisible` and
  `AXContentSize` are undocumented and may be missing elsewhere (explicit
  fallbacks and errors apply).
- macOS releases other than 27.0.1. On macOS 14.2-25, `AXScrollToVisible` is
  listed only by apps that implement it.
- Reported offsets come from AX frames and include the scroll area's border, so
  they can differ from the app's clip origin by up to 2 pt; scroll-bar values are
  exact readbacks.
- A command that opens a modal panel may activate the app itself; this is
  reported in the result's `app.active` but was not exercised.
