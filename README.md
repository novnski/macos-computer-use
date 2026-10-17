# macOS Computer Use MCP

A standalone macOS computer-use MCP server with a Swift app, persistent JavaScript
runtime, and Chrome extension. It does not use Codex, ChatGPT, or LUNA at runtime.

## Install

Requires macOS 14.2+, Xcode command-line tools, Bun, Node 22–25, and a local Apple
Development or Developer ID signing identity. Every binary targets macOS 14.2. It builds
with Swift 6.0 (the macOS 15.2 SDK) and later; document-structure OCR needs the macOS 26 SDK
and the Paste from Other Apps status the macOS 15.4 SDK, and are reported unavailable without them.

```sh
bun install
bun run build
bun run install:local
open "$HOME/Applications/macOS Computer Use Worker.app"
```

The build selects the signing identity automatically when exactly one suitable
identity exists. Otherwise set `MACOS_COMPUTER_USE_SIGNING_IDENTITY` to a value from
`security find-identity -v -p codesigning`. An explicitly ad-hoc build (`-`) can be
built for development, but the installer refuses it because its permission
identity changes with the binary.

Enable Accessibility and Screen Recording in setup. A draggable app icon and
Finder fallback point to the actual installed bundle. Setup checks live grants,
automatically returns from the permission helper, and reads existing grants again
after macOS's Quit & Reopen. It does not infer permission from a completed drag.

If migrating from an old ad-hoc build, an enabled switch can still point to the
old binary's hash. Remove only that old macOS Computer Use Worker entry in each privacy
list and add the signed app from `~/Applications`. Subsequent builds retain the
same designated requirement; installation rejects a changed signing identity.

Browsers are optional. `bun run install:browser` (or `mcu install-browser`) registers the
extension's native host for every installed Chromium browser: Google Chrome (and Beta, Dev,
Canary), Chromium, Microsoft Edge, Brave, Arc, Vivaldi, Opera and Helium. Setup names the
detected browsers, opens the extensions page of the one you most likely use and reveals the
built extension folder. Load it unpacked in each browser the agent should use; the extension
and app then confirm the live native-host connection. The extension is not published in the
Chrome Web Store.

A release build (`bun scripts/release.ts`) is a universal, Developer ID-signed and notarized
app with its MCP runtime inside, shipped as a DMG, a Homebrew cask and an npm package; see
[distribution](docs/features/distribution.md). Until a notarized release exists, install from
source as above.

## Settings

**Settings…** (⌘,) in the menu-bar menu: launch at login, the menu-bar icon, sounds, how the agent
cursor looks (size, colour, label, motion) and the soft shadow around the window an agent uses,
blocked apps and websites (refused at once, never with a prompt), activity history and app rules.
Start-of-task notices are off by default; the menu-bar menu lists every working agent with the app it
uses, Stop for each app, Stop all (⌃⌥⌘.) and Pause. See [interface](docs/features/interface.md).

## Command line, doctor and installers

`dist/cli.js` is the `mcu` command (`package.json` `bin`). Put it on your PATH with
`ln -s "$PWD/dist/cli.js" ~/.local/bin/mcu` (or any directory on PATH); a release installs it.
It calls the same worker methods as the tools, prints one JSON document with `--json`, and
exits 0 ok, 1 error, 2 worker unreachable, 3 outcome unknown (observe; never replay), 64 usage.

```sh
mcu doctor                           # install, signature, live grants, worker, browsers, gateway
mcu install-client claude            # or claude-desktop, codex, cursor, gemini, opencode, vscode
mcu install-skill                    # skills/macos-computer-use into Claude Code and Codex
mcu install-browser                  # native host for every installed Chromium browser
mcu observe TextEdit
mcu click TextEdit --role button --title Bold
mcu type TextEdit "Hello"            # into the focused field, in the background
mcu key TextEdit cmd+s
mcu wait TextEdit --window-created --type sheet --timeout 5000
mcu menu TextEdit "Format > Font > Show Fonts"
mcu screenshot TextEdit --out window.png
```

