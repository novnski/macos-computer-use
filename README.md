# macOS Computer Use MCP

Use the native developer tool to build the app. Check one feature crate during editing
and pick its E2E by name when it is ready for the VM.

For a feature change, start with the [architecture and ownership map](docs/architecture/README.md).
`./scripts/mcu-dev architecture` prints the live Cargo graph and the crates with focused verification.

```sh
./scripts/mcu-cargo check --locked -p mcu-image       # image decoding and validation
./scripts/mcu-cargo check --locked -p mcu-tool-schema # tool inputs and profiles
./scripts/mcu-dev app                                     # signed app only
./scripts/mcu-dev plan --crate mcu-image                   # inspect the feature's E2Es
bun run vm verify --crate mcu-image                        # build and test in the guest
bun run vm verify --suite native-distribution               # exercise the packaged native app
```

If you need several runs on the same candidate, `bun run vm prepare` runs the host
checks and full build once. To use that preparation later, run `bun run vm verify --prepared
/absolute/session/prepared.json --suite <name>` with the receipt printed by `prepare`.
Repeat `--suite` to batch coverage into one VM session. Source, dependencies, toolchain or
product drift refuses reuse. Preparation alone is not a runtime pass.

The [suite registry](scripts/vm-suites.json) lists the supported `--crate` selections
under `crateSuites`. Use `--suite NAME`
to run one suite, or repeat it to batch suites. Explicit suites include their declared
prerequisites. Run `./scripts/mcu-dev vm verify --plan` for a complete preview.
Add `--base <commit>` to compare that revision with staged, unstaged and untracked edits.
To execute the preview, use `bun run vm verify` with the same selectors, checkout contents
and resolved `baseCommit`. `--all` selects the full ordinary matrix. List the ordered
guest commands with `./scripts/mcu-dev vm suite-map` or include excluded suites with `--all`.
Use `./scripts/mcu-dev vm status` to inspect VM readiness, checkout storage budgets and the latest session receipt.
The [native interaction loop](docs/features/interaction-loop.md) measures one public observe, click and independent readback against the app-owned engine.
Performance lanes require explicit approval and a cost cap. Each session retains
source and build receipts and timings. All worktrees use the same macOS 27 VM.
See [workflow maintenance](docs/features/workflow-maintenance.md) and
[VM recovery](docs/features/reusable-vm.md).
Linked worktrees share the huacnlee/cargo compiler store and the existing build queue, with checkout-local binary paths.
See [Rust cache and storage](docs/features/rust-build-cache.md).

The signed Rust app owns macOS observation, capture, and input. The MCP server,
gateway and CLI use that engine. Native Accessibility and ScreenCaptureKit work with
browser windows as they do with other macOS applications.

## Install

The installed product requires macOS 14.2 or later. Development and testing currently
cover macOS 27 on Apple Silicon. The native app build uses the pinned Rust toolchain, the project's native Cargo guard, Xcode tools, and a
local Apple Development or Developer ID signing identity. Existing VM suites and
benchmarks also use Bun and Node 22–25 as development tools.

```sh
./scripts/mcu-dev app
app="$PWD/build/macOS Computer Use Worker.app"
"$app/Contents/MacOS/mcu" install "$app"
"$HOME/.local/bin/mcu" setup
```

The build selects the signing identity automatically when exactly one suitable
identity exists. Otherwise set `MACOS_COMPUTER_USE_SIGNING_IDENTITY` to a value from
`security find-identity -v -p codesigning`. An explicitly ad-hoc build (`-`) can be
built for development, but the installer refuses it because its permission
identity changes with the binary.

`./scripts/mcu-dev build` produces `build/macOS Computer Use Worker.app` and the eight native E2E support executables. Run `./scripts/mcu-dev build-support` to refresh the fixtures for an existing app. `install:local` uses the app's native transactional installer,
which refuses a busy owner, preserves the
signing identity and retains one predecessor for rollback. It creates the native
`~/.local/bin/mcu` link; add `~/.local/bin` to your shell's PATH if needed.

Only the user grants Accessibility and Screen Recording in macOS. `mcu setup`
opens the app's native permission controls; `mcu doctor` reports actual readiness.
Ordinary builds and CLI startup do not open setup or request grants.

If migrating from an old ad-hoc build, an enabled switch can still point to the
old binary's hash. Remove only that old macOS Computer Use Worker entry in each privacy
list and add the signed app from `~/Applications`. Subsequent builds retain the
same designated requirement; installation rejects a changed signing identity.

`bun run release` prepares a locally signed universal Rust app, DMG, native npm
package and stage-only Homebrew cask without publishing. Public notarization is a
separate explicit `--notarize` operation with Developer ID credentials; a local
signature is not a notarization claim. See [Rust distribution](docs/features/rust-distribution.md).

Prior releases offered a Chromium extension, JavaScript tools, and JXA. These
interfaces have been retired. Browser interaction uses macOS windows, accessible
elements and native input. Existing browser extensions installed by a user can be
removed through that browser's extension settings. Native scripting accepts AppleScript.

## Settings

