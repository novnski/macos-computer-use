# Rust migration task tracker

Updated: 2026-11-06. Execution happens on `main` with one owner and one VM, `mcu-macos-27`. This is the canonical resume point for the Rust
migration governed by [RUST-MIGRATION.md](RUST-MIGRATION.md). Evidence details live in
[`docs/rust-migration/`](rust-migration/); this file owns active/pending work and ordering. Completed
rows are append-only in the [completion ledger](rust-migration/completed-tasks.md).

## Status contract

- `pending`: scoped but not currently active. Partial implementation/evidence is named explicitly;
  it does not establish production parity. The row names the dependency and completion gate.
- `in_progress`: the task currently being worked on, with an explicit next validation step.
- `blocked`: work cannot advance without a named external condition. A hard problem is not a block.
- `complete`: implementation, required host checks, VM E2E artifact, documentation and the task's
  commit are all present. A proof-of-concept can complete its own task without completing a later
  production-cutover task.

Every implementation commit updates this tracker in the same commit. Completed tasks are never
silently reopened: add a follow-up task or change the status with a written reason. Push, merge
and publication require their own authorization. E2E suites run only in the SSD-backed macOS 27
Tart VM.

## Current state (2026-11-06)

**Scope decision.** The user narrowed the work to macOS 27 on Apple Silicon to reach a stable
build sooner. Development, E2E tests and benchmarks all use the one `mcu-macos-27` VM. Other
macOS versions and Intel are deferred until the user asks for them. See
[the VM guide](features/reusable-vm.md).

**Where the plan stands.** Follow the [execution plan](SIMPLICITY-FIRST-EXECUTION-PLAN.md) and
[release gates](SIMPLICITY-FIRST-RELEASE-GATES.md). Wave 1 is unfinished, and Wave 2 (C2 capture
artifacts, C3 native search projection, C5 complete packaging) has not started. Nothing here is
release acceptance. No paid benchmark spend is recorded.

**Latest evidence.** 24 of 45 Wave 1 suites pass on macOS 27 with the current working tree. This
combines the full run with the targeted rerun that fixed `rust-system-lifecycle`.

| Run | Result | Results under `/Volumes/iulianT7/mcu-vm/mcu-macos-27/out/` |
| --- | --- | --- |
| Run 5, 2026-11-01, 44 suites | 16 passed | `2026-11-01T22-25-44-578Z` |
| Fresh baseline, 2026-11-06, 45 suites | 21 passed | `2026-11-06T12-46-53-154Z` |
| With the fixes below, 45 suites | 23 passed | `2026-11-06T13-52-00-867Z` |
| Targeted rerun, 7 suites | `rust-system-lifecycle` passes; 5 of 7 pass | `2026-11-06T14-17-29-154Z` |

**Fixed 2026-11-06.** None of these weaken a safety check, and each is covered by the suites named.

- App list: a background process owned by another user no longer fails the whole list. Regular,
  accessory, system UI, same-user and possibly matching installed apps still fail closed.
- Screenshots: `kAXErrorFailure` on the subrole of a known non-editable control, such as a Calculator
  button, no longer refuses the image. Text-entry and unknown roles still refuse (`perception`).
- Window list: an exact window number now matches regardless of the 2 pt compositor border on macOS
  27, and the row limit no longer hides other windows (`perception`, `rust-perception`).
- `macos_permissions` reports the stable `foregroundPolicy` fields again, which the benchmark
  readiness check needs (`documentation`, benchmark smoke).
- Long socket paths moved to the shared short-path helper (`rust-late-ax-negatives`,
  `rust-system-lifecycle`).

**Remaining Wave 1 failures,** from `2026-11-06T13-52-00-867Z`:

| Suite | First error |
| --- | --- |
| `native` | `stale_observation`: observation ID not known to this session |
| `perception-fingerprint` | `capture_privacy_incomplete` where the test expects `observation_changed` |
| `rust-perception` | `observation_changed` while pairing native pixels |
| `batch` (10 cases) | First case: stale refusal does not name the batch's replacement observation |
| `workflows` (2 cases) | First case: OCR replay ends in `observation_incomplete` |
| `native-actions` | 123/126: hover popup text, sheet capture, JS successor handling |
| `ax-actions` | 76/78 |
| `rust-browser-api` | `clear files` cell: delivery unverified |
| `rust-pointer-foreground`, `rust-key-window-lease` | Lease and policy results, including `hardware_generation_changed`; do not relax or rebase the guard from correlation |
| `rust-retained-contracts` | `element_changed`; passed in one targeted run, so check for test-order dependence |
| `system-ui` (2 cases) | App inventory: `getApp` with the returned PID |
| `rust-native-batch-transport` | See its `result.json` |
| `rust-dock-role-policy` | `AXDockItem` target exposes no `AXPress` action |
| `rust-structured-actions`, `rust-native-compatibility` | Assertions at `rust-structured-actions.ts:318` and `rust-native-rich-paste.ts:253` |
| `rust-saved-workflows` | `tool not found` (-32602) |
| `rust-successor-faults` | Intermittent `first_fail: recovery observation`; same failure in Run 5 |
| `rust-ax-primitives` | Vertical scroll geometry does not match the actual viewport |
| `rust-workflows` | Assertion at `rust-workflows.ts:264` |
| `inventory-identity-census` | Reports `incomplete`; the `EPERM` cause still needs confirming |

