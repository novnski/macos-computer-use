# macos-computer-use

The MCP server, gateway and `mcu` command line of macOS Computer Use: background computer use
for AI agents on macOS (Accessibility-first, per-app input that leaves the user's focus, pointer
and Space alone).

This package carries the JavaScript runtime only. The signed and notarized **macOS Computer Use
Worker** app holds the macOS permissions and must be installed once from the DMG or the Homebrew
cask (`brew install --cask macos-computer-use`); open it to allow Accessibility and Screen
Recording.

```sh
npx -y macos-computer-use doctor                 # 0 ok, 1 degraded, 2 unreachable
npx -y macos-computer-use install-client claude  # or codex, cursor, gemini, opencode, vscode
npx -y macos-computer-use install-skill
```

Run from `npx`, `install-client` writes `npx -y macos-computer-use@<version> mcp` into the
client's config, because the npx cache can be deleted at any time. `install-browser` needs a
stable install: `npm install -g macos-computer-use`, or the `mcu` that the cask installs.
