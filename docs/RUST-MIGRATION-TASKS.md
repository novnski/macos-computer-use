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
[release gates](SIMPLICITY-FIRST-RELEASE-GATES.md). The focused Wave 1 list of 45 suites passes on
macOS 27 in one run. That is not the whole product: the ordinary matrix has 126 suites, 43 of them in
this list, so 83 have not run against this code (for example `waits`, `ocr`, `permissions`,
`rust-capture`, `native-daemon`, `agent-desk`). Expect failures there. Wave 2 (C2 capture artifacts, C3
native search projection, C5 complete packaging) has not started. Nothing here is release acceptance.
No paid benchmark spend is recorded.

**Latest evidence.**

| Run | Result | Results under `/Volumes/iulianT7/mcu-vm/mcu-macos-27/out/` |
| --- | --- | --- |
| Run 5, 2026-11-01, 44 suites | 16 passed | `2026-11-01T22-25-44-578Z` |
| Fresh baseline, 2026-11-06, 45 suites | 21 passed | `2026-11-06T12-46-53-154Z` |
| Fix round 1 | 26 passed | `2026-11-06T15-28-39-818Z` |
| Round 1 patches and hardware guard fix | 32 passed | `2026-11-06T16-07-17-826Z` |
| Fix round 2 | 34 passed | `2026-11-06T17-07-23-491Z` |
| Fix round 3 | 43 passed | `2026-11-06T18-17-16-494Z` |
| Last product fixes | 44 passed | `2026-11-06T19-54-13-628Z` |
| **Cleanup race fixed** | **45 passed** | **`2026-11-06T20-27-14-971Z`** |

The last run used the uncommitted tree on top of `992a8450`. Session receipt:
`~/Library/Caches/mcu-vm/sessions/2026-11-06T20-25-50-533Z/result.json`.

**Product defects fixed, 2026-11-06.** None of these weakens a safety check.

- Engine terminal budget: on macOS `MSG_DONTWAIT` does not stop a large AF_UNIX send from waiting for
  buffer space, so a slow reader could hold a terminal past its ten-second total budget. Each send now
  carries a short `SO_SNDTIMEO`; progress frames too (`rust-native-batch-transport`).
- Hardware guard: macOS 27 raises null events with no input at all, which read as user input. The
  counter now excludes only null events, so every other type still trips it (`rust-key-window-lease`,
  `rust-pointer-foreground`).
- Paired capture: macOS 27 publishes title-bar button groups on its own schedule, which refused a first
  screenshot for no reason. A pair now tolerates only blank groups gained inside an unmoved title-bar
  button; any other difference still refuses (`batch`, `rust-perception`).
- Background pointer clicks: the window title gate compared the live Accessibility title with a
  CoreGraphics title, which can differ for a window that never changed. Both sides are now
  Accessibility (`rust-browser-api`; a real change still refuses in `rust-system-lifecycle`).
- Isolated browsers run headless and AppKit never lists them, so policy refused them all. The host
  that launched one now says so, and the engine accepts a live process of this user that is the main
  executable of an app bundle. With a finance or developer-tool category policy on, it still refuses.
- Signed-app isolated launches looked for the extension outside the bundle.
- Pause: idle desk housekeeping held the input lock, so a request could get `action_busy`. Pause now
  applies first and outranks busy (`rust-system-lifecycle`, `native-actions`).
- Session cleanup no longer takes the input lock when there is nothing to release (`native-actions`).
- Force quit: a failed identity read while a process dies no longer reports `unknown`. Only proof of
  exit reports terminated (`native-actions`).
- Start identity compares PID, bundle, executable and launch date, not display fields (`system-ui`).
- Public `macos_observe` never used its documented wait for an app with no window (`batch`).
- Stale refusals can name a batch's returned ID. A settled action's successor can source the next
  hidden refresh in the same cell (`batch`, `native`).
- Menu error codes match the docs; system-wide lists list our own status item (`system-ui`).
- Also: app inventory with other users' processes, `kAXErrorFailure` subroles on non-editable controls,
  exact window matching and the row limit, attached sheets during capture, the Qt route hint (ported),
  Dock item actions, `macos_feedback.waits`, the teach panel main-thread livelock.

**macOS 27 facts established.**