Each command is one worker connection, so actions observe and act on that connection and
select their target by attributes (`--role`, `--title`, `--label`, `--description`, `--value`,
`--nth`); an ambiguous or missing match dispatches nothing. Doctor exits 0 ok, 1 degraded,
2 unreachable; it confirms Accessibility with a real AX read and Screen Recording with a
2×2-pixel capture, and never prompts (`--passive` skips both, `--no-launch` never starts the
worker). Installers edit each client's own config idempotently, keep everything else, back up
the exact previous bytes and refuse commented or unexpected files; `--dry-run` writes nothing.

## Connect an agent

`mcu install-client <client>` writes the entry below for you. By hand, use this stdio
command in the client's MCP configuration:

```json
{
  "mcpServers": {
    "macos-computer-use": {
      "command": "node",
      "args": ["/absolute/path/to/macos-computer-use/dist/server.js"]
    }
  }
}
```

The native app launches independently at its installed path, so its permissions
are not inherited from the agent. `MACOS_COMPUTER_USE_APP_PATH` can select another bundle
for development. `MACOS_COMPUTER_USE_WORKER_MODE=stdio` is a development-only transport.

`MACOS_COMPUTER_USE_TOOL_PROFILE` chooses the published tools: `core` (default: 17 tools for
observe, find, act, batch, screenshot, zoom, menu, wait and `js`; ~43 KB of schema), `full` (all
40 tools) or `js-only` (`js`, `js_reset`, `turn_ended`). Everything else stays reachable through
`js` (the `cua` API). An unknown value stops the server; `bun run check` keeps each profile
within its budget. Results are shaped for the connected client: Codex gets each result once as
`content` with its images (it would otherwise see only `structuredContent`), and sessions of
the gateway (Executor) get images as private files with a path instead of inline base64.
`MACOS_COMPUTER_USE_STRUCTURED_CONTENT` (`auto`, `on`, `off`) and
`MACOS_COMPUTER_USE_IMAGE_OUTPUT` (`auto`, `inline`, `file`) override that choice. See
[perception budget](docs/features/perception-budget.md).

The `js` and `js_reset` tools expose persistent `cua` bindings. Start with
`await cua.getState()` or `var app = await cua.getApp("TextEdit")` and read the
returned API documentation. Native and browser tools also expose direct calls.
Images are returned as MCP image content; `nodeRepl.emitImage` accepts bytes,
byte objects, data URLs, and local file URLs.

### Executor and other clients that reconnect for every call

Use `node /absolute/path/to/macos-computer-use/dist/gateway.js` for the existing
Executor integration. Keep `dist/server.js` for persistent direct clients such
as Claude Code. Executor closes each stdio process after a call, so the gateway
keeps the actual MCP runtimes in a separate local process.

1. Call `session_open` once per chat and retain its returned `session_id`.
2. Pass that ID to every `js`, `js_reset`, native-tool and `turn_ended` call.
   Initialize `cua` normally on the first `js` call.
3. Call `turn_ended` to release task feedback and temporary tabs while retaining
   bindings; call `session_close` when the session is no longer needed.

Different IDs have separate evaluator/service processes, bindings, observations
and browser ownership. Work on separate targets can overlap. Calls within one
gateway session are serialized, including reset/close. Cancelled queued calls
are discarded; an already-dispatched action can still have an uncertain outcome.
Never replay it automatically.

The gateway uses an owned private Unix socket in `build/gateway` (no TCP listener),
starts on demand, and permits up to eight live sessions. Sessions expire after
eight idle hours; `MACOS_COMPUTER_USE_GATEWAY_IDLE_MS` changes that limit. Expired,
closed, crashed or daemon-restarted session IDs fail explicitly. Bindings are
in memory and do not survive a daemon restart. `MACOS_COMPUTER_USE_GATEWAY_DIR` selects
a different private directory for an independent gateway instance.

Use `node dist/gateway.js --status` to inspect the daemon and
`node dist/gateway.js --stop` to stop it and all its sessions deliberately.
After updating gateway code, close active sessions and restart its daemon.
Do not share a session ID between unrelated chats. The local session IDs are
isolation handles for trusted clients, not a sandbox or a remote authorization
mechanism.

