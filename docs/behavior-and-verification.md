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
- **Placement.** `macos_start_app` opens new windows on the display the user is
  not focused on (or on the Agent Desk) without activating anything. See
  [topology](../docs/features/topology.md).
- **Agent Desk.** An optional private virtual display where agent windows render
  and are captured without appearing on the user's screens. See
  [agent desk](../docs/features/agent-desk.md).
- **Cursor and indicator.** The agent cursor is drawn only above a target window
  the user can see, and every operation runs under the menu-bar indicator. See
  [permissions](../docs/features/permissions.md).
- **Presence and history.** Each session has its own colored cursor labeled with
  the client's name. The first action of a task on an app shows a short,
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

Explicit Blocked Apps and Blocked Sites preferences refuse without another prompt. Legacy
app-approval settings are ignored; existing capture exclusions and explicit blocklists remain.
`macos_consent` is a read-only compatibility status tool, not an approval API.

See [approval ownership](../docs/features/approval-model.md) for the protocol research, migration
and E2E contract.

## Native capabilities

| Tool | What it adds | Details |
| --- | --- | --- |
| `macos_observe`, `macos_find` | Compact text tree by default, `filter: "interactive"`, and element search by role, title, value or text that returns ids for one action | [perception budget](../docs/features/perception-budget.md) |
| `macos_screenshot`, `macos_zoom` | Screenshots sized for every Claude model by default (1568 px, 1.15 MP; PNG or JPEG), and full-density zoom into the last capture without capturing again | [perception budget](../docs/features/perception-budget.md) |
| `macos_screenshot {displayId}` | A whole display for cross-app context, drawing only granted apps' windows; secure fields filled in every capture | [capture privacy](../docs/features/capture-privacy.md) |
| `macos_layout`, `macos_window` | Displays, Spaces, every window and where the user works; move, resize, minimize, full screen, move to a display, all in the background | [topology](../docs/features/topology.md) |
| `macos_wait` | Wait for elements, windows, sheets, apps, visual settle or files instead of polling screenshots | [waits](../docs/features/waits.md) |
| `macos_blockers` | Which modal or system dialog blocks the target; security dialogs are refused | [blockers](../docs/features/blockers.md) |
| `macos_read_text` | On-device OCR with clickable text ids for canvas, remote and image content | [ocr](../docs/features/ocr.md) |
| `macos_observe` `marks`, `axQuality`, `distractions` | Set-of-marks for apps with little accessibility (numbered image from AX, OCR and on-device shape detection; `macos_click` `markId`, `cua` `getMarks()`), a rich/sparse/empty accessibility report with a suggested route, and windows or overlays that may be distractions | [marks](../docs/features/marks.md) |
| `macos_menu_extras`, `macos_notifications`, `macos_dock` | Status items, notification banners and Dock items; background apps in `macos_list_apps` | [system UI](../docs/features/system-ui.md) |
| `macos_scroll_to`, `macos_menu` | Exact scroll positions and background menu commands (also used for shortcuts) | [AX actions](../docs/features/ax-actions.md) |
| `macos_record` | Window video recording as a verifiable artifact | [lease-video](../docs/features/lease-video.md) |
| `macos_agent_desk` | The private agent display | [agent desk](../docs/features/agent-desk.md) |
| `macos_batch` | Several actions in one call under one lock, captures anywhere, stop at the first failure; every action result reports its `effect` and accepts `expect` | [batch](../docs/features/batch.md) |
| `macos_shortcuts`, `macos_script` | Structured actions: list and run the user's shortcuts (text, JSON or file input, captured output) and run AppleScript/JXA against one app, in a Scripts helper without the worker's privacy grants and without Automation prompts; read the App Intents actions apps expose to Shortcuts | [structured actions](../docs/features/structured-actions.md) |
| `macos_move`, `macos_context_menu`, `macos_quit_app` | Hover without clicking, background context menus, graceful quit with save prompts reported; `disableSubstitutions`, `mode: "replace"` with an overwrite guard, `target: "focused"` and drag `points` on the existing tools | [native actions](../docs/features/native-actions.md) |
| `macos_consent` | Read-only approval authority, explicit blocklists, capture exclusions and Stop state | [consent](../docs/features/consent.md) |
| `macos_activity` | This session's own entries in the local activity timeline (read-only, metadata only) | [activity](../docs/features/activity.md) |
| `macos_workflow`, `cua.workflows` | Record a session or the user's own demonstration, compile it into a reviewable workflow file, replay it without a model with self-healing targets and a hand-off report at the first divergence | [workflows](../docs/features/workflows.md) |
| `macos_teach`, `cua.teach` | Step-by-step tooltips anchored to real controls in a panel that never takes focus; the user presses Next | [teach](../docs/features/teach.md) |

