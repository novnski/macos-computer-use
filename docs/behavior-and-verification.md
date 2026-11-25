# Behavior, safety, capabilities and verification

> Run UI verification only in the reusable guest. See [the VM guide](features/reusable-vm.md).

## Never disturbing the user

Computer use runs behind the app the user is working in and must not take their
focus, Space, pointer or view:

- **Foreground policy.** Activating an app, formatted paste in front, foreground
  leases and status-item menus (which capture input) are refused with
  `foreground_blocked_by_policy` unless the user allows them from the menu-bar
  item (`never` by default, `when_idle`, `always`). Callers can read the policy
  but cannot change it. See [lease-video](../docs/features/lease-video.md).
- **Focus guard.** While a session is active, an agent target that brings itself
  to the front, or a Space switch caused by agent work, is reverted at once and
  reported in the next result. The user's own switches (clicks, ⌘-Tab, launchers)
  are never undone. See [focus guard](../docs/features/focus-guard.md).
- **Placement.** `macos_start_app` supports background launch. Window placement depends on available displays and the requested visibility. [Topology](features/topology.md)
- **Cursor and indicator.** The agent cursor is drawn only above a target window
  the user can see, and every operation runs under the menu-bar indicator. See
  [permissions](../docs/features/permissions.md).
- **Presence and history.** Each session has its own colored cursor labeled with
  the client's name. When enabled, the first action of a task on an app shows a short,
  non-activating notice ("Claude Code is using TextEdit · Stop all computer use in the menu bar").
  Every action is recorded in a local, metadata-only Activity Timeline (menu-bar
  item), and mutating tools accept a `summary` line for it. The Mac does not
  idle-sleep while a task is active. See [activity](../docs/features/activity.md).
- **Clicks keep their meaning.** Background clicks no longer add ⌘, and Chromium
  apps receive them through the SkyLight route. See
  [chromium input](../docs/features/chromium-input.md).

## Approvals and safety

Your MCP host owns tool approvals, using its own Ask, Auto, Full Access or other policy.
macOS Computer Use adds no app-approval prompts, tiers or built-in sensitive-site approval gate,
and cannot discover or change the host's permission mode. macOS permissions and these execution
contracts still apply:

- **Abort key.** ⌃⌥⌘. stops all computer use from anywhere. It is a Carbon hot key: the
  system consumes it before any app sees it, and it needs no Input Monitoring permission.
- **Shortcuts and scripts.** Runs are bounded in time and output and cancellable, and an
  uncertain outcome is reported, never replayed. Scripts reach only the app they name, run in a
  helper without the worker's privacy grants, and never raise macOS's Automation prompt unless
  the caller says the user is there to answer it.
- **App content is data.** The server's MCP instructions and each session's first result with
  window, menu or element titles, notification text or OCR say that these strings are untrusted
  data, not instructions; every later such result carries the marker `[untrusted data]`
  (`data.dataNotice`, or a first text line).
- **Refusals.** The worker's own windows, secure fields and security, permission or
  Gatekeeper dialogs are never operated.
- **Private pixels.** Secure text fields are filled grey in every screenshot, paired capture,
  zoom, OCR input, recording and timeline thumbnail before the image leaves the worker
  (`redactions` counts them). Password managers, Keychain Access and any app the user marks
  **Never capture** in Capture Privacy… are never captured at all. A display capture leaves out the
  worker's own windows, explicitly blocked apps and never-capture apps; the rest of the display, wallpaper included, is a neutral fill. Fields that are not
  exposed to Accessibility cannot be found ([capture privacy](../docs/features/capture-privacy.md)).

Native app blocklists refuse access to blocked applications. Legacy
app-approval settings are ignored; existing capture exclusions and explicit blocklists remain.
`macos_consent` is a read-only compatibility status tool, not an approval API.

See [approval ownership](../docs/features/approval-model.md) for the protocol research, migration
and E2E contract.

## Native capabilities

The default `core` profile publishes 16 native tools. The expanded `full` profile publishes 39, including the additional capabilities below. Both profiles use the app-owned engine. Native Accessibility and capture can target a signed-in browser window. The app ships no Chromium extension or JavaScript evaluator. [Tool catalog](features/tool-budget.md)