Browser objects also expose tabs/user collections, history, session naming,
clipboard, DOM and coordinate APIs, dialogs, logs, and capability discovery.
File chooser uploads support multiple local files. Explicit download waits collect
the selected tab's original response or Blob into a verified local artifact, with
task ownership, bounded cancellation and no browser-wide download settings change.
Reload an already loaded extension after upgrading to enable transfer protocol 2;
older loaded versions refuse new transfers explicitly.
See [browser and execution APIs](docs/BROWSER-API.md) for the contracts and
provider limits. Tabs also offer compact ref snapshots, `find`, traces, GIF recordings, a
sensitive-site guard and an isolated logged-out profile ([browser features](docs/features/browser.md)). The JavaScript evaluator and computer-use bindings now run in
separate processes. Calls already issued through the bridge settle before the
cell reports completion, including its error path.

Background control works while you keep using other apps, including a full-screen
app on its own Space: windows on other Spaces are observed, captured and clicked
without raising them. Observations cover the app's windows; pass `includeMenuBar`
to `macos_observe` when menus are needed. Background typing and plain paste
insert at the focused field through Accessibility, which also reaches Chromium and
Electron inputs. Keys that nothing can handle in a background app are refused with
`no_text_focus`, `no_key_focus` or `shortcut_requires_foreground` instead of
making the app play the alert sound. Formatted (`md`/`html`) paste needs the app in
front (`app.activate()`); in the background it fails with
`rich_paste_requires_foreground`. Secure fields are never written.

Formatted paste waits for a lazy clipboard-provider read, a change in the same
focused editor, and 200 ms of quiet editor state/AX notifications. Without a data request
it gives up after two seconds; once the app has requested the data it has up to five
seconds in all to change the editor and go quiet (a slow HTML import), else it reports
`paste_not_confirmed` or `paste_ui_not_settled` with its timing. A separate clipboard owner preserves every original item/type
in memory and restores on completion, disconnect or worker crash. It preserves a
concurrent clipboard replacement. Unconfirmed delivery is an error; observe before
deciding what to do and never replay automatically.

Using a controlled native app interrupts its current input and invalidates that
session's observations. Wait for 750 ms without further input in that app, then
explicitly call `getAXState`, `getScreenshot`, or `macos_observe` before deciding
on the next action. Automatic action refreshes and another session's read cannot
clear your session's interruption. Held keys/buttons are released; other apps stay
usable. The app-scoped monitor uses the existing Accessibility grant, passes every
event through unchanged, and retains only event type/source metadata. If it cannot
run, native input fails closed with `intervention_monitor_unavailable`.

`getScreenshot` and `getAXStateAndScreenshot` use one native request that validates
the accessibility tree, window geometry and input generation around a fresh capture.
Pass `windowId` to select a particular app window. Direct MCP callers can use
`macos_observe` with `includeScreenshot: true`; its image and observation share
the same capture metadata. A changing or incomplete tree fails explicitly, and a
failed capture invalidates previous image coordinates. This checks the observable
state before and after capture; it does not suspend the app or claim an atomic
snapshot of app content that Accessibility does not expose.

Call `turn_ended` when the task finishes. MCP does not define a universal agent
turn-end event: this explicit signal or client shutdown releases task feedback,
captures and temporary browser tabs. Existing tabs and marked deliverables stay
open. The menu-bar icon appears only while computer use is active or paused; use
it to pause or stop. Pausing ends browser connections; the next browser call after
Resume reconnects. `js_reset` restarts the JavaScript process. A `js` cell returns
only after its own code finishes; errors thrown by its timers are reported as
background errors, and work a cell leaves running after it returns (timers,
unawaited promises, event handlers it registered) cannot act on apps or tabs through
`cua` or any Playwright object it holds; a later running cell may reuse those objects.
This guards against stray work; it is not a sandbox, since cell code has full Node
access. Never replay an input action automatically after a timeout or disconnected
transport.

Reset or timeout also discards cells already queued behind the interrupted cell.
Cancelling an MCP JavaScript request discards it if queued; if already running, it
ends that runtime and reports an uncertain outcome. New calls can start a fresh runtime.

