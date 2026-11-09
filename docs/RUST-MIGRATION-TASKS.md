# Rust migration task tracker

Updated: 2026-11-09. Task branches share `mcu-macos-27`. This tracker owns active work and ordering
under [RUST-MIGRATION.md](RUST-MIGRATION.md). Evidence lives in [docs/rust-migration/](rust-migration/).
Completed rows are append-only in the [completion ledger](rust-migration/completed-tasks.md).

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

**Scope (2026-11-10):** compact 1.0. Parked and deleted work: [cut list](CUT-LIST-DRAFT.md).

## Completion round (2026-11-09)

Stopped at the user's request on `codex/finish-waves-2026-11-09`, based on `b1fdd8df`.
Candidate `8b81dcb2c5669ae2`: 11 passed, 5 failed of 16; export verified, VM stopped.
[Remaining work and frozen drafts](rust-migration/remaining-2026-11-09.md) is the resume point;
[earlier evidence](rust-migration/integration-2026-11-09.md) preserves prior failures and decisions.
C3, the rebuilt baseline, main C2/CLI, marks and real launch-wait expiry have focused passes.
Agent Desk is excluded. Covered Chromium left-click refusal is approved but not yet integrated.
C2 production, retirement, full acceptance, performance and release remain open. Paid spend is $0.

## Prior verified state (2026-11-08)

**Scope.** macOS 27 on Apple Silicon only, with one VM, `mcu-macos-27` (user decision, 2026-11-06; see
[the VM guide](features/reusable-vm.md)). Follow the [execution plan](SIMPLICITY-FIRST-EXECUTION-PLAN.md)
and [release gates](SIMPLICITY-FIRST-RELEASE-GATES.md). Nothing here is release acceptance, and no paid
benchmark spend is recorded.

**What landed.** The ten work streams delegated on 2026-11-07 (W1–W10) are finished. They merged as
PRs #11–#34, together with follow-ups and coordinator fixes. The user was away and delegated every
decision to the coordinator. The [2026-11-08 integration checkpoint](rust-migration/integration-2026-11-08.md)
lists every PR, every decision with its reason, and the incidents. The 2026-11-07 state is in the
[2026-11-07 checkpoint](rust-migration/integration-2026-11-07.md).

**Full matrix on `main`.**

| Run | Commit | Result | Results under `~/Library/Caches/mcu-vm/mcu-macos-27/out/` |
| --- | --- | --- | --- |
| Before the T-task PRs | `3e40e77b` | 74/126 | `2026-11-07T03-37-56-916Z` |
| After the T-task PRs | `03d70475` | 86/132 | `2026-11-07T21-33-45-846Z` |
| After W1–W10 | `b7004bb0` | 113/132 | `2026-11-08T12-20-04-427Z` |
| After the integration fixes and #32 | `c53a6a70` | 115/133 | `2026-11-08T15-04-43-335Z` |

PR #32 (engine-loss exit) was reverted after the last run (#35). It treated the socket peer as the
engine owner, so suites with a fault-injection proxy between the server and the engine saw the server
exit with "Connection closed". On `c53a6a70` that failed `batch`, `ax-actions`,
`rust-publication-authority` and `rust-native-batch-transport`. On the revert (`8158f5f5`, session
`2026-11-08T16-15-03-537Z`), those four pass, along with `rust-distribution` and `native-actions`.

**Failing suites and the next step for each.**

