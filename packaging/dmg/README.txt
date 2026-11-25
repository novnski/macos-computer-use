macOS Computer Use {{VERSION}}

1. Install from the mounted image with the bundled native installer:

     "/Volumes/macOS Computer Use/macOS Computer Use Worker.app/Contents/MacOS/mcu" install

   The default destination is ~/Applications. The installer preserves the signing identity,
   refuses a busy owner and retains one predecessor for rollback. Use it for upgrades rather
   than dragging over a running app. Homebrew stages the app and prints this installation step.

2. Set up permissions and connect your agent through the installed native CLI:

     MCU="$HOME/.local/bin/mcu"
     "$MCU" setup
     "$MCU" doctor                         # 0 ok, 1 degraded, 2 unreachable
     "$MCU" install-client claude          # or claude-desktop, codex, cursor, gemini, opencode, vscode
     "$MCU" install-skill

   Only you grant Accessibility and Screen Recording in macOS. Direct MCP clients use
   "$MCU" mcp; reconnecting clients use "$MCU" gateway (install-client supports --gateway).

Requires macOS 14.2 or later. The signed app includes the native worker, MCP server, CLI,
gateway, substitution guard and Scripts helper. "$MCU" rollback restores the retained
predecessor. Uninstall preserves user configurations.
