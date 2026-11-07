# Rust migration task tracker

Updated: 2026-11-07. Work happens on task branches that merge into `main`; all of them share one VM, `mcu-macos-27`. This is the canonical resume point for the Rust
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

## Current state (2026-11-07)

**Scope.** macOS 27 on Apple Silicon only, with one VM, `mcu-macos-27` (user decision, 2026-11-06; see
[the VM guide](features/reusable-vm.md)). Other macOS versions and Intel are deferred until the user asks.
Follow the [execution plan](SIMPLICITY-FIRST-EXECUTION-PLAN.md) and
[release gates](SIMPLICITY-FIRST-RELEASE-GATES.md). Nothing here is release acceptance, and no paid
benchmark spend is recorded.

**Landed on 2026-11-07.** Nine task PRs merged into `main` at `03d70475`.

| PR | Task | Result |
| --- | --- | --- |
| #1 | Publication authority | Atomic paired publication, exact revocation, per-cell provenance, system revoke, reset order and fenced recovery. See the [contract](features/rust-publication-authority.md). |
| #2 | Blocked sites and workflow isolation | New `rust-blocked-sites` suite. Redirects to a blocked host are refused before the request is sent. The `rust-saved-workflows` isolation check now runs on the shared engine host. RM-052 is complete. |
| #3 | CLI | `mcu doctor`, the safe diagnostics manifest, and install and repair recovery ([doc](features/rust-cli-doctor.md)). |
| #4 | Operator UI | Production status menu and the `rust-operator-ui` suite. The agent-desk gate is still open. |
| #5 | Packaging (C5) | One build manifest covers every shipped file. Build, release and `mcu install` refuse a mismatched package. Upgrade and rollback are proven without active capture. |
| #6 | Benchmarks | A shared spend ledger enforces the $25 total across runs; it is not yet initialized. Xcode task `3c1ab04a` is excluded pending confirmation. |
| #7 | Browser API (RM-053) | Documented gaps closed: getForUrl, snapshots, dom_cua, handles, redirects, emulation and injected content. |
| #8 | OCR and marks | Refusal, quality and text contracts ported to the Rust engine. |
| #9 | Waits | Wait result contract ported. `waits` passed 26/31 on its branch. |

**Integrated run on `main`.** This is the first run of every ordinary suite on the merged tree:
**86 of 132 pass**. Session `2026-11-07T21-32-11-867Z`; per-suite logs are in
`~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-11-07T21-33-45-846Z/`. Before the nine PRs, 74 of
126 passed (`2026-11-07T03-36-18-402Z`).

- **Fixed:** `build-accounting`, `interface`, `ocr`, `rust-cli-session-enrollment`, `rust-engine-lifecycle`,
  `rust-engine-read-cancel`, `rust-js-native-cancel`, `rust-pointer-foreground`,
  `rust-startup-install-admission`, `workflow-benchmark`.
- **New and passing:** `rust-blocked-sites`, `rust-publication-authority`, `rust-system-authority-revoke`.
- **Regressed:** `rust-browser-api`, `rust-intervention`, `workflows`.
- **Ordering:** `rust-distribution` ran last because it leaves a Screen Recording alert that breaks
  later capture checks.

**The 46 failing suites, by work stream.** On 2026-11-07 each stream was delegated to its own
thread. Each thread returns a PR with a tracker update; the coordinator merges and reruns the full matrix.