| Suite | State | Next step |
| --- | --- | --- |
| `universal` | Blocked by the macOS 27 scope decision | None until universal builds are in scope |
| `lease-video` | 67 passed, 0 failed, 1 blocked (per-app Stop menu helper) | Port the per-app Stop menu helper |
| `agent-desk`, `agent-desk-crash`, `rust-desktop-surfaces` | Only the strict "no user / non-target window moved" checks fail | Compare on real hardware before deciding whether these are VM effects. The checks stay strict |
| `marks-electron`, `marks` | `no_text_focus` typing into a background Electron field; `marks` also has the lookalike pop-up check | Decide the background Chromium/Electron typing route in the type_text focus check |
| `native-daemon` | Phase 4: a screenshot of an off-Space window is refused `window_not_found` | Capture selection must keep other-Space windows eligible (`rust-capture.md`) |
| `coherence` | Phases 1–2 pass. Phase 3: after a failed JS capture, coordinates are refused `observation_required` instead of the documented `screenshot_required` | Invalidate image authority unconditionally on a failed capture; report `screenshot_required` for coordinates |
| `topology` | The activated front fixture stays under other windows in the headless VM | Decided: `macos_activate_app` brings the app's windows forward. Implement it, for example with the `NSWorkspace.openApplication` path |
| `blockers` | 90 passed, 1 failed: typing into the remote Go to Folder sheet ends `type_text_outcome_unknown` | Fix the type_text focus check for remote sheet content |
| `perception-fingerprint` | PR #31's settle-and-retry absorbs the fixture's single value switch | Add a fixture mode whose value keeps changing, so the refusal and failed-pair gate rounds are exercised again |
| `rust-distribution` | Passes on its own; in full runs a leftover 18×27 UserNotificationCenter window trips the strict prompt watch | Find which earlier suite raises it, or clear notification state before the suite. The watch stays strict |
| `native-actions` | One case: a system alert left by the failed `rust-distribution` covered the hover target | Follows from `rust-distribution` |

**Open items not tied to a failing suite.**

