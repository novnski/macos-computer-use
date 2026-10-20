# Phase 2 Rust input-routing evidence (2026-10-20)

This continues the [first mutation evidence](phase-1-mutations.md), the
[operator/foreground evidence](phase-2-operator-state.md), and the
[Rust migration contract](../RUST-MIGRATION.md). Task status and dependencies remain canonical in
the [migration tracker](../RUST-MIGRATION-TASKS.md).

## Foreground-session and menu-shortcut routing checkpoint

- `mcu_rust_press_key` now requires exactly one authority route. `observation_id` retains the
  revalidated physical-event path; `app` permits only a matching app-menu shortcut through AXPress.
  Holds and `foreground: "lease"` remain invalid on the app route, and invalid mixed/missing
  authority refuses before resolving or activating a target;
- app-menu lookup is bounded to two seconds, 3,000 items and six levels, skips the Apple menu and
  Services, matches native single-stroke key equivalents or Electron-style title chords such as
  `[⌘K ⌘T]`, refuses unknown/disabled/incomplete reads, and revalidates the retained item and
  shortcut immediately before dispatch. Operator state, protected/app blocks, cancellation,
  intervention and focus-guard rollback apply around the same route; no synthetic key event is sent;
- the physical parser now covers the production US key map for letters, digits and punctuation in
  addition to navigation keys. Results name `background_event`, `foreground_session` or `menu`;
  foreground events continue through the app-owned policy/lease and exact prior-window restore;
- SSD VM `rust-key-routing`: PASS in 12 s. It proved missing/mixed authority and app-only hold/lease
  refusals, unknown and disabled menu commands, native and title-encoded menu matches, Pause before
  dispatch, rollback after a menu command deliberately activated its app, background
  Command+Shift+B with no menu dispatch, `never` refusal without consuming the observation, and the
  reused observation's foreground session chord while active followed by exact user-focus restore.
  Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T23-58-44-912Z/summary.json`;
- the exact binary and final E2E passed all 23 Rust VM suites from a cold guest. Evidence:
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T00-09-57-114Z/summary.json`.

`RM-040C` is complete. Pointer routing proceeds under `RM-041`; settled reads and typed text remain
`RM-039`/`RM-040D`.