| Stream | Suites (first failure) |
| --- | --- |
| W1 Gateway and client identity | `gateway`, `gateway-rust` (`gateway I/O failed: No such file or directory`); `rust-js-app`, `rust-presentation` (gateway verification, `e2e/rust-gateway-native.ts:122`); `rust-app` (no `span_end` trace event); `coherence` (`app_not_running`); `lifecycle` (installed worker build hash missing) |
| W2 Agent desk and operator UI | `agent-desk`, `agent-desk-crash`, `marks` (`agent_desk_owned_by_another_engine`); `agent-desk-guard` (self-activation not reverted); `marks-electron` (`window_move_refused`); `rust-operator-ui` (69/70: Stop all, sound and global chord) |
| W3 Foreground policy, waits and workflows | `native-daemon`, `topology` (`foreground_blocked_by_policy`, mode Never); `waits` (3 cases); `workflows` (replay diverges at step 6 of 6); `teach` (`unsupported option: emit`) |
| W4 Keys, typed text, clipboard and intervention | `rust-type-text-d2`, `rust-type-text-d3`, `intervention` (`unsupported_key` shift), `rust-intervention` (stale observation instead of `user_interaction_active`), `paste`, `lease-video` (clipboard helper ENOENT) |
| W5 Engine transport and pointer routing | `rust-engine-ipc` (`engine_reply_too_large`), `rust-engine-deadline`, `rust-native-compatibility` (`no_focused_element`), `rust-pointer-routing` (`hover_requires_foreground`), `rust-drag-foreground` (`element_changed`), `rust-desktop-surfaces` (engine-only startup refused), `worker-health` |
| W6 Browser | `rust-browser-api`, `transfers`, `chromium-input`, and PR #7's open gaps |
| W7 Distribution | `rust-distribution`, `rust-distribution-package`, `rust-distribution-upgrade` (the VM workflow does not prepare the previous app or the signed incomplete bundle), and the first-capture alert |
| W8 Capture privacy, consent and recording | `consent`, `capture-privacy` (3 cases each), `rust-recording`, `recording-idle-duration` |
| W9 Permissions, blockers and structured actions | `permissions` (3 cases), `blockers` (alert and sheet detection), `structured-actions` (3 cases), `universal` and `retained-contracts` (blocked) |
| W10 Safety obligations and cleanup | No failing suite: C4 obligations, VM-gated diagnostics, publication cases not reproduced end to end, and an artifact rescue for interrupted VM sessions |

**Harness incident.** The `t10` session at 13:00 was killed before it exported its artifacts. The
guest kept `.vm-export-pending`, which correctly refused every later session, including `t2-waits` at
13:55. The evidence was rescued with the documented export, host verification and acknowledgement as
`rescue-t10-2026-11-07T13-07-59-941Z`. A fresh worktree also needs `bun install --cwd eval` before the
workflow's host check passes.

**User decisions waiting.**