The menu lists the actual apps in use with their icons. **Stop using <app>** blocks
that app for tasks already running, releases its input/captures and lets other
apps continue. A new task may use it again. **Stop all computer use** ends current
activity and pauses until Resume. Separate sessions can work in different browser
tabs alongside native tasks; simultaneous conflicting native input is refused
with `action_busy`. See the [ownership and Stop contract](docs/research-map/FOLLOWUPS.md).

## Never disturbing the user

Computer use runs behind the app the user is working in and must not take their
focus, Space, pointer or view:

- **Foreground policy.** Activating an app, formatted paste in front, foreground
  leases and status-item menus (which capture input) are refused with
  `foreground_blocked_by_policy` unless the user allows them from the menu-bar
  item (`never` by default, `when_idle`, `always`). Callers can read the policy
  but cannot change it. See [lease-video](docs/features/lease-video.md).
- **Focus guard.** While a session is active, an agent target that brings itself
  to the front, or a Space switch caused by agent work, is reverted at once and
  reported in the next result. The user's own switches (clicks, ⌘-Tab, launchers)
  are never undone. See [focus guard](docs/features/focus-guard.md).
- **Placement.** `macos_start_app` opens new windows on the display the user is
  not focused on (or on the Agent Desk) without activating anything. See
  [topology](docs/features/topology.md).
- **Agent Desk.** An optional private virtual display where agent windows render
  and are captured without appearing on the user's screens. See
  [agent desk](docs/features/agent-desk.md).
- **Cursor and indicator.** The agent cursor is drawn only above a target window
  the user can see, and every operation runs under the menu-bar indicator. See
  [permissions](docs/features/permissions.md).
- **Presence and history.** Each session has its own colored cursor labeled with
  the client's name. The first action of a task on an app shows a short,
  non-activating notice ("Claude Code is using TextEdit · Stop all computer use in the menu bar").
  Every action is recorded in a local, metadata-only Activity Timeline (menu-bar
  item), and mutating tools accept a `summary` line for it. The Mac does not
  idle-sleep while a task is active. See [activity](docs/features/activity.md).
- **Clicks keep their meaning.** Background clicks no longer add ⌘, and Chromium
  apps receive them through the SkyLight route. See
  [chromium input](docs/features/chromium-input.md).

## Consent and safety

Your MCP client asks you before an agent may use this server, so macOS Computer Use adds no
second approval by default: app rules are off, and nothing prompts. Always on:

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
  **Never capture** in Apps… are never captured at all. A display capture leaves out the
  worker's own windows and never-capture apps (with app rules on, every app this session may not
  use); the rest of the display, wallpaper included, is a neutral fill. Fields that are not
  exposed to Accessibility cannot be found ([capture privacy](docs/features/capture-privacy.md)).

To have the worker ask as well, turn on **Use app rules** in **Apps…** in the menu-bar item.
Then the worker asks before an agent first uses an app in a session (Deny, Allow Once, Allow for
This Session, Always Allow) in its own floating panel, clients that support MCP elicitation get
the same question, password managers, Keychain Access and finance apps are denied, terminals and
IDEs are click-only, Finder and System Settings ask with a warning, Chrome with the extension
connected is read-only, and system shortcuts and download-and-run shell pipes are refused
(`dangerous_input_blocked`). Agents can read all of this with `macos_consent` but cannot change it.

See [consent](docs/features/consent.md) for every failure mode and the test-only grant path.

## Native capabilities

