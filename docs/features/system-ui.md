# System UI targets: menu extras, notifications, Dock, accessory apps

## Failure modes (written before implementation)

Enumeration

- Accessibility missing: refuse every read and action with `accessibility_permission_required`.
- A hung or slow status-item owner stalls a system-wide scan: bound each AX call with a messaging
  timeout, scan owners concurrently, stop at an overall deadline and report the owner in `errors`
  plus `truncated` instead of waiting.
- An owner exits or relaunches between scan and action (PID reuse): refuse with `app_terminated`
  / `app_changed`; never retarget a similarly named app.
- The worker's own status item: an AX request from the worker to itself on the main thread would
  deadlock until timeout. Describe it from in-process state and refuse actions on it.
- Wrapper structure differs by macOS release (ControlCenter/SystemUIServer items on macOS 14/15,
  SwiftUI `AXGroup/AXHostingView` wrappers owned by `MenuBarAgent` on macOS 27): collect
  `AXMenuBarItem` descendants instead of assuming direct children.
- Items hidden by the notch, menu-bar overflow or user settings have no usable frame: report
  `visible: false` instead of inventing a position. Frames follow the menu bar of the display that
  currently shows the active menu bar, so the same item can move between displays across reads.
- Status-item titles, values (clock, battery) and attached menus can contain user data. Attached
  menus are read only on request for one exact owner, because AppKit runs the owner's menu-update
  code (`menuWillOpen:`) when AX reads a closed attached menu (observed on the fixture).
- Large menus: bound menu depth, rows and text length; report truncation.

Acting on one status item

- Stale, consumed, foreign or expired list, or one taken before Stop, Pause, a stopped owner or turn
  end: refuse with `stale_observation`; one action consumes the
  list. A changed element (title/description/role/identifier differ) is refused with
  `element_changed`.
- Opening a status-item menu starts menu tracking inside the owner process. While it is open the
  owner receives the user's keyboard and mouse input (a typed letter can move the selection; a click
  elsewhere closes it). Keep open → act → close inside ONE bounded worker call (no menu stays open
  between MCP calls) and abort if external input reaches the owner (`user_interaction_active` /
  `user_intervention_requires_observation`).
- AXPress on a status item whose menu opens synchronously does not return until the menu closes:
  use a short messaging timeout, treat `kAXErrorCannotComplete` as "maybe opened" and verify the
  menu frame, never as success or failure by itself.
