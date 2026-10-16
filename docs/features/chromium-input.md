# Chromium/Electron-safe background pointer input and the ⌘-click question

Status: failure modes written before implementation (2026-10-16). Measurements and the
adopted policy are recorded in the "Evidence" and "Adopted policy" sections below, and
were added after `e2e/chromium-input.ts` produced its result matrix.

## Background

`Worker.mouse()` builds an `NSEvent` mouse event, converts it to a `CGEvent`, sets the
window-under-pointer fields, subtype 3, click state and the private
`CGEventSetWindowLocation` window-local point, and posts it with
`CGEvent.postToPid`. For a background target it always added `.maskCommand`
(undocumented since the first commit). Cua reports that Chromium drops `postToPid`
clicks and accepts SkyLight's `SLEventPostToPid`, with an off-screen primer
down/up satisfying Chromium's user-activation gate, and that synthetic right-clicks
on web content may be coerced to left-clicks.

## Failure modes (listed before implementation)

### Dropped or misrouted events
1. Chromium receives the posted event in the browser process but never forwards it to
   the renderer (no DOM `pointerdown`/`mousedown`/`click`), with no error from macOS.
   The tool would report `dispatched` for a no-op.
2. Only part of a click arrives (down without up, or up without down): a stuck
   button state in the page, a half-started drag or text selection.
3. Window-local location wrong (flipped Y, title-bar offset, Retina scale, second
   display with negative origin): the click lands on another element.
4. Event routed to the wrong window of the app (several Chrome windows, DevTools,
   popups): `windowInfo` picks the first window when the point matches several.
5. Double-click: Chromium uses `clickState`/timestamps; a missing or reset click count
   produces two single clicks instead of `dblclick`.
6. Scroll events are routed but Chromium ignores wheel events without phase
   information or ignores them for background/occluded windows.
7. Drag: `leftMouseDragged` without a matching hardware button state is ignored by
   Chromium, or the drag ends at the wrong point.
8. SkyLight symbol missing on another macOS release (private SPI): must fail with an
   explicit error code, never fall back silently to a route already proven to drop
   input for that app type.
9. `SLEventPostToPid` and `CGEventPostToPid` may be the same function on some releases;
   measuring "two routes" would then compare one route with itself. The capability
   report must say whether they alias.

### User-activation gate
10. The DOM event arrives but `navigator.userActivation.isActive` is false, so
    activation-gated behavior (popups, clipboard write, fullscreen, media play) is
    refused by the page/browser even though the click "worked".
11. The primer click itself has an effect: on a multi-display Mac (-1,-1) is a
    visible point on a display above or left of the main display, possibly over a
    window of the target app; on AppKit it may end editing, close a popover or start
    a window drag. The primer point must be outside the union of all displays and
    must not be sent to apps that do not need it.
12. The primer satisfies the gate only for a short time window; a long hold or a slow
    second click loses it.

### ⌘ semantics
13. ⌘ added to a background click changes the action: web links open in a new
    background tab (`metaKey`), web and AppKit lists toggle/extend selection instead of
    selecting one row, editors run go-to-definition, Finder toggles selection.
    Nothing reports an error; the agent sees "dispatched".
14. Removing ⌘ makes the background app activate, become key, or order its window to
    the front: the user's foreground app changes (violates the background contract).
15. A caller-requested modifier (`key: "cmd"`, `"shift"`) must keep its meaning; the
    route must not drop or duplicate it (⌘ via both flags and a held key).
16. ⌘ held state leaks: flags on the click but no matching `flagsChanged`, leaving
    the app's modifier state inconsistent for later keys.

### Right-click coercion
17. A synthetic `rightMouseDown` arrives in the page as `button: 0` (left click), so a
    "context menu" action follows a link or presses a button instead.
18. A real context menu opens in a background app: a modal menu-tracking loop that the
    user did not ask for and that blocks the target until dismissed.
19. AX `AXShowMenu` is unavailable on web content, or opens Chrome's native menu
    instead of firing the page's `contextmenu` handler.

### Occluded, hidden or off-Space renderer
20. Chromium marks a fully covered window occluded and its renderer hidden
    (`visibilityState: hidden`); input may still be processed but rAF/paint stall, or
    input is dropped until the window is visible again.
21. Window on another Space (user in a full-screen app): AX bounds still report the
    old geometry; event routing may need the window id from `CGWindowList` with
    `optionAll`; the renderer is hidden.
22. Minimized windows have no valid on-screen geometry: refuse rather than click.

### Cursor and foreground disturbance
23. The hardware pointer moves (a route that goes through the HID system/session tap
    warps the cursor).
24. The frontmost app changes during or after the action (activation by the click,
    by the primer, by the synthetic key-focus event, or by Chrome raising itself).
25. The target's window z-order changes (ordered front without app activation).
26. The page sees `document.hasFocus()` flip, firing blur/focus handlers in the user's
    foreground app or the target.
27. Concurrent user input during the action: covered by the intervention monitor; the
    new route must keep `checkAction()` before every non-release event.

### Measurement validity
28. Playwright's default Chromium flags (`--disable-backgrounding-occluded-windows`,
    `--disable-renderer-backgrounding`, focus emulation) hide exactly the behavior we
    measure. The fixture must launch Chrome for Testing directly with a fresh profile
    and read results over a raw CDP `Runtime.evaluate` only (no input domains, no
    emulation).
29. A result read too early reports "not received" for an event still in flight; read
    with a bounded wait and record the latency.
30. A previous case's state (selection, focus, hash, open tab) leaks into the next
    case; reset page state through CDP between cases.
31. Driving the user's own Chrome (`com.google.Chrome`) by bundle ID: the target is
    always addressed by the test browser's PID.