**Other open items:**

- C4: deterministic in-flight pre-dispatch Stop ordering and the native AX setter count are separate unproven obligations.
- C5: manifest and package-only install, upgrade and rollback are Wave 2.
- Publication authority exists only as drafts in the checkpoint archive: atomic paired publication, alias disposition, per-cell provenance and fencing, system-authority cleanup, reset and cancellation ordering, concurrent recovery. Earlier sequential-ACK drafts have blocking review findings.
- Opt-in tooltip OCR is an unfinished proposal.
- Fixture-gated capture and pairing diagnostics remain in source. Remove or deliberately keep them before distribution.

Older proposals and handoffs are preserved in the checkpoint archive. They include superseded and
blocked drafts, so review each one before applying it. The parallel chats, owners and
`codex/simplicity-first-wave1` branch described in older documents no longer exist.

## Historical paused integration checkpoint (2026-11-01)

The user requested a pause and a commit of all current work. Integrated changes and all
worker WIP are saved locally; the migration is unfinished. The latest focused macOS 27 gate
failed all five suites overall, and later fixes have not been rerun in a VM. All VMs are stopped.
See the [pause checkpoint](rust-migration/paused-checkpoint-2026-11-01.md) and its branch
snapshot for exact evidence, accepted scope and remaining work. The user resumed the first
simplicity-first coding wave above; this historical checkpoint does not describe current execution.

## Prior coding checkpoint (2026-10-31)

`RM-090` is the active work package on `codex/rust-workflow-consolidation` in the SSD checkout.
The user authorized VM verification after the coding checkpoint. The pre-refactor candidate
passed all 22 selected macOS 27 suites on 2026-10-31; the file-split follow-up must revalidate
the same coverage before its checkpoint commit. The combined
[consolidation plan](rust-migration/consolidation-plan.md) includes Rust completion, selective
agent-desktop adoption and development/test/benchmark workflow improvements.

The candidate adds reusable host preparation, single-session benchmark-family batching under
one aggregate cap, Rust JavaScript app/action bindings, bounded PNG image output, opt-in input
contention waiting and a Node-free Rust gateway session backend. Direct tools and bindings
share the engine-call boundary. Snapshot-qualified refs and explicit re-observation adopt
the useful agent-desktop workflow without another engine. Production defaults are unchanged.
The candidate also adds app-paired browser policy, strict locator subsets, scoped downloads,
keyboard/clipboard/history access, native drag/context-menu/wait adapters, and Rust settings,
menu-bar controls, session cursors/shadows and bounded activity history. Exact scope and remaining
API/UI parity gaps are in the [binding and UI checkpoint](features/rust-javascript.md). The
implementation status does not satisfy RM-052/RM-053/RM-060 acceptance until the VM gates pass.
The selected gate passed at
`/Volumes/iulianT7/mcu-vm/mcu-macos-27/out/2026-10-31T19-06-10-254Z/summary.json`.
Its source digest is `4afcce75a62a8ab2d61c62522a62e2ba8f7a21bdfa02feb977da75d09c23d44b`.
Workflow guards/preparation, cancellation generations, trace flushing, UI readback/shutdown,
capture geometry, inline hit testing and 16 MiB transfer handling were fixed and rerun.
This is selected coverage, not full API parity or production cutover.
Next verification includes `workflow-prepared`, `workflow-benchmark`, `rust-js`, `rust-engine-ipc`,
`rust-js-native-cancel`, `rust-js-images`, `rust-js-app`, `gateway-rust`, `rust-engine-read-cancel`
and `rust-engine-deadline`, plus `rust-browser-api`, `rust-browser-extension`,
`rust-browser-transport`, `rust-app`, `rust-presentation`, `rust-menus` and `rust-system-lifecycle`, followed by the
applicable ordinary matrix before production selection. No historical pass covers these edits.

RM-050 now depends on implementation prerequisites rather than production publication (RM-080).
RM-014 prepares the production app candidate before packaging acceptance (RM-063); actual default
selection remains RM-081. These changes remove the two circular prerequisites without weakening
the distribution, compatibility or deletion gates. Completed Rust work is retained.