| Tool | What it adds | Details |
| --- | --- | --- |
| `macos_observe`, `macos_find` | Compact text tree by default, `filter: "interactive"`, and element search by role, title, value or text that returns ids for one action | [perception budget](../docs/features/perception-budget.md) |
| `macos_screenshot`, `macos_zoom` | Screenshots sized for every Claude model by default (1568 px, 1.15 MP; PNG or JPEG), and full-density zoom into the last capture without capturing again | [perception budget](../docs/features/perception-budget.md) |
| `macos_screenshot {displayId}` | A whole display for cross-app context, drawing only granted apps' windows; secure fields filled in every capture | [capture privacy](../docs/features/capture-privacy.md) |
| `macos_layout`, `macos_window` | Displays, Spaces, every window and where the user works; move, resize, minimize, full screen, move to a display, all in the background | [topology](../docs/features/topology.md) |
| `macos_wait` | Wait for elements, windows, sheets, apps, visual settle or files instead of polling screenshots | [waits](../docs/features/waits.md) |
| `macos_blockers` | Which modal or system dialog blocks the target; security dialogs are refused | [blockers](../docs/features/blockers.md) |
| `macos_read_text` | On-device OCR with clickable text ids for canvas, remote and image content | [ocr](../docs/features/ocr.md) |
| `macos_observe` `marks`, `axQuality`, `distractions` | Set-of-marks for apps with little accessibility (numbered image from AX, OCR and on-device shape detection; `macos_click` `markId`), a rich/sparse/empty accessibility report with a suggested route, and windows or overlays that may be distractions | [marks](../docs/features/marks.md) |
| `macos_menu_extras`, `macos_notifications`, `macos_dock` | Status items, notification banners and Dock items; background apps in `macos_list_apps` | [system UI](../docs/features/system-ui.md) |
| `macos_scroll_to`, `macos_menu` | Exact scroll positions and background menu commands (also used for shortcuts) | [AX actions](../docs/features/ax-actions.md) |
| `macos_record` | Window video recording as a verifiable artifact | [lease-video](../docs/features/lease-video.md) |
| `macos_batch` | Several actions in one call under one lock, captures anywhere, stop at the first failure; every action result reports its `effect` and accepts `expect` | [batch](../docs/features/batch.md) |
| `macos_shortcuts`, `macos_script` | Structured actions: list and run the user's shortcuts (text, JSON or file input, captured output) and run AppleScript against one app, in a Scripts helper without the worker's privacy grants and without Automation prompts; read the App Intents actions apps expose to Shortcuts | [structured actions](../docs/features/structured-actions.md) |
| `macos_move`, `macos_context_menu`, `macos_quit_app` | Hover without clicking, background context menus, graceful quit with save prompts reported; `disableSubstitutions`, `mode: "replace"` with an overwrite guard, `target: "focused"` and drag `points` on the existing tools | [native actions](../docs/features/native-actions.md) |
| `macos_consent` | Read-only approval authority, explicit blocklists, capture exclusions and Stop state | [consent](../docs/features/consent.md) |
| `macos_activity` | This session's own entries in the local activity timeline (read-only, metadata only) | [activity](../docs/features/activity.md) |
| `macos_workflow` | Record a session or the user's own demonstration, compile it into a reviewable workflow file, replay it without a model with self-healing targets and a hand-off report at the first divergence | [workflows](../docs/features/workflows.md) |
| `macos_teach` | Step-by-step tooltips anchored to real controls in a panel that never takes focus; the user presses Next | [teach](../docs/features/teach.md) |

Long calls can send MCP progress when the client supplies a progress token. Large text results can be read through a resource link, or through a private file when using the gateway. [Protocol](features/protocol.md)

## Verify

Run native fixture suites only inside the existing `mcu-macos-27` guest. Build and sign the product on the host. Use the VM workflow to refresh the guest, run the selected scenarios, export the results and stop the VM.

```sh
./scripts/mcu-dev app
./scripts/mcu-dev check-catalog --report
bun run vm verify --suite native --suite native-daemon --suite rust-foundation
bun run vm verify --suite gateway-rust
```

`native` and `native-daemon` exercise real fixture controls, Unicode text, paste, pointer behavior, scrolling, screenshots and cleanup. `rust-foundation` checks the migration probe’s catalog and request handling. `native-distribution` checks the packaged native product and writes a JSON receipt. Use `--all` for the ordinary release matrix. Use the session report to identify the tested source, signed build, suites, skipped scenarios and exported artifacts. [VM workflow](features/reusable-vm.md)

See [parity and verified limits](../docs/PARITY.md), [onboarding audit](../docs/ONBOARDING-AUDIT.md),
the [setup UI state contract](../docs/SETUP-UI.md),
[binary research provenance](../docs/REVERSE-ENGINEERING.md), and the complete
[feature and selected-address map](../docs/research-map/README.md).
The [2026-10-16 verification record](../docs/VERIFICATION-2026-10-16.md) lists the
final installed build, connector checks, repeatable evidence and known limits.