| Tool | What it adds | Details |
| --- | --- | --- |
| `macos_observe`, `macos_find` | Compact text tree by default, `filter: "interactive"`, and element search by role, title, value or text that returns ids for one action | [perception budget](docs/features/perception-budget.md) |
| `macos_screenshot`, `macos_zoom` | Screenshots sized for every Claude model by default (1568 px, 1.15 MP; PNG or JPEG), and full-density zoom into the last capture without capturing again | [perception budget](docs/features/perception-budget.md) |
| `macos_screenshot {displayId}` | A whole display for cross-app context, drawing only granted apps' windows; secure fields filled in every capture | [capture privacy](docs/features/capture-privacy.md) |
| `macos_layout`, `macos_window` | Displays, Spaces, every window and where the user works; move, resize, minimize, full screen, move to a display, all in the background | [topology](docs/features/topology.md) |
| `macos_wait` | Wait for elements, windows, sheets, apps, visual settle or files instead of polling screenshots | [waits](docs/features/waits.md) |
| `macos_blockers` | Which modal or system dialog blocks the target; security dialogs are refused | [blockers](docs/features/blockers.md) |
| `macos_read_text` | On-device OCR with clickable text ids for canvas, remote and image content | [ocr](docs/features/ocr.md) |
| `macos_observe` `marks`, `axQuality`, `distractions` | Set-of-marks for apps with little accessibility (numbered image from AX, OCR and on-device shape detection; `macos_click` `markId`, `cua` `getMarks()`), a rich/sparse/empty accessibility report with a suggested route, and windows or overlays that may be distractions | [marks](docs/features/marks.md) |
| `macos_menu_extras`, `macos_notifications`, `macos_dock` | Status items, notification banners and Dock items; background apps in `macos_list_apps` | [system UI](docs/features/system-ui.md) |
| `macos_scroll_to`, `macos_menu` | Exact scroll positions and background menu commands (also used for shortcuts) | [AX actions](docs/features/ax-actions.md) |
| `macos_record` | Window video recording as a verifiable artifact | [lease-video](docs/features/lease-video.md) |
| `macos_agent_desk` | The private agent display | [agent desk](docs/features/agent-desk.md) |
| `macos_batch` | Several actions in one call under one lock, captures anywhere, stop at the first failure; every action result reports its `effect` and accepts `expect` | [batch](docs/features/batch.md) |
| `macos_shortcuts`, `macos_script` | Structured actions: list and run the user's shortcuts (text, JSON or file input, captured output) and run AppleScript/JXA against one app, in a Scripts helper without the worker's privacy grants and without Automation prompts; read the App Intents actions apps expose to Shortcuts | [structured actions](docs/features/structured-actions.md) |
| `macos_move`, `macos_context_menu`, `macos_quit_app` | Hover without clicking, background context menus, graceful quit with save prompts reported; `disableSubstitutions`, `mode: "replace"` with an overwrite guard, `target: "focused"` and drag `points` on the existing tools | [native actions](docs/features/native-actions.md) |
| `macos_consent` | Read-only app consent: always-allowed and denied apps, tiers, session grants, open prompts | [consent](docs/features/consent.md) |
| `macos_activity` | This session's own entries in the local activity timeline (read-only, metadata only) | [activity](docs/features/activity.md) |
| `macos_workflow`, `cua.workflows` | Record a session or the user's own demonstration, compile it into a reviewable workflow file, replay it without a model with self-healing targets and a hand-off report at the first divergence | [workflows](docs/features/workflows.md) |
| `macos_teach`, `cua.teach` | Step-by-step tooltips anchored to real controls in a panel that never takes focus; the user presses Next | [teach](docs/features/teach.md) |

Long calls send MCP progress when the client asks (waits, batches with step counts, OCR,
recordings, `js`, consent prompts; relayed by the gateway), text results over 60,000
characters come back as a head plus a `resource_link` (a file through the gateway), and every
tool's annotations were reviewed ([protocol](docs/features/protocol.md)).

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
bun e2e/consent.ts     # consent prompts, elicitation, tiers, dangerous input, abort key (docs/features/consent.md)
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
Chrome for Testing. See [Chromium-safe pointer input](docs/features/chromium-input.md).

See [parity and verified limits](docs/PARITY.md), [onboarding audit](docs/ONBOARDING-AUDIT.md),
the [setup UI state contract](docs/SETUP-UI.md),
[binary research provenance](docs/REVERSE-ENGINEERING.md), and the complete
[feature and selected-address map](docs/research-map/README.md).
The [2026-10-16 verification record](docs/VERIFICATION-2026-10-16.md) lists the
final installed build, connector checks, repeatable evidence and known limits.
