# Phase 2 app-owned operator state evidence (2026-10-20)

This continues the [Rust migration contract](../RUST-MIGRATION.md), the
[foundation/transport evidence](phase-1-foundation.md), and the
[mutation/policy evidence](phase-1-mutations.md). Task status and dependencies remain canonical in
the [migration tracker](../RUST-MIGRATION-TASKS.md).

## Shared state checkpoint

- the app-owned `LocalEngine` now contains one bounded operator state shared by every connected
  server. It tracks global Pause versus Stop All, active session ids, and per-target stopped-session
  membership. Status output is sorted and bounded; target keys and display names are capped;
- every server has a validated id from `MACOS_COMPUTER_USE_ENGINE_SESSION_ID` or a random UUID. MCP
  can only read status for its own id and call `turn_ended` for that id. There is no MCP mutation for
  Pause, Resume, Stop All or per-target Stop;
- migration-host mode accepts app-side commands through an isolated file to stand in for future
  GPUI buttons. The app parses a complete JSON command, removes the file, then applies it, so a crash
  may lose a command but can never replay it;
- per-target Stop snapshots the sessions active at that moment. A later session is not
  retroactively stopped. `turn_ended` removes only that session from active and stopped memberships
  and deletes empty target rows;
- SSD VM `rust-operator-state`: PASS in 6 s. Three connected MCP servers observed shared
  Pause/Resume, two current sessions were stopped for one target, a later third session remained
  allowed, ending A preserved only B's stopped membership, ending B removed the target, Stop All and
  Resume were shared, and ending C left zero sessions. No app took focus and app shutdown removed the
  socket. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T21-22-07-201Z/summary.json`;
- the exact binary passed all 18 Rust VM suites. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T21-23-23-812Z/summary.json`.

This checkpoint proves ownership and lifecycle only. Applying Pause/Stop decisions before native
read, capture and mutation dispatch remains `RM-037B`; GPUI controls remain `RM-060`.
