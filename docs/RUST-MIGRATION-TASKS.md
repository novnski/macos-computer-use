# Rust migration task tracker

Updated: 2026-10-19. Branch of record: `main`. This is the canonical resume point for the Rust
migration governed by [RUST-MIGRATION.md](RUST-MIGRATION.md). Evidence details live in
[`docs/rust-migration/`](rust-migration/); this file owns work status and ordering.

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

No task is partially implemented. `RM-037B` and parent `RM-037` are complete; all 18 Rust VM suites
passed and the test VM is stopped. The next task is `RM-038`: port foreground policy, idle
authorization, focus guard, activation rollback and foreground leases. Split it before coding into
background self-activation guard, foreground policy/idle gate, and lease/restore checkpoints.

`RM-040B2` remains pending on that transport for cancellation/disconnect/shutdown propagation.

The preceding `RM-037` investigation found an architectural dependency: operator Pause/Stop and
per-task app ownership are app-owned, cross-session state. They must follow the app-owned engine IPC
task `RM-015`; the probe must not gain a caller-writable control backdoor.

Prior key evidence for `RM-040B1`:
full matrix `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T19-14-59-150Z/summary.json`;
post-split foundation/key `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T19-22-28-118Z/summary.json`.
Latest complete evidence for `RM-015A`:
focused `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T19-37-29-578Z/summary.json`;
full matrix `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T19-38-47-522Z/summary.json`;
final focused `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T19-45-49-346Z/summary.json`.
Latest complete evidence for `RM-015B`:
headed `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T19-55-28-153Z/summary.json`;
final lifecycle set `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T19-56-48-128Z/summary.json`.
Latest complete evidence for `RM-015C1`:
focused `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T20-06-20-409Z/summary.json`;
full matrix `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T20-07-42-395Z/summary.json`.
Latest complete evidence for `RM-015C2A`:
focused `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T20-18-55-083Z/summary.json`;
full matrix `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T20-20-09-440Z/summary.json`.
Latest complete evidence for `RM-015C2B`:
full matrix `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T20-55-21-841Z/summary.json`;
final split layout `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T21-02-42-505Z/summary.json`.
Latest complete evidence for `RM-015C3`:
connected mode `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T21-09-41-580Z/summary.json`;
full matrix `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T21-11-01-418Z/summary.json`.
Latest complete evidence for `RM-037A`:
focused `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T21-22-07-201Z/summary.json`;
full matrix `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T21-23-23-812Z/summary.json`.
Latest complete evidence for `RM-037B`:
focused `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T21-35-15-771Z/summary.json`;
full matrix `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T21-36-32-002Z/summary.json`.

## Tasks