## Prior capture checkpoint

Historical capture, input, workflow, telemetry and JavaScript integration details are in
[prior checkpoints](rust-migration/prior-checkpoints.md). Their evidence is preserved;
they do not certify later source changes.

## Tasks

| ID | Status | Depends on | Work and completion gate | Evidence / commit |
|---|---|---|---|---|
| RM-012 | pending | RM-080, RM-063 | Make the Rust gateway the production installer/CLI default, prove direct-client compatibility, then delete the TypeScript gateway. | Gate: production gateway/distribution E2E with no `gateway.js` child. |
| RM-014 | pending | RM-060, RM-061, RM-062 | Prepare the production GPUI app candidate with the embedded Rust engine; packaging acceptance is RM-063 and default selection is RM-081. | Gate: signed candidate identity launches and all interface/setup E2Es pass. |
| RM-025 | pending | RM-025A, RM-025B | Replace proof capture with production capture parity: ScreenCaptureKit, first-capture confirmation, protected/privacy exclusions, multi-display scale/rotation and video/session paths. | `RM-025A` complete; `RM-025B` owns remaining display/video/session and performance gates. |
| RM-025A | complete | RM-023, RM-035 | Exact still-window ScreenCaptureKit pixels with privacy exclusions, secure-region masking, geometry/alpha/off-display validation, cancellation caller recovery and no replay. | `f21a897`–`fa67c46`; five-suite VM pass `2026-10-21T09-01-11-923Z`; exact-source focused pass `09-06-06-109Z`. |
| RM-025B | pending | RM-025A | Port whole-display and video/session capture, first-confirmation handling, physical multi-display scale/rotation and alternating performance evidence. | [Integrated checkpoint](features/rust-capture-integration.md) through `d585e98`; functional and alternating performance gates pass; physical multi-display/rotation is out of release scope per the execution plan (was blocked) on stock Tart. Sampled 1–5 fps recording does not establish continuous-stream or session activity parity. |
| RM-040 | pending | RM-040A, RM-040B, RM-040C, RM-040D | Complete background/foreground keyboard, chords, holds and typed-text routes. | Gate: all native-actions and Chromium keyboard cases pass. |
| RM-040D | complete | RM-040D1, RM-040D2, RM-040D3 | Add typed-text routing, substitutions policy, line semantics and readback without logging text. | D1-D3 integrated gate `2026-10-21T07-31-27-744Z`; final D3 HEAD `4b0d424`. |
| RM-040D2 | complete | RM-040D1, RM-040C | Observed foreground/key delivery, one-line Return/Tab and multiline semantics, focus settlement and Chromium safe background value/foreground trusted-key routes. | [D2 contract/evidence](features/rust-type-text-d2.md); `5ea830e`; focused 23/23; touched regression plus final D1 pass; exact matrix 38/39 with pre-action fixture exception and isolated read-budget pass. |
| RM-040D3 | complete | RM-040D2 | App-domain substitution suspension with independent crash owner, journal recovery, exact conditional restoration and substitution readback. | Focused 26/26 `2026-10-21T07-22-56-912Z`; integrated parent gate `07-31-27-744Z`; `0ac5ca7`–`4b0d424`. |
| RM-043 | pending | RM-039, RM-040, RM-042 | Port batch, waits and workflows with per-step authority, cancellation, deadlines and repeatable artifacts. | [Rust native workflows](features/rust-native-workflows.md); `662af61`–`30f50c7`; canonical VM gate `2026-10-21T10-18-58-693Z`; split 36-suite regression recorded above.. Reopened 2026-11-06: the `batch`, `workflows`, `rust-workflows` and `rust-saved-workflows` suites failed in Run 5 on later source. |
| RM-044 | pending | RM-024, RM-037 | Port broader AX/system operations: menus, structured actions, system UI, app lifecycle, topology and blocker reads. | [Menu/lifecycle subset](features/rust-rm044-integration.md) integrated through `313e87d`; native domain gates pass. Full production schemas and remaining surfaces stay open. |
| RM-045 | pending | RM-025, RM-044 | Port OCR, marks, visual targeting and perception-budget behavior. | Gate: OCR/marks suites pass without focus or privacy regressions. |
| RM-050 | pending | RM-010, RM-015 | Complete `mcu-js` and native bindings: persistent state, promises, compatibility, output and cancellation. Browser operations integrate through RM-051–RM-053; production publication follows in RM-080. | [Integrated checkpoint](features/rust-javascript.md) through `a6786dc`; app/action/PNG candidate in RM-090 awaits VM evidence. Full API/format and production parity stay open. |
| RM-051 | complete | RM-050 | Build Rust native messaging, tab ownership and CDP transport with profile isolation and cleanup. | [Integrated VM evidence](features/rust-browser-transport.md): framed transport, real Chrome/extension/Rust host, legacy browser-host and core regressions pass. |
| RM-052 | pending | RM-051, RM-035 | Port blocked-site normalization, policy refresh and mutation refusal into the Rust browser path. | Gate: browser blocked-site cases pass with the TypeScript host absent. |
| RM-053 | pending | RM-051, RM-052 | Port browser tab API, screenshots/AX, Playwright-compatible locators, DOM CUA, dialogs, downloads, history, tracing and recording. | Gate: complete browser/features/Chromium E2E catalog passes. |
| RM-060 | pending | RM-013, RM-037 | Build production GPUI menu, settings, activity/feedback, stop/pause controls, cursors and sounds. | Gate: interface/activity/agent-desk suites and visual artifacts pass. |
| RM-061 | pending | RM-013, RM-025 | Port onboarding, permission status, restart handling and setup scenes without host prompts during tests. | Gate: permissions/setup preview and restart E2Es pass. |
| RM-062 | pending | RM-071 | Build `mcu-cli` doctor, diagnostics manifest, installers, direct worker commands and repair flows. | Gate: CLI/distribution E2Es and safe diagnostics artifact pass. |
| RM-063 | pending | RM-014, RM-061, RM-062 | Finalize signing, bundle/helper placement, entitlements, update/install/uninstall and permission-preserving upgrades. | Gate: clean-VM distribution and upgrade/rollback evidence. |
| RM-071 | complete | RM-010, RM-011 | Finish cross-process correlation, rotation/retention ownership, dropped-event accounting, crash terminal records and privacy-safe diagnostic summaries. | [Rust telemetry](features/rust-telemetry.md); `db2b4f2`; focused VM pass `2026-10-21T17-25-40-560Z`; exact-final 13-suite regression `17-26-59-224Z`. |
| RM-072 | pending | RM-080, RM-071 | Measure and meet build, startup, gateway overhead, idle CPU/wakeups, memory attribution and telemetry-overhead gates against the frozen baseline. | Gate: repeatable before/after VM performance report. |
| RM-080 | pending | RM-024, RM-025, RM-037–RM-045, RM-050–RM-053 | Publish the production tool catalog and schemas from the Rust MCP server with no compatibility handler for covered tools. | Gate: schema, token-budget, direct MCP and Executor E2Es pass. |
| RM-081 | pending | RM-014, RM-063, RM-080, RM-012 | Switch app, server and gateway production defaults to Rust with an explicit rollback path that cannot replay uncertain work. | Gate: installed product runs Rust by default on a clean VM. |
| RM-082 | pending | RM-081, RM-083 | Delete retired TypeScript/Swift runtime code only after every observable contract has a Rust owner and E2E deletion artifact. | Gate: distributable contains no runtime Node/Bun/Swift dependency. |
| RM-083 | pending | RM-081 | Run all configured build/check/format gates and every E2E suite on the exact cutover commit, including clean install and rollback. | Gate: one complete immutable VM artifact set. |
| RM-084 | pending | RM-082, RM-071 | Simplify the benchmark runner around Rust trace taxonomy and shorten product/runner/infrastructure triage. | Gate: smoke round produces correlated phase breakdowns. |
| RM-085 | pending | RM-084, RM-072 | Run the bounded benchmark comparison on macOS 27 within the $25 authorization, fix measured regressions and update the dashboard. | Gate: reconciled spend ledger, final comparison and clean VM shutdown. Do not revoke a shared key. |
| RM-090 | pending | RM-015, RM-071 | Implement preparation reuse, capped benchmark batching, Rust JS native app/actions/images, bounded input waiting and the Rust gateway session backend; retain the consolidated gap/adoption plan. | Host checks/build now; VM E2E evidence resumes with the Wave 1 baseline. No production cutover or legacy deletion. |

## Next task order

1. Fix the remaining Wave 1 failures listed above, rerunning the full 45 suites to catch regressions.
2. Add the Xcode task exclusion or restore Xcode before the first paid benchmark.
3. Finish the publication authority work, then remove or keep the temporary diagnostics.
4. Start Wave 2: C2 capture artifacts, C3 native search projection, C5 complete packaging.
5. Complete remaining features: `RM-025`, `RM-044`, `RM-045`, `RM-050`–`RM-053`, `RM-060`–`RM-063`.
6. Cut over and retire: `RM-080`–`RM-083`, `RM-012`, `RM-014`. Then performance and benchmarks:
   `RM-072`, `RM-084`, `RM-085`.