- Xcode task `3c1ab04a` is excluded in `eval/excluded-tasks.json` (PR #6). Confirm, or restore Xcode
  from `/Volumes/iulianT7/mcu-vm/macos15-benchmark-environment/`.
- The frozen `macos_move` text says hover refuses windows on another Space, which is too broad under
  a lease. The text is an immutable receipt, so it stays until the user decides.
- For review, already merged in PR #1:
  - `rust-js-app` now expects a bad-option refusal for `quit({force:true})` instead of a force-quit
    refusal, because force quit is supported;
  - publication uses a revoke-only fence instead of the drafted publication epochs.

**Open items not tied to a failing suite.**

- C4: deterministic in-flight pre-dispatch Stop ordering and the native AX setter count are
  unproven (W10).
- VM-gated diagnostics remain in source (`case35` capture diagnostics, lease counter trace, pointer
  gates, `readDiagnostic`, `launchDiagnostic`). Remove or deliberately keep them before distribution (W10).
- Untested blocked-site redirects (W6):
  - inside a frame-scoped `goto`;
  - in a new tab opened directly on a redirecting URL.
- Several install and repair paths have no coverage: the failed-rename restore paths, the worker
  restart after a foreign CLI link, `repair --restart` on the installed bundle, and repair through a
  symlinked parent (W7). `rust-distribution-installers` passes.
- Opt-in tooltip OCR is an unfinished proposal.
- Wave 2: C2 capture artifacts and C3 native search projection have not started. C5 packaging is
  implemented apart from the capture follow-up.

Older proposals and handoffs are preserved in the checkpoint archive. They include superseded and
blocked drafts, so review each one before applying it. The 2026-11-06 Wave 1 state, its macOS 27
facts and its reviewed assertion changes are in [the checkpoint history](RUST-MIGRATION-HISTORY.md).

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
| RM-043 | pending | RM-039, RM-040, RM-042 | Port batch, waits and workflows with per-step authority, cancellation, deadlines and repeatable artifacts. | [Rust native workflows](features/rust-native-workflows.md); `662af61`–`30f50c7`; canonical VM gate `2026-10-21T10-18-58-693Z`; split 36-suite regression recorded above.. Reopened 2026-11-06: the `batch`, `workflows`, `rust-workflows` and `rust-saved-workflows` suites failed in Run 5 on later source. 2026-11-07: wait result contract ported (PR #9). The integrated run passes `batch`, `rust-workflows` and `rust-saved-workflows`; `waits` (3 cases) and `workflows` (replay diverges at step 6) fail (W3). |
| RM-044 | pending | RM-024, RM-037 | Port broader AX/system operations: menus, structured actions, system UI, app lifecycle, topology and blocker reads. | [Menu/lifecycle subset](features/rust-rm044-integration.md) integrated through `313e87d`; native domain gates pass. Full production schemas and remaining surfaces stay open. |
| RM-045 | pending | RM-025, RM-044 | Port OCR, marks, visual targeting and perception-budget behavior. | Gate: OCR/marks suites pass without focus or privacy regressions. 2026-11-07: refusal, quality and text contracts ported (PR #8). The integrated run passes `ocr` and `perception-fingerprint`; `marks` (`agent_desk_owned_by_another_engine`) and `marks-electron` (`window_move_refused`) fail (W2). |
| RM-050 | pending | RM-010, RM-015 | Complete `mcu-js` and native bindings: persistent state, promises, compatibility, output and cancellation. Browser operations integrate through RM-051–RM-053; production publication follows in RM-080. | [Integrated checkpoint](features/rust-javascript.md) through `a6786dc`; app/action/PNG candidate in RM-090 awaits VM evidence. Full API/format and production parity stay open. |
| RM-051 | complete | RM-050 | Build Rust native messaging, tab ownership and CDP transport with profile isolation and cleanup. | [Integrated VM evidence](features/rust-browser-transport.md): framed transport, real Chrome/extension/Rust host, legacy browser-host and core regressions pass. |
| RM-052 | complete | RM-051, RM-035 | Port blocked-site normalization, policy refresh and mutation refusal into the Rust browser path. | PR #2: `rust-blocked-sites` with the TypeScript host absent (`03db46b7`); redirect refusal `eee68115`, run `2026-11-07T11-11-36-282Z`; integrated pass `2026-11-07T21-32-11-867Z`. Frame-scoped `goto` redirects and new tabs opened on a redirecting URL stay untested (W6). |
| RM-053 | pending | RM-051, RM-052 | Port browser tab API, screenshots/AX, Playwright-compatible locators, DOM CUA, dialogs, downloads, history, tracing and recording. | Gate: complete browser/features/Chromium E2E catalog passes. 2026-11-07: PR #7 closed the documented gaps (getForUrl, snapshots, dom_cua, handles, redirects, emulation, injected content). Still open: strict `elementHandle`, native-click `dialog_pending`, same-tab `download_busy`, later parity cells and unported Playwright members. The integrated run fails `rust-browser-api` (regressed), `transfers` and `chromium-input` (W6). |
| RM-060 | pending | RM-013, RM-037 | Build production GPUI menu, settings, activity/feedback, stop/pause controls, cursors and sounds. | Gate: interface/activity/agent-desk suites and visual artifacts pass. 2026-11-07: menu, settings, activity, Stop and Pause, cursors and sounds are covered by `rust-operator-ui` (PR #4). The integrated run passes `interface` and `activity`; `rust-operator-ui` (69/70) and the agent-desk suites fail (W2). |
| RM-061 | pending | RM-013, RM-025 | Port onboarding, permission status, restart handling and setup scenes without host prompts during tests. | Gate: permissions/setup preview and restart E2Es pass. |
| RM-062 | pending | RM-071 | Build `mcu-cli` doctor, diagnostics manifest, installers, direct worker commands and repair flows. | Gate: CLI/distribution E2Es and safe diagnostics artifact pass. 2026-11-07: doctor, diagnostics manifest and repair flows done ([doc](features/rust-cli-doctor.md), PR #3); the integrated run passes `cli`, `doctor` and `cli-diagnostics`. The gate still needs the distribution E2Es (W7). |
| RM-063 | pending | RM-014, RM-061, RM-062 | Finalize signing, bundle/helper placement, entitlements, update/install/uninstall and permission-preserving upgrades. | Gate: clean-VM distribution and upgrade/rollback evidence. 2026-11-07: one build manifest for every shipped file, refusal of mismatched packages, and upgrade/rollback without active capture (PR #5). Open: the first-capture Screen Recording alert, the ordinary workflow not preparing the upgrade inputs, and notarized distribution (W7). |
| RM-071 | complete | RM-010, RM-011 | Finish cross-process correlation, rotation/retention ownership, dropped-event accounting, crash terminal records and privacy-safe diagnostic summaries. | [Rust telemetry](features/rust-telemetry.md); `db2b4f2`; focused VM pass `2026-10-21T17-25-40-560Z`; exact-final 13-suite regression `17-26-59-224Z`. |
| RM-072 | pending | RM-080, RM-071 | Measure and meet build, startup, gateway overhead, idle CPU/wakeups, memory attribution and telemetry-overhead gates against the frozen baseline. | Gate: repeatable before/after VM performance report. |
| RM-080 | pending | RM-024, RM-025, RM-037–RM-045, RM-050–RM-053 | Publish the production tool catalog and schemas from the Rust MCP server with no compatibility handler for covered tools. | Gate: schema, token-budget, direct MCP and Executor E2Es pass. |
| RM-081 | pending | RM-014, RM-063, RM-080, RM-012 | Switch app, server and gateway production defaults to Rust with an explicit rollback path that cannot replay uncertain work. | Gate: installed product runs Rust by default on a clean VM. |
| RM-082 | pending | RM-081, RM-083 | Delete retired TypeScript/Swift runtime code only after every observable contract has a Rust owner and E2E deletion artifact. | Gate: distributable contains no runtime Node/Bun/Swift dependency. |
| RM-083 | pending | RM-081 | Run all configured build/check/format gates and every E2E suite on the exact cutover commit, including clean install and rollback. | Gate: one complete immutable VM artifact set. |
| RM-084 | pending | RM-082, RM-071 | Simplify the benchmark runner around Rust trace taxonomy and shorten product/runner/infrastructure triage. | Gate: smoke round produces correlated phase breakdowns. |
| RM-085 | pending | RM-084, RM-072 | Run the bounded benchmark comparison on macOS 27 within the $25 authorization, fix measured regressions and update the dashboard. | Gate: reconciled spend ledger, final comparison and clean VM shutdown. Do not revoke a shared key. 2026-11-07: a shared ledger enforces the $25 total across runs (PR #6) but is not yet initialized; recorded paid spend is $0. Xcode task `3c1ab04a` is excluded pending user confirmation. |
| RM-090 | pending | RM-015, RM-071 | Implement preparation reuse, capped benchmark batching, Rust JS native app/actions/images, bounded input waiting and the Rust gateway session backend; retain the consolidated gap/adoption plan. | Host checks/build now; VM E2E evidence resumes with the Wave 1 baseline. No production cutover or legacy deletion. |

## Next task order

1. Work streams W1–W10 (delegated 2026-11-07) fix the 46 failing suites and the open items above.
   Merge their PRs, then rerun the complete ordinary matrix on `main` with `rust-distribution` last.
2. The user confirms the Xcode exclusion or restores Xcode before the first paid benchmark.
3. Start the rest of Wave 2: C2 capture artifacts and C3 native search projection.
4. Initialize the spend ledger before any paid run.
5. Complete remaining features: `RM-025`, `RM-044`, `RM-045`, `RM-050`–`RM-053`, `RM-060`–`RM-063`.
6. Cut over and retire: `RM-080`–`RM-083`, `RM-012`, `RM-014`. Then performance and benchmarks:
   `RM-072`, `RM-084`, `RM-085`.
