# Integration checkpoint, 2026-11-07

Moved from the [task tracker](../RUST-MIGRATION-TASKS.md), which keeps the current state and the
integrated run that followed these merges.

**Landed on 2026-11-07.** Nine task PRs merged into `main` at `03d70475`.

| PR | Task | Result |
| --- | --- | --- |
| #1 | Publication authority | Atomic paired publication, exact revocation, per-cell provenance, system revoke, reset order and fenced recovery. See the [contract](../features/rust-publication-authority.md). |
| #2 | Blocked sites and workflow isolation | New `rust-blocked-sites` suite. Redirects to a blocked host are refused before the request is sent. The `rust-saved-workflows` isolation check now runs on the shared engine host. RM-052 is complete. |
| #3 | CLI | `mcu doctor`, the safe diagnostics manifest, and install and repair recovery ([doc](../features/rust-cli-doctor.md)). |
| #4 | Operator UI | Production status menu and the `rust-operator-ui` suite. The agent-desk gate is still open. |
| #5 | Packaging (C5) | One build manifest covers every shipped file. Build, release and `mcu install` refuse a mismatched package. Upgrade and rollback are proven without active capture. |
| #6 | Benchmarks | A shared spend ledger enforces the $25 total across runs; it is not yet initialized. Xcode task `3c1ab04a` is excluded pending confirmation. |
| #7 | Browser API (RM-053) | Documented gaps closed: getForUrl, snapshots, dom_cua, handles, redirects, emulation and injected content. |
| #8 | OCR and marks | Refusal, quality and text contracts ported to the Rust engine. |
| #9 | Waits | Wait result contract ported. `waits` passed 26/31 on its branch. |

## Tracker state on 2026-11-07

**Scope.** macOS 27 on Apple Silicon only, with one VM, `mcu-macos-27` (user decision, 2026-11-06; see
[the VM guide](../features/reusable-vm.md)). Other macOS versions and Intel are deferred until the user asks.
Follow the [execution plan](../SIMPLICITY-FIRST-EXECUTION-PLAN.md) and
[release gates](../SIMPLICITY-FIRST-RELEASE-GATES.md). Nothing here is release acceptance, and no paid
benchmark spend is recorded.

**Landed on 2026-11-07.** Nine task PRs merged into `main` at `03d70475`; see the
[integration checkpoint](integration-2026-11-07.md) for what each one delivered.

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

**Decisions (2026-11-08).** The user delegated these decisions to the coordinator.

- **Xcode task `3c1ab04a`: the exclusion stays.** Restoring Xcode would add 12 GB to the guest and
  need a new benchmark baseline capture, which breaks comparability, all for one task. Every run still
  names the exclusion (`eval/excluded-tasks.json`, [ledger doc](../features/evaluation-spend-ledger.md)).
- **`macos_move` hover text: keep the lease behavior; the text changes with RM-080.** With
  `foreground: "lease"` the engine switches to the window's Space before it hovers
  (`native_hover.inc.rs`), like other lease actions. Without a lease it refuses
  `hover_window_not_visible`. The description says windows on another Space are refused, which
  understates what a lease allows. That is the safe direction, and the description must match the
  frozen legacy receipt in `e2e/fixtures/public-catalog/` until RM-080 publishes the Rust-owned
  catalog. Correct it then.
- **PR #1 `quit({force:true})`: accepted.** Force quit is supported API. `rust-system-lifecycle` covers
  it, including that a quit refusal never becomes a force quit. `rust-js-app` keeps a bad-option
  refusal.
- **PR #1 revoke-only fence: accepted, pending W10.** It is simpler than publication epochs and passes
  `rust-publication-authority`. W10 reproduces the remaining cases end to end: reset between a cell's
  return and its commit, fence overflow, and a witness dropped by output shaping. Any gap it finds
  becomes a follow-up task.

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
facts and its reviewed assertion changes are in [the checkpoint history](../RUST-MIGRATION-HISTORY.md).