- The press opens nothing (popover, window, or the item's own action): report `menuOpened: false`
  and that the item's primary action may have run. Do not press again.
- The opened menu is not a child of the status item (popUpMenu style): fall back to an on-screen
  `AXMenu` child of the owner application; otherwise report that no menu was found and close.
- Path lookup: missing item → `menu_item_not_found`; duplicate titles at one level →
  `ambiguous_menu_item`; disabled item → `menu_item_disabled` (AX reports success for a press on a
  disabled item, so `AXEnabled` must be checked first); a non-leaf target → `menu_item_has_submenu`.
- Pressing an item in an open menu is deferred by AppKit until the selection flash finishes (about
  0.3–1.5 s). AXCancel or Escape during that window commits the pending selection rather than
  cancelling it. After a leaf press, wait for the menu to close; cleanup can complete the
  selection but must not be reported as a cancellation, and the press is never repeated.
- Cleanup: on every exit path (success, lookup failure, user input, Stop/Pause, client cancel, AX
  error), close the menu with AXCancel, then Escape posted only to the owner PID, and verify the
  menu frame is gone. If it is still open, fail with `menu_cleanup_failed`.
- Activation: status-item menus do not activate their owner. Record the frontmost app before and
  after and report whether it changed (a menu command such as "Open …" may legitimately activate).
- The worker is paused or the user stopped the owner from the macOS Computer Use menu: refuse before
  pressing anything (`operator_paused` / `app_stopped_by_user`).
- Another macOS Computer Use process is acting: refuse with `action_busy` (shared host action lock).
- Worker crash/timeout mid-sequence: the MCP layer reports an unknown outcome. The menu may stay
  open until the user clicks elsewhere; do not replay.

Notifications and Dock (read-only)

- Never press, close or expand real notifications or Dock items; the tools expose no actions.
- Notification Center not running, no visible banners, or a different AX layout: return an empty
  list with the process state; never fail the call for an absent banner.
- Banner text is user data: bound texts per banner and characters per text. App/title/body are a
  best-effort split of the exposed static texts; the raw `texts` list is always returned.
- Posting a fixture notification requires the fixture bundle's notification authorization, which
  shows a system prompt. The E2E does not post one or click prompts and records that it skipped.
- Dock not running or reorganised: return what AX exposes; the running indicator is `null` when the
  item does not expose `AXIsApplicationRunning`. Separators, folders, minimized windows and the
  Trash do not have it (`-25205`), so `null` there does not make the read `truncated`; any other
  read failure still does.
- `running` is the Dock's own flag, not a process lookup. A full run on macOS 27 read `false` for
  the live Finder, the only such row, 16 minutes after `rust-quit-protected` launched and closed a
  stand-in with Finder's bundle ID in the same boot. The inferred mechanism is that the Dock's one
  Finder item follows the newest process with that ID and loses its state when that process exits.
  E2E fixtures therefore never borrow the bundle ID of an app with a permanent Dock item.
  `rust-quit-protected` uses `com.apple.TextInputMenuAgent` and records the real Finder's row after
  its setup probe launched and closed that stand-in and again while it runs; the check in this suite
  stays the oracle. The real Finder's own `app_protected` refusal is in native-actions case 42.
- Round 3 (1dac89be, 5a6b33d6: "remove … from the Dock"): `macos_observe {app: "com.apple.dock"}`
  was empty, because observing walks an app's windows and the Dock has none. An app without
  Accessibility windows is now observed through its own children (menu bar left out), so Dock
  items are elements (`AXDockItem`, actions AXPress and AXShowMenu) that the ordinary action tools
  can use when a task asks for it; `macos_dock` and the notification tools stay read-only. A
  coordinate click over the Dock says it has no window to click and names its elements, and its
  screenshot says it is system UI (docs/features/tool-loop.md, section 12g). Pressing a Dock item
  opens or brings an app to the front, so it needs the user's foreground policy (refused under
  `never`); its menu is not gated. The E2E only reads, and checks the refusal under `never`:
  pressing a real Dock item would open apps or change the user's Dock.

Background app inventory

- `macos_list_apps` keeps its default output byte-for-byte compatible (regular apps plus
  installed apps, no new fields). Only `includeBackground: true` adds accessory apps and system UI
  processes with `kind` (`regular`, `accessory`, `system_ui`) and `activationPolicy`.

## Implementation

Native code: `native/SystemUI.swift` (dispatched from `native/Worker.swift` as `menu_extras`,
`notifications`, `dock_items`, and `list_apps` with `includeBackground`). MCP tools and the
`cua.systemUI` API: `src/system-ui.ts`. E2E: `e2e/system-ui.ts` with the accessory fixture
`e2e/SystemUIFixture.swift` (`dev.novnski.macos-computer-use.fixture.system-ui`).

The Rust engine implements the same contract: lists in
`crates/mcu-engine/src/native_desktop_menus.inc.rs`, actions in
`crates/mcu-engine/src/native_desktop_menu_action.inc.rs`, reads in
`crates/mcu-engine/src/native_desktop_ax.inc.rs`.

- Replies carry `status`, `frontmostBefore`, `frontmostAfter`, `frontmostUnchanged`, `closed`,
  `menuClosed`, `closedBy`, `requiresObservation`, `elapsedMs` and `message`. The `open_menu` route
  adds `menuOpened`; the `attached_menu` route opens nothing and leaves it out.
- `select` on an item whose press opens no menu fails with `menu_not_opened`, outcome `unknown`,
  because the item's own action may have run. `open` reports the same press as `menuOpened: false`.
- An `open_menu` failure keeps its code and says the menu is closed. Once a press that could have
  run something was sent (a leaf, or a status item with no menu seen), the outcome is `unknown`.
  A menu that cannot be confirmed closed fails with `menu_cleanup_failed`, outcome `unknown`, and
  its cleanup is retried; the press is never repeated.
- Pause is checked before the list, so a list that Pause also invalidated reports `operator_paused`.
- The own item is listed with `itemId: "self"` from the app's last presentation snapshot, only in a
  system-wide list. Acting on it always answers `self_target_refused`, even from an incomplete list.
