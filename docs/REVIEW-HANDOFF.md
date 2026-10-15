# Independent review handoff

Review the current main branch of `novnski/desktop-use-mcp`. The initial snapshot
is ff6589e; the next commit contains the permission, onboarding and stability pass.

## Intended contract

The installed signed worker must retain grants across updates and restarts.
Onboarding must react to actual permission changes, return from the Settings
helper automatically, and distinguish Chrome installation from a live connection.
Background operations must preserve the user's foreground app and hardware
pointer. Foreground activation must be explicit. Errors must not replay actions.

## Start here

- `native/Permissions.swift`, `native/Daemon.swift`, `scripts/build.ts`,
  `scripts/install.ts`: permission state, helper lifecycle, signing and singleton startup.
- `native/Worker.swift`, `native/Capture.swift`, `native/Feedback.swift`: background
  input routing, selected-text paste, screenshots, feedback, cancellation and pause.
- `src/repl-worker.ts`, `src/repl.ts`: Node REPL error adapter, cross-realm images,
  persistence, timeouts and process cleanup.
- `src/browser-host.ts`, `extension/background.ts`, `extension/activity.ts`:
  connection handshake, tab scope, cursor/groups, ownership cleanup and pause gating.

## Reproduce

Run the commands in README. `docs/PARITY.md` links local evidence and states the
limits. The latest native flow has 56 recorded steps and zero attempted beeps;
its background image visibly contains “Background pasted” while a different
process remains foreground. Runtime, browser and lifecycle suites also passed.
The final native setup shows Accessibility Enabled, Screen Recording Enabled,
and Chrome Connected. Grants persisted across changed signed builds and relaunches.

The fresh Claude client discovers 18 tools and connects. Its model call was
blocked by expired Claude OAuth, so do not treat that as completed model-level QA.

## High-value remaining review

Inspect actual cross-app drag/drop into Settings, rich-text background paste,
background behavior in Electron and native apps beyond the fixture, multiple
windows/displays and resizing, and menu pause/resume with active browser sessions.
Check failure cleanup under dropped sockets, permission revocation, and restart.
Check the Node `_domain` adapter against supported Node versions. Host-specific
Codex in-app browser and plugin tab IDs are explicitly outside standalone support.

Do not remove or reset unrelated macOS permissions. No production services or
other repositories need modification for this review.
