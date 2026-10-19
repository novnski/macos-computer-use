# Rust migration task tracker

Updated: 2026-10-19. Branch of record: `main`. This is the canonical resume point for the Rust
migration governed by [RUST-MIGRATION.md](RUST-MIGRATION.md). Evidence details live in
[`docs/rust-migration/`](rust-migration/); this file owns active/pending work and ordering. Completed
rows are append-only in the [completion ledger](rust-migration/completed-tasks.md).

## Status contract

- `pending`: scoped but not started. The row names the dependency and completion gate.
- `in_progress`: the only task currently being changed. Its resume card below names the exact next
  validation step.
- `blocked`: work cannot advance without a named external condition. A hard problem is not a block.
- `complete`: implementation, required host checks, VM E2E artifact, documentation and the task's
  commit are all present. A proof-of-concept can complete its own task without completing a later
  production-cutover task.

Every implementation commit updates this tracker in the same commit. Completed tasks are never
silently reopened: add a follow-up task or change the status with a written reason. Work happens on
`main`, completed checkpoints are committed and pushed immediately, and E2E suites run only in the
SSD-backed Tart test VMs.

## Current resume point

`RM-038C1` is `in_progress`: add an explicit `foreground: "lease"` route for guarded key input.
The app-owned engine must authorize policy/operator state, capture the previous foreground, allow
the target through the background self-activation guard, activate and verify it, dispatch the key,
then restore the prior app on normal completion with bounded status evidence. No implicit or boolean
foreground route is accepted.

Latest completed checkpoint: `RM-038B`, full matrix
`~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T22-11-46-270Z/summary.json`.

## Tasks