- CoreGraphics bounds can differ from Accessibility frames by 2 pt in either direction for a short time
  after a window is ordered in. It is transient, not a persistent border.
- Each app has several hidden layer-0 CoreGraphics rows, 1920x30, with no title and no on-screen flag.
- Subrole reads can return `kAXErrorFailure` on plain controls. `AXHelpTag` exposes no text.
- `AXScrollDownByPage` moves a flipped document backwards, so `page_direction_inverted` is a real result.

**Harness defect with product-visible symptoms.** The guest's Terminal reopened every saved window at
login and had grown to 129, past the 64-window read cap, and fixtures stalled for 284-669 ms. Each
session now starts Terminal clean (`scripts/vm-terminal-session.ts`). The stalls have not returned.

**Assertions changed, for review.** Each encoded retired behavior or a proven macOS 27 fact.

| Suite | Change |
| --- | --- |
| `batch` case 01, 08 | Retired Swift shapes; the carried-target and resized-window refusals became a frame change after the authorizing read and a point beyond the window |
| `rust-late-ax-negatives`, `rust-saved-workflows` | A late press reports `dispatched: null` on a row, matching the documented row contract |
| `native-actions` hover | With no `AXHelpTag` text, the engine must omit it and exact-window OCR must read the tip |
| `system-ui` inventory | Reads a full tree, not a diff against `getApp`'s own read |
| `rust-structured-actions` | Real delivery checked with a script that really sends an event; stricter |
| `ax-actions` case 29 | Rewritten for the Rust API; stricter. Shortcuts stay covered by `macos_menu` |
| `rust-ax-primitives` | The inverted branch now requires exactly one page of movement; stricter |
| `native` | Direct mode now asserts the policy refusal instead of activating |
| `rust-workflows` | A disconnect reply must be an error that says delivery is unknown; stricter |
| `rust-browser-api` | Removed `goto` refusal under the legacy list, which refuses input only (`browser.md` item 26) |
| `rust-native-batch-transport` | The public schema has no `timeoutMs`, so the deadline case uses the budget derived from its steps |

**Open items:**

- Run the remaining 83 ordinary suites on macOS 27. `waits` is known broken: no crate reports
  `waits.totals`, and `waits-case-25` expects `fileSources >= 1`. `native-daemon` holds the Rust coverage
  for foreground activation, turn cleanup and the full-screen Space.
- User decision: the frozen `macos_move` text says hover refuses windows on another Space, which is too
  broad under a lease. The text is an immutable receipt, so it stays until the user decides.
- User decision: restore Xcode or exclude task `3c1ab04a` before the first paid benchmark.
- `rust-saved-workflows` isolation check at line 102 is vacuous: separate probes can never see each
  other's recording. Move it onto the shared engine host.
- Nothing tests Settings > Blocked Sites refusing navigation on the Rust path.
- C4: deterministic in-flight pre-dispatch Stop ordering and the native AX setter count are separate unproven obligations.
- C5: manifest and package-only install, upgrade and rollback are Wave 2.
- Publication authority exists only as drafts in the checkpoint archive: atomic paired publication, alias disposition, per-cell provenance and fencing, system-authority cleanup, reset and cancellation
- Opt-in tooltip OCR is an unfinished proposal.
- VM-gated diagnostics remain in source (`case35`, lease counter trace, pointer gates, `readDiagnostic`,
  `launchDiagnostic`). Remove or deliberately keep them before distribution.

Older proposals and handoffs are preserved in the checkpoint archive. They include superseded and
blocked drafts, so review each one before applying it. The parallel chats, owners and
`codex/simplicity-first-wave1` branch described in older documents no longer exist.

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

1. Run the complete ordinary matrix on macOS 27 for a baseline, then fix what fails, `waits` first.
2. Finish the C4 obligations and the publication authority work, then remove or keep the diagnostics.
3. Add the Xcode task exclusion or restore Xcode before the first paid benchmark.
4. Start Wave 2: C2 capture artifacts, C3 native search projection, C5 complete packaging.
5. Complete remaining features: `RM-025`, `RM-044`, `RM-045`, `RM-050`–`RM-053`, `RM-060`–`RM-063`.
6. Cut over and retire: `RM-080`–`RM-083`, `RM-012`, `RM-014`. Then performance and benchmarks:
   `RM-072`, `RM-084`, `RM-085`.
