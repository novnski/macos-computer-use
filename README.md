# macOS Computer Use MCP

Daily development separates coding/preparation from VM verification:

```sh
bun run vm status                 # VMs, storage owners/budgets, last result
bun run vm prepare                # host checks/build now; no VM boot
bun run vm verify --plan          # inspect source identity and selected coverage
bun run vm verify                 # checks, build, guest E2Es, evidence, stop
bun run vm maintain --plan        # protected maintenance preview
```

To test an already prepared candidate later, use `bun run vm verify --prepared
/absolute/session/prepared.json --suite <name>` with the receipt printed by `prepare`.
Repeat `--suite` to batch coverage into one VM session. Source, dependencies, toolchain or
product drift refuses reuse. Preparation alone is not a runtime pass.

Use `verify --suite <name>` for deliberate focused coverage, `--all` for the full ordinary
release matrix and `--os 14` (or 15/26) for compatibility. Performance lanes require explicit
approval and a cost cap. Each session retains immutable source/build receipts and timings.
One reusable VM per OS serves every worktree; only one runs at a time.
See [workflow maintenance](docs/features/workflow-maintenance.md) and
[VM recovery](docs/features/reusable-vm.md).
Rust edit loop: `python3 scripts/cargo.py check --locked -p <changed-crate>`.
Linked worktrees share a bounded compiler cache and build queue, with private outputs.
See [Rust cache and storage](docs/features/rust-build-cache.md).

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
blocked apps and websites (refused at once, never with a prompt), activity history and capture privacy.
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
42 tools) or `js-only` (`js`, `js_reset`, `turn_ended`). Everything else stays reachable through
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
explicit user site blocks and an isolated logged-out profile ([browser features](docs/features/browser.md)). The JavaScript evaluator and computer-use bindings now run in
separate processes. Calls already issued through the bridge settle before the
cell reports completion, including its error path.

Background control works while you keep using other apps, including a full-screen
app on its own Space: windows on other Spaces can be observed, captured and clicked.
Background input can still raise a target window above the user's window while the user's
app remains frontmost; the focus guard does not guarantee window stacking order.
Use Agent Desk when separation from the user's display is required
([audit evidence](docs/AUDIT-2026-10-17.md)). Observations cover the app's windows; pass `includeMenuBar`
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

See [Never disturbing the user](docs/behavior-and-verification.md#never-disturbing-the-user).

## Approvals and safety

See [Approvals and safety](docs/behavior-and-verification.md#approvals-and-safety).

## Native capabilities

See [Native capabilities](docs/behavior-and-verification.md#native-capabilities).

## Verify

See [Verify](docs/behavior-and-verification.md#verify).