**Settings…** (⌘,) in the menu-bar menu: launch at login, the menu-bar icon, sounds, how the agent
cursor looks (size, colour, label, motion) and the soft shadow around the window an agent uses,
blocked apps, activity history and capture privacy.
Start-of-task notices are off by default; the menu-bar menu lists every working agent with the app it
uses, Stop for each app, Stop all (⌃⌥⌘.) and Pause. See [interface](docs/features/interface.md).

## Command line, doctor and installers

`mcu` is the native executable at `Contents/MacOS/mcu` inside the signed app.
Use the installed `~/.local/bin/mcu` link. The checkout's `package.json` bin and
`bun run start` select the built app; normal client configuration should use the
durable installed copy. It calls the same app-owned engine as the tools, prints one JSON document with `--json`, and
exits 0 ok, 1 error, 2 worker unreachable, 3 outcome unknown (observe; never replay), 64 usage.

```sh
mcu doctor                           # install, signature, live grants, worker, gateway
mcu install-client claude            # or claude-desktop, codex, cursor, gemini, opencode, vscode
mcu install-skill                    # skills/macos-computer-use into Claude Code and Codex
mcu status                           # inspect the current app owner without launching it
mcu install /path/to/NEW.app          # transactional upgrade; busy work refuses replacement
mcu rollback                         # restore the retained predecessor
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
      "command": "/Users/YOU/Applications/macOS Computer Use Worker.app/Contents/MacOS/mcu",
      "args": ["mcp"]
    }
  }
}
```

Replace `/Users/YOU` with your actual home directory; MCP configuration does not
expand `~`. The native app owns the macOS grants and engine; the stdio server
connects to it. `MACOS_COMPUTER_USE_APP_PATH` can explicitly select another signed
bundle for development. Internal raw-worker and migration-probe transports are
verification surfaces, not the agent setup command.

`MACOS_COMPUTER_USE_TOOL_PROFILE` selects `core` (the 16 default native tools) or
`full` (the extended native catalog). Core publishes short tool definitions under
10 KB including server instructions. Calls still validate against each tool's full
argument schema. Run `./scripts/mcu-dev check-catalog --report` to inspect both profiles.
Results are shaped for the connected client: Codex gets each result once as
`content` with its images (it would otherwise see only `structuredContent`), and sessions of
the gateway (Executor) get images as private files with a path instead of inline base64.
`MACOS_COMPUTER_USE_STRUCTURED_CONTENT` (`auto`, `on`, `off`) and
`MACOS_COMPUTER_USE_IMAGE_OUTPUT` (`auto`, `inline`, `file`) override that choice. See
[perception budget](docs/features/perception-budget.md).

### Executor and other clients that reconnect for every call

Use the installed native `mcu gateway` for Executor and other reconnecting clients;
use `mcu mcp` for persistent direct clients. `mcu install-client <client> --gateway`
writes the native gateway command. Executor closes each stdio process after a call,
so the Rust gateway keeps session MCP runtimes alive in its local daemon.

1. Call `session_open` once per chat and retain its returned `session_id`.
2. Pass that ID to every native tool and to `turn_ended`.
3. Call `turn_ended` to release task feedback and captures. Call `session_close` to close the session.

Each session has independent observations and target ownership. The gateway serializes
calls within a session. Cancellation removes queued work. An already-dispatched action
can have an uncertain outcome, so observe again before deciding what to do.

The gateway uses an owned private Unix socket (no TCP listener),
starts on demand, and permits up to eight live sessions. Sessions expire after
eight idle hours; `MACOS_COMPUTER_USE_GATEWAY_IDLE_MS` changes that limit. Expired,
closed, crashed or daemon-restarted session IDs fail explicitly. Bindings are
in memory and do not survive a daemon restart. `MACOS_COMPUTER_USE_GATEWAY_DIR` selects
a different private directory for an independent gateway instance.

Use `mcu gateway --status` to inspect the daemon and
`mcu gateway --stop` to stop it and all its sessions deliberately.
After updating gateway code, close active sessions and restart its daemon.
Do not share a session ID between unrelated chats. The local session IDs are
isolation handles for trusted clients, not a sandbox or a remote authorization
mechanism.

Background control works while you keep using other apps, including a full-screen
app on its own Space: windows on other Spaces can be observed, captured and clicked.
Background input can still raise a target window above the user's window while the user's
app remains frontmost; the focus guard does not guarantee window stacking order.
Agent Desk is excluded from this release. Observations cover the app's windows; pass `includeMenuBar`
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

Call `turn_ended` when the task finishes. This signal or client shutdown releases
task feedback and captures. The menu-bar icon appears while computer use is active
or paused. Use it to pause or stop. After a timeout or disconnect, observe before
retrying an input action.

The menu lists the actual apps in use with their icons. **Stop using <app>** blocks
that app for tasks already running, releases its input/captures and lets other
apps continue. A new task may use it again. **Stop all computer use** ends current
activity and pauses until Resume. Simultaneous conflicting native input returns `action_busy`. See the [ownership and Stop contract](docs/research-map/FOLLOWUPS.md).

## Never disturbing the user

See [Never disturbing the user](docs/behavior-and-verification.md#never-disturbing-the-user).

## Approvals and safety

See [Approvals and safety](docs/behavior-and-verification.md#approvals-and-safety).

## Native capabilities

See [Native capabilities](docs/behavior-and-verification.md#native-capabilities).

## Verify

See [Verify](docs/behavior-and-verification.md#verify).