Long calls send MCP progress when the client asks (waits, batches with step counts, OCR,
recordings and `js`; relayed by the gateway), text results over 60,000
characters come back as a head plus a `resource_link` (a file through the gateway), and every
tool's annotations were reviewed ([protocol](../docs/features/protocol.md)).

`macos_permissions` also reports Paste from Other Apps, passive Screen Recording
evidence (including the Remote Desktop pane), the foreground policy and a
capability list for this Mac, so agents know what is available before acting.
Browser clipboard access runs inside the signed worker. `MACOS_COMPUTER_USE_UNIVERSAL=1`
builds arm64 and x86_64 slices.

## Verify

```sh
bun run build
bun run check
bun run e2e:runtime
bun run e2e:cancellation
bun run e2e:browser-host
bun run e2e
bun run e2e:native
bun e2e/intervention.ts
bun e2e/coherence.ts
bun run e2e:perception   # image size/zoom, compact observations, find, profiles; before/after numbers
bun e2e/topology.ts    # displays, Spaces, window operations, smart placement (docs/features/topology.md)
bun e2e/native-actions.ts    # typing safeguards, focused target, hover, drag paths, context menus, quit
bun e2e/consent.ts     # harness-owned approvals, legacy settings, blocklists and abort key (docs/features/approval-model.md)
bun e2e/capture-privacy.ts   # secure-field fills, never-capture apps, display captures (docs/features/capture-privacy.md)
bun e2e/protocol.ts    # tool annotations, result links, OCR progress (docs/features/protocol.md)
bun e2e/structured-actions.ts   # shortcuts (fixture CLI), scripts in the Scripts helper, App Intents (docs/features/structured-actions.md)
bun e2e/chromium-input.ts
bun e2e/batch.ts       # macos_batch, action effects, expectations (docs/features/batch.md)
bun run e2e:marks      # set-of-marks accuracy and size, axQuality, distractions, Electron (docs/features/marks.md)
bun e2e/workflows.ts    # record, compile, self-healing replay, divergence, demonstration (docs/features/workflows.md)
bun e2e/teach.ts        # teach overlays, anchors, Next/Exit by external click, focus kept (docs/features/teach.md)
bun e2e/gateway.ts
bun e2e/executor.ts
bun run e2e:browser
bun run e2e:browser-features
bun run e2e:surfaces
bun run e2e:transfers
bun e2e/lifecycle.ts
bun e2e/setup-ui.ts preview
bun e2e/setup-ui.ts live
bun e2e/setup-ui.ts chrome
bun run e2e:target-stop
bun run e2e:activity   # timeline, per-session cursors, presence, keep-awake (docs/features/activity.md)
bun e2e/setup-ui.ts consent --installed
bun run e2e:installers   # client, skill and browser installers in a temporary HOME
bun run e2e:doctor       # doctor: healthy, passive, worker down, app missing, missing grants
bun run e2e:cli          # mcu against the native fixture; lost answer exits 3 without retry
bun scripts/release.ts   # release pipeline; skips notarization without credentials
```

