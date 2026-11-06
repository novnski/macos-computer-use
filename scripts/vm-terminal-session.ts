import { guest } from "./vm-e2e-host.js";

/**
 * Starts each Terminal session from no windows. Terminal keeps a window for every finished session
 * and macOS reopens them at each login despite NSQuitAlwaysKeepsWindows: the guest's window list
 * grew by three per boot to 129 rows, past the 64 that macos_activate_app reads before it refuses
 * an app as observation_incomplete. A signal needs no Automation grant and shows no prompt.
 *
 * No session should be running: the workflow lease excludes peers. The previous session writes its
 * DONE marker just before it exits, so give it a moment, and leave a live one alone.
 */
export function resetTerminalWindows() {
  return guest(
    `
for i in {1..30}; do
  pgrep -f '^/bin/zsh .*/run[.]command$' >/dev/null || break
  sleep 0.1
done
if pgrep -f '^/bin/zsh .*/run[.]command$' >/dev/null; then
  print -r -- 'terminal-reset: a session is running, left alone'
  exit 0
fi
previous=$(pgrep -x Terminal | head -1)
if [[ -n "$previous" ]]; then
  pkill -TERM -x Terminal
  for i in {1..30}; do
    pgrep -x Terminal >/dev/null || break
    sleep 0.1
  done
  pgrep -x Terminal >/dev/null && pkill -KILL -x Terminal
  for i in {1..20}; do
    pgrep -x Terminal >/dev/null || break
    sleep 0.1
  done
fi
rm -rf -- "$HOME/Library/Saved Application State/com.apple.Terminal.savedState"
defaults write com.apple.Terminal NSQuitAlwaysKeepsWindows -bool false
defaults write com.apple.Terminal ApplePersistenceIgnoreState -bool true
print -r -- "terminal-reset: stopped=\${previous:-none} still-running=$(pgrep -x Terminal | wc -l | tr -d ' ')"
`.trim(),
    { allowFailure: true, timeoutMs: 15_000 },
  ).trim();
}