- `macos_notifications` walks Notification Center's windows only, and `macos_notifications` and
  `macos_dock` mark an unreadable element `truncated` instead of failing the call, because macOS 27
  can fail plain attributes with `kAXErrorFailure`.
- `macos_screenshot` of system UI without a window fails with `window_not_found` and says it is
  system UI. A coordinate click on an observation without windows fails with `outside_app_window`
  and points at its elements.

### Starting a stopped copy

`cua.launch` and `macos_start_app` bind a live process by PID, bundle, executable and
`launchDate`. A name or activation state can change while a process starts, and is not identity.
A process that has not finished launching is not enrolled or accepted until its executable matches,
bounded by the launch deadline. The unknown outcome names the field that differed:
`launched_identity_changed:executable`, `:running_process`, `:launched_before_dispatch` or
`:enrolled_process`. In the verified VM the reply also carries `launchDiagnostic`, with the polls
before the executable matched and the display fields that changed.

### Tools

| Tool | Kind | Purpose |
| --- | --- | --- |
| `macos_list_apps {includeBackground}` | read | Default output unchanged. `true` adds accessory apps and system UI processes (ControlCenter, SystemUIServer, NotificationCenter, Dock, WindowManager, Spotlight, MenuBarAgent, TextInputMenuAgent) with `kind` and `activationPolicy`. |
| `macos_menu_extras {operation: "list"}` | read | Every status item: `itemId`, owner `{pid, bundleId, name, kind}`, role/subrole, title, description, help, identifier, value, enabled, actions (custom action names parsed), `hasAttachedMenu`, frame, display, `visible`. A passive list leaves `hasAttachedMenu` as `null` because it does not read status-item children; `includeMenus: true` (requires one exact `app`) reads the attached menu and returns the observed boolean plus `attachedMenu`. A complete list returns an actionable `listId` (60 s, one action); incomplete lists are non-actionable, so obtain a fresh list narrowed to the intended owner before acting. |
| `macos_menu_extras {operation: "open"}` | mutation | Press one item (`AXPress` or `AXShowMenu`), read the menu that opened, close it. Reports `menuOpened: false` when the press opened no menu (the item's own action may have run). |
| `macos_menu_extras {operation: "select", path}` | mutation | Press one item, choose the enabled leaf at the title `path`, confirm the menu closed. `route: "attached_menu"` presses the attached menu's entry without opening any menu. |
| `macos_notifications` | read | Visible banners/alerts in Notification Center windows: subrole, kind, best-effort app/title/body, raw `texts`, button and action names, frame, display. |
| `macos_dock` | read | Dock items: title, kind, subrole, `running`, badge, URL/path, bundle ID for apps, frame, section (split by separators), Dock orientation. |

`cua.systemUI`: `menuExtras({app?, includeMenus?})`, `openMenuExtra(match, {action?})`,
`selectMenuExtra(match, titles, {route?})`, `notifications()`, `dock()`; `match` is
`{bundleId|app|pid, title?, description?, identifier?}` and must name exactly one item (a fresh
list is taken for every call). `cua.listApps({includeBackground: true})` adds `kind`.

### Status-item menus and the user's input

- Opening a status-item menu starts AppKit menu tracking inside the owner process. While it is open
  the owner receives the user's keyboard and mouse input: typed letters move the highlighted item,
  Return chooses it, a click elsewhere closes the menu. The tool therefore opens, acts and closes
  inside one worker call (`elapsedMs` is reported). The status-item press waits at most 0.3 s and
  AppKit's selection flash adds 0.3–1.5 s before the chosen command runs (probe on the fixture).
- The owner's per-PID input monitor (the same tap as app actions) watches for external input from
  the moment the item is validated. Input before the leaf is pressed aborts with
  `user_interaction_active` and the menu is closed; nothing is chosen. After the leaf press the
  choice is committed and is not undone. Evidence: during one E2E run the user's real mouse
  movement reached the fixture while its menu was open; the select aborted with
  `user_interaction_active` ("Input source: hardware_or_system event type 5", mouseMoved) and the
  menu was closed.
- Nothing is activated: neither `AXPress` on a status item nor choosing a menu entry activates the
  owner, and the frontmost app is unchanged (fixture: `activations == 0`, `frontmostUnchanged`).
  A command such as "Open …" can still activate its app; the result reports frontmost before/after.
- `route: "attached_menu"` avoids menu tracking entirely: AppKit exposes a status item's static
  `NSMenu` as an AX child even while closed, and `AXPress` on its entry runs the command with no
  menu on screen and no input capture. Reading that closed menu runs the owner's `menuWillOpen:`
  (observed: the fixture's open counter increments), so its titles and enabled states are current.
  Items whose menu is created on click (or popovers) have no attached menu.
- Cleanup order: wait for the menu to close itself after a leaf press; else `AXCancel` on the
  menu; else Escape posted to the owner PID only. A press that is still opening a menu (owner busy)
  is waited out until the owner answers with no menu for 250 ms, so a late menu is closed too.

### Observed on this Mac (macOS 27.0.1, Apple M3 Max, two displays)

- System extras (Now Playing, Battery, Control Center, Clock) are owned by `com.apple.MenuBarAgent`
  as `AXMenuBarItem/AXMenuExtra` inside `AXGroup/AXHostingView` wrappers, with identifiers such as
  `com.apple.menuextra.clock` and a custom "Remove from Menu Bar" action. ControlCenter and
  SystemUIServer exposed no extras. Third-party items are owned by their apps.
- Frames follow the display that currently shows the active menu bar: the same item was reported at
  y = -1076 on the external display and later at y = 4.5 on the built-in display.
- `AXPress` on an item whose menu opens synchronously returns `kAXErrorCannotComplete` after the
  messaging timeout (0.3 s) with the menu open. An item pressed inside an open menu returns success
  immediately but runs only after the selection flash (0.3–1.5 s); `AXCancel` or Escape during
  that window commits it. `AXPress` on a disabled item returns success and does nothing, so
  `AXEnabled` is checked first. A submenu entry can be pressed without opening the submenu.
- Status-item `AXIdentifier` is empty for AppKit items even with `button.identifier` set; the
  accessibility label (`AXDescription`), title and tooltip (`AXHelp`) identify them.
- A system-wide list scanned 60 owners concurrently in about 90 ms. `com.apple.universalcontrol`
  and a Discord renderer helper never answered within 0.25 s; they are reported in `errors` and the
  list is marked `truncated`.
- macOS Computer Use's own item is listed (from in-process state, `isMacOSComputerUse`) only while it is visible
  (during an active session or pause) and cannot be acted on (`self_target_refused`).

### Not verified

- Notification banner layout: no banner was visible during verification and the fixture cannot
  post one without a notification-permission prompt. The `AXNotificationCenter*` subrole match and
  the app/title/body split follow earlier macOS layouts; `texts` is always returned raw.
- Pressing real system extras (MenuBarAgent SwiftUI items, Control Center) was deliberately not
  exercised. Their `AXPress` probably opens SwiftUI windows rather than `AXMenu`s, in which case
  `open` reports `menuOpened: false` and leaves that window to the user.
- macOS 14/15 (ControlCenter-owned extras) and the Dock at the bottom or right edge.
- Physical keyboard/mouse input during an open menu: the E2E uses OS-delivered input from a
  separate process (`e2e/ExternalInput.swift`), not hardware input.

### Verification

`bun run build && lockf -t 5400 -k ~/Library/Caches/macos-computer-use/e2e-suite.lock bun e2e/system-ui.ts`
stages the worker with `stageTestWorker`, launches the fixture with `open -g -n`, and runs the
background-only steps: inventory, system-wide and attached-menu reads, `attached_menu` selects and
refusals, stale/consumed lists, the self-item refusal, the menu-less item press, the `cua` API,
Notification Center and Dock reads. Steps that open a status-item menu (system menu tracking takes
the user's input) run only with `MACOS_COMPUTER_USE_E2E_FOREGROUND=1` and are otherwise listed under
`skipped`: `open_menu` selects and refusals, `open`, the external-input abort and the operator
pause from the worker's own menu. The suite fails if the frontmost app differs before and after.
It writes `artifacts/system-ui-<timestamp>/result.json` with every check, the system-wide scan
summary (counts by owner kind, timing, errors), Notification Center and Dock shapes, and the
skipped steps with reasons.
