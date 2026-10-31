# macos-computer-use

The MCP server, gateway and `mcu` command line of macOS Computer Use: background computer use
for AI agents on macOS (Accessibility-first, per-app input that leaves the user's focus, pointer
and Space alone).

This package carries the signed native **macOS Computer Use Worker** app, Rust MCP server,
gateway, browser host and `mcu` CLI. The installed runtime needs no Node, Bun or Swift runtime;
npm/npx is an optional download channel. JavaScript cells use embedded QuickJS and the
documented/exercised utility APIs, not the full Node ABI or arbitrary native addons.

Install the enclosed app to a durable location before registering clients or browsers. For a
local release tarball, replace the path below with the package you built:

```sh
npx --yes --package /absolute/path/to/package.tgz mcu install
~/.local/bin/mcu setup
~/.local/bin/mcu doctor                         # 0 ok, 1 degraded, 2 unreachable
~/.local/bin/mcu install-client claude          # or claude-desktop, codex, cursor, gemini, opencode, vscode
~/.local/bin/mcu install-skill
~/.local/bin/mcu install-browser                # optional Chromium extension
```

The installer verifies app/helper signatures, preserves their privacy identities, refuses a
busy owner and retains one predecessor for `mcu rollback`. Only the user grants macOS
Accessibility and Screen Recording. Subsequent configuration uses the installed native CLI;
client and native-host registrations must not point into a deletable npx cache.

Direct clients use `mcu mcp`; reconnecting clients use `mcu gateway`, or
`mcu install-client CLIENT --gateway`. Requires macOS 14.2 or later. Homebrew stages the same
signed app and prints the native install command; it does not replace a running app itself.

Local release packaging does not publish this package or establish VM/benchmark acceptance.
The release scope is local signing, VM display coverage and documented/exercised JavaScript
APIs. Local signing is not public notarization or physical rotated-display verification.
