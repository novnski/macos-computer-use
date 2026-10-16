macOS Computer Use {{VERSION}}

1. Drag "macOS Computer Use Worker" to Applications and open it once. Allow Accessibility and
   Screen Recording in the setup window.
2. Connect your agent. The app carries its MCP server and the mcu command line:

     MCU="/Applications/macOS Computer Use Worker.app/Contents/Resources/mcp/dist/cli.js"
     node "$MCU" install-client claude      # or codex, cursor, gemini, opencode, vscode
     node "$MCU" install-skill
     node "$MCU" doctor                     # 0 ok, 1 degraded, 2 unreachable

   With Homebrew (brew install --cask macos-computer-use) the same tool is on your PATH as mcu.
3. Optional, browsers: node "$MCU" install-browser, then in each Chromium browser open its
   Extensions page, turn on Developer mode, choose Load unpacked and select
   /Applications/macOS Computer Use Worker.app/Contents/Resources/mcp/dist/extension

Requires macOS 14.2 or later and Node.js 22–25.