- Engine-loss exit for a connected `mcu mcp` (decided; #32 reverted). Bind to the engine owner that the
  engine reports over the socket, which a proxy passes through, instead of the socket peer. Validate with
  `rust-publication-authority`, `ax-actions`, `batch` and `rust-native-batch-transport`.
- The headless engine host's frontmost app (also reverted with #32). Use the window server's front
  process instead of the main run loop, so leases keep working.
- Paired capture of a truncated tree can refuse `observation_changed` when row order flaps at the 500-row
  boundary. Accepting a stable prefix needs a store-level trim of authority to that prefix.
- `chromium-input`'s ⌘-click link raise is recorded, not asserted. A background ⌘-click should not raise
  Chrome.
- Correct the `macos_move` description at RM-080.
- Wave 2: C2 capture artifacts and C3 native search projection have not started.
- Initialize the benchmark spend ledger before any paid run.
- The FIFO VM queue at `~/Library/Caches/mcu-vm/queue/` is coordinator convention, not versioned
  tooling. Fold it into `bun run vm` if parallel threads continue.

Older proposals and handoffs are preserved in the checkpoint archive. They include superseded and
blocked drafts, so review each one before applying it.

## Earlier checkpoints

See [the checkpoint history](RUST-MIGRATION-HISTORY.md).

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
| RM-043 | complete | RM-039, RM-040, RM-042 | Port batch, waits and workflows with per-step authority, cancellation, deadlines and repeatable artifacts. | [Rust native workflows](features/rust-native-workflows.md); `662af61`–`30f50c7`; canonical VM gate `2026-10-21T10-18-58-693Z`; split 36-suite regression recorded above.. Reopened 2026-11-06: the `batch`, `workflows`, `rust-workflows` and `rust-saved-workflows` suites failed in Run 5 on later source. 2026-11-07: wait result contract ported (PR #9). The integrated run passes `batch`, `rust-workflows` and `rust-saved-workflows`; `waits` (3 cases) and `workflows` (replay diverges at step 6) fail (W3). 2026-11-08: complete. `waits` (30/0/1, case 27 blocked on the status item), `workflows`, `rust-workflows` and `rust-saved-workflows` pass in the full matrix on `c53a6a70`. `batch` 49/49 passes on `8158f5f5` (PRs #19, #29). |
| RM-044 | pending | RM-024, RM-037 | Port broader AX/system operations: menus, structured actions, system UI, app lifecycle, topology and blocker reads. | [Menu/lifecycle subset](features/rust-rm044-integration.md) integrated through `313e87d`; native domain gates pass. Full production schemas and remaining surfaces stay open. |
| RM-045 | pending | RM-025, RM-044 | Port OCR, marks, visual targeting and perception-budget behavior. | Gate: OCR/marks suites pass without focus or privacy regressions. 2026-11-07: refusal, quality and text contracts ported (PR #8). The integrated run passes `ocr` and `perception-fingerprint`; `marks` (`agent_desk_owned_by_another_engine`) and `marks-electron` (`window_move_refused`) fail (W2). 2026-11-08: `ocr` and `perception` pass in the full matrix. `marks` and `marks-electron` remain open: background Electron typing and the lookalike pop-up check. |
| RM-050 | pending | RM-010, RM-015 | Complete `mcu-js` and native bindings: persistent state, promises, compatibility, output and cancellation. Browser operations integrate through RM-051–RM-053; production publication follows in RM-080. | [Integrated checkpoint](features/rust-javascript.md) through `a6786dc`; app/action/PNG candidate in RM-090 awaits VM evidence. Full API/format and production parity stay open. |
| RM-051 | complete | RM-050 | Build Rust native messaging, tab ownership and CDP transport with profile isolation and cleanup. | [Integrated VM evidence](features/rust-browser-transport.md): framed transport, real Chrome/extension/Rust host, legacy browser-host and core regressions pass. |
| RM-052 | complete | RM-051, RM-035 | Port blocked-site normalization, policy refresh and mutation refusal into the Rust browser path. | PR #2: `rust-blocked-sites` with the TypeScript host absent (`03db46b7`); redirect refusal `eee68115`, run `2026-11-07T11-11-36-282Z`; integrated pass `2026-11-07T21-32-11-867Z`. Frame-scoped `goto` redirects and new tabs opened on a redirecting URL stay untested (W6). |
| RM-053 | complete | RM-051, RM-052 | Port browser tab API, screenshots/AX, Playwright-compatible locators, DOM CUA, dialogs, downloads, history, tracing and recording. | Gate: complete browser/features/Chromium E2E catalog passes. 2026-11-07: PR #7 closed the documented gaps (getForUrl, snapshots, dom_cua, handles, redirects, emulation, injected content). Still open: strict `elementHandle`, native-click `dialog_pending`, same-tab `download_busy`, later parity cells and unported Playwright members. The integrated run fails `rust-browser-api` (regressed), `transfers` and `chromium-input` (W6). 2026-11-08: complete. Every browser suite passes in the full matrix on `c53a6a70`: `rust-browser-api`, `rust-browser-extension`, `rust-browser-transport`, `rust-browser-resource-lifecycle`, `chromium-input`, `transfers`, `rust-blocked-sites`, and `retained-contracts` with 0 pending (PRs #20, #21). Unported Playwright members stay documented in `BROWSER-API.md`. |
| RM-060 | pending | RM-013, RM-037 | Build production GPUI menu, settings, activity/feedback, stop/pause controls, cursors and sounds. | Gate: interface/activity/agent-desk suites and visual artifacts pass. 2026-11-07: menu, settings, activity, Stop and Pause, cursors and sounds are covered by `rust-operator-ui` (PR #4). The integrated run passes `interface` and `activity`; `rust-operator-ui` (69/70) and the agent-desk suites fail (W2). 2026-11-08: `rust-operator-ui`, `interface` and `activity` pass. Only the strict agent-desk window-move checks remain, pending a real-hardware comparison (PRs #11, #24). |
| RM-061 | pending | RM-013, RM-025 | Port onboarding, permission status, restart handling and setup scenes without host prompts during tests. | Gate: permissions/setup preview and restart E2Es pass. |
| RM-062 | pending | RM-071 | Build `mcu-cli` doctor, diagnostics manifest, installers, direct worker commands and repair flows. | Gate: CLI/distribution E2Es and safe diagnostics artifact pass. 2026-11-07: doctor, diagnostics manifest and repair flows done ([doc](features/rust-cli-doctor.md), PR #3); the integrated run passes `cli`, `doctor` and `cli-diagnostics`. The gate still needs the distribution E2Es (W7). 2026-11-08: `cli`, `doctor`, `cli-diagnostics` and `rust-distribution-installers`/`-package`/`-upgrade` pass. `rust-distribution` passes on its own but trips on a leftover notification window in full runs (PR #13). |
| RM-063 | pending | RM-014, RM-061, RM-062 | Finalize signing, bundle/helper placement, entitlements, update/install/uninstall and permission-preserving upgrades. | Gate: clean-VM distribution and upgrade/rollback evidence. 2026-11-07: one build manifest for every shipped file, refusal of mismatched packages, and upgrade/rollback without active capture (PR #5). Open: the first-capture Screen Recording alert, the ordinary workflow not preparing the upgrade inputs, and notarized distribution (W7). |
| RM-071 | complete | RM-010, RM-011 | Finish cross-process correlation, rotation/retention ownership, dropped-event accounting, crash terminal records and privacy-safe diagnostic summaries. | [Rust telemetry](features/rust-telemetry.md); `db2b4f2`; focused VM pass `2026-10-21T17-25-40-560Z`; exact-final 13-suite regression `17-26-59-224Z`. |
| RM-072 | pending | RM-080, RM-071 | Measure and meet build, startup, gateway overhead, idle CPU/wakeups, memory attribution and telemetry-overhead gates against the frozen baseline. | Gate: repeatable before/after VM performance report. |
| RM-080 | pending | RM-024, RM-025, RM-037–RM-045, RM-050–RM-053 | Publish the production tool catalog and schemas from the Rust MCP server with no compatibility handler for covered tools. | Gate: schema, token-budget, direct MCP and Executor E2Es pass. 2026-11-08: also correct the `macos_move` description, which says windows on another Space are refused, although a lease switches Space first. |
| RM-081 | pending | RM-014, RM-063, RM-080, RM-012 | Switch app, server and gateway production defaults to Rust with an explicit rollback path that cannot replay uncertain work. | Gate: installed product runs Rust by default on a clean VM. |
| RM-082 | pending | RM-081, RM-083 | Delete retired TypeScript/Swift runtime code only after every observable contract has a Rust owner and E2E deletion artifact. | Gate: distributable contains no runtime Node/Bun/Swift dependency. |
| RM-083 | pending | RM-081 | Run all configured build/check/format gates and every E2E suite on the exact cutover commit, including clean install and rollback. | Gate: one complete immutable VM artifact set. |
| RM-084 | pending | RM-082, RM-071 | Simplify the benchmark runner around Rust trace taxonomy and shorten product/runner/infrastructure triage. | Gate: smoke round produces correlated phase breakdowns. |
| RM-085 | pending | RM-084, RM-072 | Run the bounded benchmark comparison on macOS 27 within the $25 authorization, fix measured regressions and update the dashboard. | Gate: reconciled spend ledger, final comparison and clean VM shutdown. Do not revoke a shared key. 2026-11-07: a shared ledger enforces the $25 total across runs (PR #6) but is not yet initialized; recorded paid spend is $0. Xcode task `3c1ab04a` is excluded pending user confirmation. |
| RM-090 | pending | RM-015, RM-071 | Implement preparation reuse, capped benchmark batching, Rust JS native app/actions/images, bounded input waiting and the Rust gateway session backend; retain the consolidated gap/adoption plan. | Host checks/build now; VM E2E evidence resumes with the Wave 1 baseline. No production cutover or legacy deletion. |

## Next task order

1. Resume the stopped checkpoint's five failures and approved Chromium restriction using the
   remaining-work note. Complete real Executor acceptance; preserve failed receipts.
2. Activate C2 after its private gates pass, then run the complete in-scope ordinary matrix on
   the activated source. C3 and the reconstructed baseline have focused acceptance.
3. Retire replaced runtime paths only after that matrix, preserving the verified baseline and
   independent test adapters. Complete the remaining capability and setup acceptance.
4. Commit the final reviewed source, build once, run its full matrix, and verify the actual signed
   package's install/upgrade/rollback behavior on the same macOS 27 VM.
5. Finish source-bound performance and paired Anthropic benchmarks. The new ledger has $25 allocated
   within the user's $200 ceiling; historical spend is unknown. Keep the confirmed Xcode exclusion,
   reconcile every request, and leave the VM stopped. No remote publication is authorized.