Tests write timestamped JSON results and screenshots under `artifacts/`. Native
E2E uses an included app fixture and verifies real controls, text, Unicode,
clipboard paste, scrolling, dragging, screenshots, pointer independence, silent
input, feedback lifetime and cleanup. Browser E2E uses an isolated Chrome for
Testing profile; install that browser through Playwright before running it.
Lifecycle E2E restarts an idle worker and races GUI startup with two MCP clients;
it refuses to stop a worker with active tasks.
Suites that start the worker copy this checkout's signed build to
`~/Library/Application Support/macos-computer-use/test-worker/` and launch it from
there, so every checkout and worktree shares one identity for the Screen Recording
confirmation ("bypass the system private window picker"). macOS drops the user's
answer when the asking process has already exited, so suites also wait for a
pending confirmation before stopping a worker. Set `MACOS_COMPUTER_USE_APP_PATH` to test another
bundle, such as the installed app.
Suites never take the user's focus by default: fixtures launch through
LaunchServices without activation, and steps that activate apps, enter full
screen (which switches Spaces), paste in front, open visible browsers or setup
windows are reported as skipped. Set `MACOS_COMPUTER_USE_E2E_FOREGROUND=1` to run them,
for example in a VM or while nobody is using the Mac. A test app that takes the
foreground fails the suite; the user switching apps is only recorded.

`scripts/vm-e2e.ts` runs the default regression matrix with foreground steps in a [Tart](https://tart.run)
macOS guest (Cirrus Labs base images: SIP off, passwordless sudo, guest agent). Build on the
host first; nothing is signed or downloaded in the guest:

```bash
tart clone ghcr.io/cirruslabs/macos-tahoe-base:latest mcu-macos-26
tart set mcu-macos-26 --cpu 6 --memory 12288 --display 1920x1080
bun scripts/vm-e2e.ts prepare mcu-macos-26   # copy checkout and tools, grant worker and Terminal
bun scripts/vm-e2e.ts run mcu-macos-26       # default matrix; or name suites after the VM
```

`prepare` grants the staged worker and Terminal in the guest's own TCC database and approves
the monthly screen-capture alert there, so no clicks are needed. The guest runs without
clipboard sharing, and results land in `artifacts/vm/<vm>/<stamp>/` (`summary.json`, one log
per suite, the guest's artifacts).
The runner exits nonzero if a selected suite fails or its result is missing or malformed.
Installed-app lifecycle/setup, live Executor integration, and universal-build checks remain
separate opt-in commands above; the default matrix does not certify those environments.
Run the UI and fixture suites sequentially: their test controllers share setup
windows, status menus and the fixture identity. The explicit concurrency suites
create separate task owners and verify their isolation.

The transfer suite uses a fresh headless Chrome profile with explicit
`--use-mock-keychain` and `--password-store=basic` flags. It verifies the running
process arguments and keeps downloads inside its artifact directory. Its Stop
check uses the isolated worker's existing status menu; it never requests new OS
permissions or Keychain access.
The browser regression suite also defaults to headless mode and an isolated
worker; use `MACOS_COMPUTER_USE_E2E_HEADED=1 bun run e2e:browser` for a visible run.

`bun e2e/paste.ts` exercises rich paste, lazy data requests, delayed handling,
clipboard ownership, timeouts, disconnect and isolated worker crash recovery.
Keep input and clipboard quiet while this foreground fixture suite runs.

`bun e2e/chromium-input.ts` measures background pointer routes and the old ⌘-click
behavior against an AppKit list fixture and, with `MACOS_COMPUTER_USE_E2E_FOREGROUND=1`,
Chrome for Testing. See [Chromium-safe pointer input](../docs/features/chromium-input.md).

See [parity and verified limits](../docs/PARITY.md), [onboarding audit](../docs/ONBOARDING-AUDIT.md),
the [setup UI state contract](../docs/SETUP-UI.md),
[binary research provenance](../docs/REVERSE-ENGINEERING.md), and the complete
[feature and selected-address map](../docs/research-map/README.md).
The [2026-10-16 verification record](../docs/VERIFICATION-2026-10-16.md) lists the
final installed build, connector checks, repeatable evidence and known limits.