| ID | Status | Depends on | Work and completion gate | Evidence / commit |
|---|---|---|---|---|
| RM-000 | complete | — | Establish this canonical task tracker, status contract and resume protocol. | This file. |
| RM-001 | complete | — | Record target architecture, failure modes, privacy, deletion and performance gates before implementation. | `docs/RUST-MIGRATION.md`; `22c0c91`. |
| RM-010 | complete | RM-001 | Create Cargo workspace, typed protocol, bounded local telemetry, guarded Rust MCP probe and build integration; strict Rust checks and VM foundation pass. | `22c0c91`; `rust-foundation`. |
| RM-011 | complete | RM-010 | Implement the Rust per-session gateway broker with isolation, serialization, cancellation, crash recovery and idle expiry while explicitly tracing the legacy child as compatibility fallback. | `22c0c91`; `gateway-rust` artifact in `phase-1-foundation.md`. |
| RM-012 | pending | RM-080, RM-063 | Make the Rust gateway the production installer/CLI default, prove direct-client compatibility, then delete the TypeScript gateway. | Gate: production gateway/distribution E2E with no `gateway.js` child. |
| RM-013 | complete | RM-010 | Launch a standalone GPUI app without LUNA dependencies; prove OCR-visible UI, permission readback, idle lifecycle and clean exit in the VM. | `07fae25`; `rust-app`. |
| RM-014 | pending | RM-060, RM-061, RM-063 | Replace the production Swift menu-bar/settings/setup shell with GPUI and the embedded Rust engine. | Gate: signed production identity launches and all interface/setup E2Es pass. |
| RM-015 | complete | RM-015A, RM-015B, RM-015C | Make the GPUI app the single engine owner and expose typed engine requests over its private Unix socket; let the Rust MCP server connect without duplicating engine state. | Connected/full matrix `2026-10-19T21-11-01-418Z`. |
| RM-015A | complete | RM-010, RM-013 | Add typed bounded framing, private app-hosted Unix socket and remote engine client behind the existing `EngineService` contract. | Full matrix `2026-10-19T19-38-47-522Z`; final focused `2026-10-19T19-45-49-346Z`. |
| RM-015B | complete | RM-015A | Run the engine host throughout the real GPUI app lifecycle and stop/clean it on app quit without blocking the UI executor. | Headed `rust-app`; final lifecycle set `2026-10-19T19-56-48-128Z`. |
| RM-015C | complete | RM-015C1, RM-015C2, RM-015C3 | Require the app-owned engine for connected production servers and propagate deadlines, cancellation, disconnect and shutdown without replay. | Connected/full matrix `2026-10-19T21-11-01-418Z`. |
| RM-015C1 | complete | RM-015B, RM-040B1 | Add request budgets and host-shutdown cancellation controls with pre/post-dispatch outcome separation and bounded cleanup wait. | `rust-engine-deadline`; full matrix `2026-10-19T20-07-42-395Z`. |
| RM-015C2 | complete | RM-015C2A, RM-015C2B | Extract MCP cancellation tokens and send correlated cancel frames on request cancellation or disconnect. | 17-suite matrix `2026-10-19T20-55-21-841Z`. |
| RM-015C2A | complete | RM-015C1 | Propagate MCP cancellation for running physical-key calls through a correlated cancel frame and terminal app reply. | `rust-engine-deadline`; full matrix `2026-10-19T20-20-09-440Z`. |
| RM-015C2B | complete | RM-015C2A | Apply the cancellation helper to every remote tool and server disconnect path, including safe reads and nonphysical mutations. | `rust-engine-read-cancel`; final split layout `2026-10-19T21-02-42-505Z`. |
| RM-015C3 | complete | RM-015C2 | Require app-owned engine transport for production connected servers; retain embedded engine only behind explicit migration probe/test mode. | `rust-engine-ipc`; full matrix `2026-10-19T21-11-01-418Z`. |
| RM-020 | complete | RM-010 | Implement passive permission, platform, frontmost and running-app discovery with no prompt or activation. | `07fae25`; `rust-foundation`. |
| RM-021 | complete | RM-020 | Implement bounded multi-window AX traversal, geometry validation and native-fixture observation proof. | `e1cd068`, `8f57d34`, `61e76cb`; `rust-observe`. |
| RM-022 | complete | RM-021 | Add bounded scalar values, secure-field leaf handling and evidence that secrets never enter artifacts or telemetry. | `bada844`; `rust-values`. |
| RM-023 | complete | RM-020 | Implement focused-window Quartz capture and MCP image output with metadata-only telemetry. | `26124fc`; `rust-observe` capture artifact. |
| RM-024 | pending | RM-021 | Reach production observation parity: parent links, settable state, adaptive timeout strikes/retries, blockers, compact formatting and stable cross-action element IDs. | Gate: production `macos_observe` contract and token budgets pass on Rust. |
| RM-025 | pending | RM-023, RM-035 | Replace proof capture with production capture parity: ScreenCaptureKit, first-capture confirmation, protected/privacy exclusions, multi-display scale/rotation and video/session paths. | Gate: capture/privacy, OCR, display and recording E2Es pass on Rust. |
| RM-030 | complete | RM-021 | Add bounded, expiring, single-use observation authority with atomic consume and no replay after uncertain dispatch. | `361fe1e`; `rust-press`. |
| RM-031 | complete | RM-030 | Implement guarded AXPress and successor observation/effect return across multiple windows. | `361fe1e`, `41082a2`, `61e76cb`; `rust-press`. |
| RM-032 | complete | RM-030 | Add allowlisted AXIncrement/AXDecrement, action metadata and selected-text range reads. | `8e49619`, `2fe8a04`; `rust-actions`. |
| RM-033 | complete | RM-030, RM-022 | Add guarded set-value, UTF-16 selection and selected-text insertion with secure refusal and content-free telemetry. | `f286be6`, `ef102e9`, `1e4f83c`; text mutation suites. |
| RM-034 | complete | RM-021 | Bound reads by monotonic deadline, per-element timeout and CF identity cycle detection; stop validation when the target is found. | `ffa6feb`; `rust-read-budget`. |
| RM-035 | complete | RM-020 | Port protected-target rules, explicit app blocks, password/finance/developer lists, JetBrains prefix and `LSApplicationCategoryType` fallback. | `5f4bf0a`, `2f38d40`, `91ac353`, `7cb9de9`; policy suites. |
| RM-036 | complete | RM-030 | Add a bounded per-app CGEvent tap on a dedicated run loop; attach generation/quiet status to reads and atomically recheck it before mutation consume. | `rust-intervention`; complete 13-suite matrix in `2026-10-19T18-45-09-526Z`. |
| RM-037 | complete | RM-015, RM-035, RM-036 | Port consent target routing, global Pause/Stop, per-task app ownership and settings/readback without caller-writable escalation. | Operator matrix `2026-10-19T21-36-32-002Z`. |
| RM-037A | complete | RM-015 | Add shared app-owned task/session identity plus global Pause/Stop and per-app stopped-session state with lifecycle cleanup. | `rust-operator-state`; full matrix `2026-10-19T21-23-23-812Z`. |
| RM-037B | complete | RM-037A, RM-035 | Apply worker-self, protected, user-blocked and operator-stop decisions at every production target/checkpoint. | `rust-operator-state`; full matrix `2026-10-19T21-36-32-002Z`. |
| RM-038 | pending | RM-036, RM-037A | Port foreground policy, idle authorization, focus guard, activation rollback and foreground leases. | Gate: focus-guard and lease-video suites preserve the user's app/Space. |
| RM-039 | pending | RM-024, RM-036 | Add settled successor reads, stable effects and observation refresh rules without making uncertain actions replayable. | Gate: native-actions effect/settle cases pass with bounded latency. |
| RM-040 | pending | RM-040A, RM-040B, RM-040C, RM-040D | Complete background/foreground keyboard, chords, holds and typed-text routes. | Gate: all native-actions and Chromium keyboard cases pass. |
| RM-040A | complete | RM-030, RM-036 | Implement one observed background non-modifier key press with secure-focus refusal, atomic intervention/authority check and successor read. | `rust-key`; final foundation/key artifact `2026-10-19T19-00-44-948Z`. |
| RM-040B | pending | RM-040B1, RM-040B2 | Complete modifier chords and held-key cleanup across intervention, target exit, transport cancellation and process failure. | Gate: native fixture proves no stuck modifiers and uncertain actions are never replayed. |
| RM-040B1 | complete | RM-040A | Add validated modifier chords and bounded holds with reverse-order release, intervention checkpoints and target-liveness checks. | Full matrix `2026-10-19T19-14-59-150Z`; final split layout `2026-10-19T19-22-28-118Z`. |
| RM-040B2 | pending | RM-015, RM-040B1 | Propagate cancellation/deadline through typed transport and release held input on client cancellation, disconnect or engine shutdown. | Gate: cancellation/crash E2E artifacts show release and no replay. |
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
| RM-070 | complete | RM-001 | Implement metadata-only JSONL events, trace/span context, benchmark labels, bounded async writer and lifecycle flush for Rust components. | `22c0c91`; telemetry assertions in Rust suites. |
| RM-071 | pending | RM-010, RM-011 | Finish cross-process correlation, rotation/retention ownership, dropped-event accounting, crash terminal records and privacy-safe diagnostic summaries. | Gate: telemetry failure/crash/rotation E2E artifact. |
| RM-072 | pending | RM-080, RM-071 | Measure and meet build, startup, gateway overhead, idle CPU/wakeups, memory attribution and telemetry-overhead gates against the frozen baseline. | Gate: repeatable before/after VM performance report. |
| RM-080 | pending | RM-024, RM-025, RM-037–RM-045, RM-050–RM-053 | Publish the production tool catalog and schemas from the Rust MCP server with no compatibility handler for covered tools. | Gate: schema, token-budget, direct MCP and Executor E2Es pass. |
| RM-081 | pending | RM-014, RM-063, RM-080, RM-012 | Switch app, server and gateway production defaults to Rust with an explicit rollback path that cannot replay uncertain work. | Gate: installed product runs Rust by default on a clean VM. |
| RM-082 | pending | RM-081, RM-083 | Delete retired TypeScript/Swift runtime code only after every observable contract has a Rust owner and E2E deletion artifact. | Gate: distributable contains no runtime Node/Bun/Swift dependency. |
| RM-083 | pending | RM-081 | Run all configured build/check/format gates and every E2E suite on the exact cutover commit, including clean install and rollback. | Gate: one complete immutable VM artifact set. |
| RM-084 | pending | RM-082, RM-071 | Simplify the benchmark runner around Rust trace taxonomy and shorten product/runner/infrastructure triage. | Gate: smoke round produces correlated phase breakdowns. |
| RM-085 | pending | RM-084, RM-072 | Resume smoke/full benchmark rounds, fix measured regressions and update the dashboard until scores and iteration latency stop improving. | Gate: final comparison, clean lab shutdown and key revocation. |

## Next task order

The immediate path is `RM-015` → `RM-037A`, while the typed transport also unlocks `RM-040B2` and the shared
operator/focus work. Foreground keyboard stays gated on `RM-038` through `RM-040C`; typed text stays
gated on settled reads through `RM-040D`. Then continue `RM-041` → `RM-042`. After physical input is safe, advance native parity (`RM-024`, `RM-025`,
`RM-043`–`RM-045`), then JavaScript/browser (`RM-050`–`RM-053`), production app/CLI
(`RM-060`–`RM-063`), cutover/retirement (`RM-080`–`RM-083`), and benchmark cleanup
(`RM-084`, `RM-085`). Observability tasks `RM-071` and `RM-072` travel with those phases rather
than waiting until the end.
