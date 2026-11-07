# Rust migration: earlier checkpoints

Moved from [the task tracker](RUST-MIGRATION-TASKS.md). These are historical records, not current state.

## Wave 1 checkpoint (2026-11-06)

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