| ID | Status | Depends on | Work and completion gate | Evidence / commit |
|---|---|---|---|---|
| RM-012 | pending | RM-080, RM-063 | Make the Rust gateway the production installer/CLI default, prove direct-client compatibility, then delete the TypeScript gateway. | Gate: production gateway/distribution E2E with no `gateway.js` child. |
| RM-014 | pending | RM-060, RM-061, RM-063 | Replace the production Swift menu-bar/settings/setup shell with GPUI and the embedded Rust engine. | Gate: signed production identity launches and all interface/setup E2Es pass. |
| RM-024 | pending | RM-021 | Reach production observation parity: parent links, settable state, adaptive timeout strikes/retries, blockers, compact formatting and stable cross-action element IDs. | Gate: production `macos_observe` contract and token budgets pass on Rust. |
| RM-025 | pending | RM-023, RM-035 | Replace proof capture with production capture parity: ScreenCaptureKit, first-capture confirmation, protected/privacy exclusions, multi-display scale/rotation and video/session paths. | Gate: capture/privacy, OCR, display and recording E2Es pass on Rust. |
| RM-038 | pending | RM-038A, RM-038B, RM-038C | Port foreground policy, idle authorization, focus guard, activation rollback and foreground leases. | Gate: focus-guard and lease-video suites preserve the user's app/Space. |
| RM-038C | pending | RM-038C1, RM-038C2, RM-038C3 | Add foreground leases, checkpoints, previous-app/key-window restore and Space-switch handling. | Gate: lease-video/focus suites restore the user's app and release held input on every exit. |
| RM-038C1 | in_progress | RM-038A, RM-038B | Add explicitly authorized foreground key lease with target activation and previous-app restoration on normal completion. | Gate: native fixture receives session key while frontmost and the prior app is restored. |
| RM-038C2 | pending | RM-038C1 | Recheck policy/operator/intervention/cancellation throughout leases; release held input and restore on every abnormal exit. | Gate: interrupted/cancelled held lease is non-replayable, key-up arrives, prior app returns. |
| RM-038C3 | pending | RM-038C2 | Restore prior key window/Space and add bounded window-server fallback with loop protection. | Gate: full-screen/Space and stubborn-activation fixture evidence passes. |
| RM-039 | pending | RM-024, RM-036 | Add settled successor reads, stable effects and observation refresh rules without making uncertain actions replayable. | Gate: native-actions effect/settle cases pass with bounded latency. |
| RM-040 | pending | RM-040A, RM-040B, RM-040C, RM-040D | Complete background/foreground keyboard, chords, holds and typed-text routes. | Gate: all native-actions and Chromium keyboard cases pass. |
| RM-040C | pending | RM-038, RM-040B | Add menu-equivalent and foreground session key routes under foreground policy and leases. | Gate: shortcut/menu/lease cases pass without stealing lasting focus. |
| RM-040D | pending | RM-039, RM-040B | Add typed-text routing, substitutions policy, line semantics and readback without logging text. | Gate: native-actions and Chromium text cases pass with privacy scans. |
| RM-041 | pending | RM-036, RM-038 | Implement click, move and pointer routing, including PID/SkyLight provenance and guaranteed button release. | Gate: pointer route/native-actions E2Es plus focus evidence pass. |
| RM-042 | pending | RM-041 | Implement wheel scrolling and drag paths with direction calibration, route selection, cancellation and held-button cleanup. | Gate: native-actions, topology and Chromium pointer cases pass. |
| RM-043 | pending | RM-039, RM-040, RM-042 | Port batch, waits and workflows with per-step authority, cancellation, deadlines and repeatable artifacts. | Gate: batch, waits and workflows suites pass on Rust. |
| RM-044 | pending | RM-024, RM-037 | Port broader AX/system operations: menus, structured actions, system UI, app lifecycle, topology and blocker reads. | Gate: matching native fixture suites pass with production schemas. |
| RM-045 | pending | RM-025, RM-044 | Port OCR, marks, visual targeting and perception-budget behavior. | Gate: OCR/marks suites pass without focus or privacy regressions. |
| RM-050 | pending | RM-080 | Build `mcu-js`: persistent bindings, redeclaration, promises, exception compatibility, bounded output and cancellation. | Gate: runtime/cancellation suites pass without Node or Bun. |
| RM-051 | pending | RM-050 | Build Rust native messaging, tab ownership and CDP transport with profile isolation and cleanup. | Gate: browser-host and transport E2Es pass. |
| RM-052 | pending | RM-051, RM-035 | Port blocked-site normalization, policy refresh and mutation refusal into the Rust browser path. | Gate: browser blocked-site cases pass with the TypeScript host absent. |
| RM-053 | pending | RM-051, RM-052 | Port browser tab API, screenshots/AX, Playwright-compatible locators, DOM CUA, dialogs, downloads, history, tracing and recording. | Gate: complete browser/features/Chromium E2E catalog passes. |
| RM-060 | pending | RM-013, RM-037 | Build production GPUI menu, settings, activity/feedback, stop/pause controls, cursors and sounds. | Gate: interface/activity/agent-desk suites and visual artifacts pass. |
| RM-061 | pending | RM-013, RM-025 | Port onboarding, permission status, restart handling and setup scenes without host prompts during tests. | Gate: permissions/setup preview and restart E2Es pass. |
| RM-062 | pending | RM-071 | Build `mcu-cli` doctor, diagnostics manifest, installers, direct worker commands and repair flows. | Gate: CLI/distribution E2Es and safe diagnostics artifact pass. |
| RM-063 | pending | RM-014, RM-061, RM-062 | Finalize signing, bundle/helper placement, entitlements, update/install/uninstall and permission-preserving upgrades. | Gate: clean-VM distribution and upgrade/rollback evidence. |
| RM-071 | pending | RM-010, RM-011 | Finish cross-process correlation, rotation/retention ownership, dropped-event accounting, crash terminal records and privacy-safe diagnostic summaries. | Gate: telemetry failure/crash/rotation E2E artifact. |
| RM-072 | pending | RM-080, RM-071 | Measure and meet build, startup, gateway overhead, idle CPU/wakeups, memory attribution and telemetry-overhead gates against the frozen baseline. | Gate: repeatable before/after VM performance report. |
| RM-080 | pending | RM-024, RM-025, RM-037–RM-045, RM-050–RM-053 | Publish the production tool catalog and schemas from the Rust MCP server with no compatibility handler for covered tools. | Gate: schema, token-budget, direct MCP and Executor E2Es pass. |
| RM-081 | pending | RM-014, RM-063, RM-080, RM-012 | Switch app, server and gateway production defaults to Rust with an explicit rollback path that cannot replay uncertain work. | Gate: installed product runs Rust by default on a clean VM. |
| RM-082 | pending | RM-081, RM-083 | Delete retired TypeScript/Swift runtime code only after every observable contract has a Rust owner and E2E deletion artifact. | Gate: distributable contains no runtime Node/Bun/Swift dependency. |
| RM-083 | pending | RM-081 | Run all configured build/check/format gates and every E2E suite on the exact cutover commit, including clean install and rollback. | Gate: one complete immutable VM artifact set. |
| RM-084 | pending | RM-082, RM-071 | Simplify the benchmark runner around Rust trace taxonomy and shorten product/runner/infrastructure triage. | Gate: smoke round produces correlated phase breakdowns. |
| RM-085 | pending | RM-084, RM-072 | Resume smoke/full benchmark rounds, fix measured regressions and update the dashboard until scores and iteration latency stop improving. | Gate: final comparison, clean lab shutdown and key revocation. |

## Next task order

The immediate path is the `RM-038` focus/foreground split, which unlocks `RM-040C` and `RM-041`.
Typed text remains gated on settled reads through `RM-039` → `RM-040D`; pointer work continues
`RM-041` → `RM-042`. After physical input is safe, advance native parity (`RM-024`, `RM-025`,
`RM-043`–`RM-045`), then JavaScript/browser (`RM-050`–`RM-053`), production app/CLI
(`RM-060`–`RM-063`), cutover/retirement (`RM-080`–`RM-083`), and benchmark cleanup
(`RM-084`, `RM-085`). Observability tasks `RM-071` and `RM-072` travel with those phases rather
than waiting until the end.
