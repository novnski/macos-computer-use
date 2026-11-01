macOS Computer Use {{VERSION}}

1. Drag "macOS Computer Use Worker" to Applications.
2. Run the native command bundled with the app:

     MCU="/Applications/macOS Computer Use Worker.app/Contents/MacOS/mcu"
     "$MCU" setup
     "$MCU" doctor
     "$MCU" install-client claude
     "$MCU" install-skill

   Setup opens the app's native controls. Only you can grant Accessibility and Screen Recording.
   Other supported clients: claude-desktop, codex, cursor, gemini, opencode and vscode.
   Homebrew stages the same signed app and prints its native installation command.

3. Optional browsers: run "$MCU" install-browser, then open the browser's Extensions page,
   enable Developer mode, choose Load unpacked and select:
   /Applications/macOS Computer Use Worker.app/Contents/Resources/mcp/extension

The installed application and its MCP server need no Node, Bun or Swift runtime.
Requires macOS 14.2 or later. Doctor exits 0 for ready, 1 for degraded, 2 for unreachable.
For transactional replacement from the CLI use mcu install SOURCE.app; mcu rollback restores
the previous native installation. A busy worker refuses replacement until its current work ends.
