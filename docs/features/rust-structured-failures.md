# Rust structured services failure inventory

Before implementation, the isolated services must handle these failures:

- A CLI listing is unavailable, malformed, too large, or times out. Never choose a
  similar shortcut; duplicate names require an identifier.
- Input modes conflict; file paths are relative, missing or directories; an output
  destination already exists; a size, language, timeout or UTI is invalid.
- A run is cancelled before registration, disconnects, reaches its deadline, or
  encounters Pause, Stop all, per-target Stop, changed blocklists or a dead target.
  Terminate only its process; preserve unknown outcomes after dispatch; never replay.
- Four runs are already active, a run ID is reused, or stale cancellation entries
  would grow without a bound. Clean up registry entries and private run files.
- Scripts name another app, calculate targets, use raw events, script libraries,
  shell, dialogs, clipboard, AppleScriptObjC, JXA bridges or dynamic code/member
  access. Check source before execution and enforce every Apple Event in the helper.
- A scripts helper is absent, altered, unsigned, cannot launch, retains worker
  privacy grants, exits without a response, or replies with malformed/oversized JSON.
  Launch an intact relocated helper as its own responsible application, and refuse
  unexpected Accessibility or Screen Recording grants.
- Automation approval is absent or denied. Default to no prompt; propagate native
  permission details and event delivery counts; do not infer that a timeout sent none.
- Output is binary, truncated UTF-8, larger than the hash ceiling, a symlink, or fails
  to save. Bound reads, hash complete supported files, and never overwrite destinations.
- App Intents metadata is absent, malformed, too large, hidden, or has an unknown
  version. Read bundle artifacts defensively, report provenance, and never claim a
  direct cross-app invocation capability.
- A script or shortcut changes an app after an observation. Retire affected
  observation authorities before allowing another observation-based input.

Acceptance uses VM E2Es with private shortcut fixtures and signed script targets.
The suite must retain JSON evidence of listing, source refusals, results, helper
privacy identity, pre-cancellation, timeout, cancellation and subsequent recovery.
No host fixture, UI launch, permission prompt or user shortcut is permitted.
