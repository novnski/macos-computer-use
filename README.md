# Desktop Use MCP

A standalone macOS computer-use MCP server with a Swift app, persistent JavaScript
runtime, and Chrome extension. It does not use Codex, ChatGPT, or LUNA at runtime.

## Install

Requires macOS 14.2+, Xcode command-line tools, Bun, Node 22–25, and a local Apple
Development or Developer ID signing identity.

```sh
bun install
bun run build
bun run install:local
open "$HOME/Applications/Desktop Use Worker.app"
```

The build selects the signing identity automatically when exactly one suitable
identity exists. Otherwise set `DESKTOP_USE_SIGNING_IDENTITY` to a value from
`security find-identity -v -p codesigning`. An explicitly ad-hoc build (`-`) can be
built for development, but the installer refuses it because its permission
identity changes with the binary.

Enable Accessibility and Screen Recording in setup. A draggable app icon and
Finder fallback point to the actual installed bundle. Setup checks live grants,
automatically returns from the permission helper, and reads existing grants again
after macOS's Quit & Reopen. It does not infer permission from a completed drag.

If migrating from an old ad-hoc build, an enabled switch can still point to the
old binary's hash. Remove only that old Desktop Use Worker entry in each privacy
list and add the signed app from `~/Applications`. Subsequent builds retain the
same designated requirement; installation rejects a changed signing identity.

Chrome is optional. Setup opens Chrome's extension manager and reveals the built
extension folder. Load it unpacked, then the extension and app confirm the live
native-host connection. The extension is not published in the Chrome Web Store.

## Connect an agent

Use this stdio command in the client's MCP configuration:

```json
{
  "mcpServers": {
    "desktop-use": {
      "command": "node",
      "args": ["/absolute/path/to/desktop-use-mcp/dist/server.js"]
    }
  }
}
```

The native app launches independently at its installed path, so its permissions
are not inherited from the agent. `DESKTOP_USE_APP_PATH` can select another bundle
for development. `DESKTOP_USE_WORKER_MODE=stdio` is a development-only transport.

The `js` and `js_reset` tools expose persistent `cua` bindings. Start with
`await cua.getState()` or `var app = await cua.getApp("TextEdit")` and read the
returned API documentation. Native and browser tools also expose direct calls.
Images are returned as MCP image content; `nodeRepl.emitImage` accepts bytes,
byte objects, data URLs, and local file URLs.

Browser objects also expose tabs/user collections, history, session naming,
clipboard, DOM and coordinate APIs, dialogs, logs, and capability discovery.
See [browser and execution APIs](docs/BROWSER-API.md) for the contracts and
provider limits. The JavaScript evaluator and computer-use bindings now run in
separate processes. Calls already issued through the bridge settle before the
cell reports completion, including its error path.

Background control works while you keep using other apps, including a full-screen
app on its own Space: windows on other Spaces are observed, captured and clicked
without raising them. Observations cover the app's windows; pass `includeMenuBar`
to `desktop_observe` when menus are needed. Background typing and plain paste
insert at the focused field through Accessibility, which also reaches Chromium and
Electron inputs. Keys that nothing can handle in a background app are refused with
`no_text_focus`, `no_key_focus` or `shortcut_requires_foreground` instead of
making the app play the alert sound. Formatted (`md`/`html`) paste needs the app in
front (`app.activate()`); in the background it fails with
`rich_paste_requires_foreground`. Secure fields are never written.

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

## Verify

```sh
bun run build
bun run check
bun run e2e:runtime
bun run e2e:native
bun run e2e:browser
bun run e2e:surfaces
bun e2e/lifecycle.ts
```

Tests write timestamped JSON results and screenshots under `artifacts/`. Native
E2E uses an included app fixture and verifies real controls, text, Unicode,
clipboard paste, scrolling, dragging, screenshots, pointer independence, silent
input, feedback lifetime and cleanup. Browser E2E uses an isolated Chrome for
Testing profile; install that browser through Playwright before running it.
Lifecycle E2E restarts an idle worker and races GUI startup with two MCP clients;
it refuses to stop a worker with active tasks.

See [parity and verified limits](docs/PARITY.md), [onboarding audit](docs/ONBOARDING-AUDIT.md),
and [binary research provenance](docs/REVERSE-ENGINEERING.md).
