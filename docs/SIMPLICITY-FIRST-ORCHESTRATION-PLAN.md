# Parallel coding session plan

> **Historical (2026-11-06).** The chats, branch and owners below no longer exist. Work now runs from `main` with one owner and the macOS 27 VM. Current status is in [the tracker](RUST-MIGRATION-TASKS.md).

Prepared 1 November 2026 from the execution plan, five work packages, release gates and main consolidation checkpoint. This document schedules that work; `RUST-MIGRATION-TASKS.md` remains the canonical status tracker. No implementation threads, builds or VMs were started while preparing this plan.

## Starting point and models

- Fresh inspection: `main` at `faf66681c150a88d9d74e34cd6f0eef5d0a78e5c`, one checkout, no tracked changes; this planning file is untracked. Consolidated source is already present. Start from current main, not the historical `181f09d3` branch or removed worker directories.
- The consolidation report records successful build/source checks but failed strict Clippy and no new VM acceptance. Reproduce the current failure before deciding its repair scope.
- Requested orchestrator configuration: `gpt-6-astra`, medium, in this chat. It owns architecture decisions, integration, code review, tracker updates, shared-file coordination and VM scheduling. The planning pass does not establish or change the currently running model; confirm the coordinator setting before execution.
- Coders: Codex `gpt-6.1-sol`, `thinking: "xhigh"`, supported by the live `create_thread` tool. Do not substitute another model or effort silently.
- Use visible top-level coding chats under the existing macos-computer-use project. `list_projects` resolved it to `29e0833d-8410-4311-8124-38155f943b11` on host `local`. The live creation tool defaults to the local project checkout and permits its worktree mode only when the user explicitly requests worktrees. Plan for disjoint file ownership in the shared checkout unless that preference changes; do not silently create worktrees.
- Default maximum: three coding threads active simultaneously. Reduce concurrency if the build/storage guard refuses admission; never bypass it. Only one heavy build and one VM lane at a time under existing guards.

The user's request authorizes parallel work and supersedes the older plan's sequential-owner default. The initial planning pass started no implementation. The user subsequently selected **Launch the first coding wave** on 1 November 2026; the three visible SOL 6.1 xhigh chats are now created and active in preparation. The canonical tracker records their IDs, current phase and baseline check. Product/test source edits await coordination of the first-wave contracts; this is a source freeze for reliable preparation, not another user-approval request.

## Wave 0: establish a trustworthy base

The orchestrator owns this short prerequisite pass:

1. Recheck status, source identity and consolidation evidence. Preserve historical artifacts and avoid repeating the completed branch reconciliation.
2. Reconcile tracker wording that still names the removed integration branch, permits only one active package, or assumes automatic pushes. Keep one owner per active package and separate implementation from runtime acceptance.
3. Reproduce strict lint, inspect the unfinished visual-element binding and browser resource interfaces identified in the consolidation report, and fix only prerequisites required for foundation work. Do not hide unfinished behavior with lint suppression.
4. Record current production entrypoints, suite routing, capability owners and baseline schema/documentation/artifact sizes. Identify exact overlapping files before launching coders.
5. Freeze a base commit and give each coder an explicit allowed-file list, acceptance scenarios and dependency contract. Shared files have one named owner; another coder proposes a patch to that owner rather than editing them independently. The orchestrator alone owns Git operations, the canonical tracker, build manifests and suite registration. In the shared checkout, require every coder to acknowledge an edit freeze before builds, formatting, integration commits or VM preparation. A build lock alone cannot prevent another chat changing source during a build. Never run a repository-wide formatter while another owner is editing.

Exit: recoverable base, understood static-check state, bounded ownership and no mistaken claim that consolidation certified runtime behavior.

## Wave 1: contract pilot and independent preparation

| Thread | Scope | Ownership and boundary | Required handoff |
| --- | --- | --- | --- |
| A — C4 contract pilot | Set-value contract across public interfaces | Canonical operation schema/generator and set-value adapters in protocol, engine, server, JS and CLI. Exact files reserved before launch. No broad generation rollout. | Compatibility/failure inventory, independently authored E2E scenarios, deterministic generation/drift check, reduced definition counts, code and check logs |
| B — C1 documentation | Bootstrap, topic registry and read-only help | `native_documentation.rs` and dedicated documentation/emission modules. Initially inventory and topic design; implement only after orchestrator accepts topic/schema and lifecycle boundaries. Shared JS dispatch and module registration stay with the orchestrator. | Coverage map, mandatory safety text, byte budgets, help/reset/two-session scenarios and code |
| C — C5 artifact decision | Determine actual shipping graph | Packaging inventory and proposed manifest contract only during this wave. No runtime deletion, packager rewrite or shared build-script edits yet. | Shipped-file/process table, Node-chunk applicability decision, missing-asset/install/rollback scenarios |

C4 is the first integration and runtime acceptance gate. C1 can develop concurrently once its narrow boundaries are agreed, but cannot redefine pilot fields or public registration. C5 inspection proceeds independently and must decide applicability before packaging implementation.

### Concrete first-wave ownership

These are initial reservations from source inspection, not permission to rewrite entire shared modules. Wave 0 resolves the canonical schema/generator location and records any additional files before edits begin.

| Owner | Reserved implementation and evidence paths | Shared boundary |
| --- | --- | --- |
| A / C4 | Set-value portions of `crates/mcu-engine/src/engine_types.inc.rs` and `service_protocol.inc.rs`; `crates/mcu-server/src/production_actions.rs` and `js_native_actions.rs`; `crates/mcu-js/src/native-actions.js`; `crates/mcu-cli/src/direct.rs`; `e2e/rust-set-value.ts`; dedicated C4 contract/generator files agreed in Wave 0 | Propose changes to catalog JSON, workflow dispatch, crate roots/manifests and suite registration to the orchestrator. Keep native execution/policy handwritten. |
| B / C1 | `crates/mcu-server/src/native_documentation.rs` and `js_output_shape.rs`; `crates/mcu-js/src/bootstrap.js`, `native.js` and `output.rs`; dedicated topic modules and a dedicated documentation E2E | `crates/mcu-server/src/js_native.rs`, `main.rs`, public catalog and runtime test registration belong to the orchestrator. A must not edit B's documentation files to update generated set-value help. |
| C / C5 discovery | A dedicated artifact inventory under `docs/complexity-reduction/`; read-only investigation of `scripts/build-rust-app.ts`, `release-rust.ts`, `install.ts`, `product-entrypoints.ts`, provenance and VM sync | No packaging/build changes during this wave. Extend the existing `rust-build-manifest.json` contract if suitable; do not invent a second manifest before inventory. |
| Orchestrator | Shared dispatch, catalog, crate/module registration, `package.json`, build/test routing, `docs/RUST-MIGRATION-TASKS.md`, integration evidence and Git | Apply reviewed shared-file patches sequentially. Record transfers of file ownership before another coder edits them. |

Current routing defaults to Rust in `scripts/product-entrypoints.ts`. The suite map also contains explicit legacy-baseline comparisons and retained-contract wrappers. Confirm each selected suite exercises the intended production path; a recognized suite name alone is insufficient. C1 requires lifecycle-file edits as well as shorter prose, and C4 crosses more than five files, so each coder presents the bounded implementation plan and failure inventory before changing code.

## Wave 2: parallel reductions on the accepted foundation

Launch from the reviewed C4 baseline; incorporate accepted C1 changes before work that depends on its emission lifecycle.

| Thread | Scope | Ownership and boundary | Focused validation |
| --- | --- | --- | --- |
| D — C2 capture artifacts | Immutable redacted encoded images, ownership, quotas, lifetime and output adapters | Capture/artifact modules and `production_images.rs`; JS image adapters handed over explicitly. Shared session/protocol changes go through orchestrator. | Capture/privacy/coherence/marks/JS images, same-artifact hash equality, two-session isolation and exactly-one action effect after output failure |
| E — C3 search projection | Native filtering before serialization | Observation/search projection modules and `production_perception.rs`. Do not modify capture ownership or introduce caches. | Query/count/order/Unicode parity, traversal budgets, secure fields, intervention and action/readback using returned targets |
| F — C5 packaging | Complete manifest-driven shipping graph | Build/release/install/VM copy-list modules after C5 decision. Do not change VM lifecycle infrastructure or delete legacy runtime before acceptance. | Complete package inventory, hashes/signing, movable package-only entrypoints, missing-artifact failure and install/upgrade/rollback |

Before D/E start, separate ownership of any shared engine observation/session files. If a clean split cannot be made, serialize the shared prerequisite and then launch the independent work. Rebase/reconcile each reviewed patch against the integration candidate before its acceptance run.

## Wave 3: finish remaining capabilities

Do not launch all seven feature cohorts at once. First inventory what the consolidated implementation already satisfies; scope threads to actual gaps. Use batches of at most three:

1. Lifecycle/recovery (RM-090), JavaScript/browser (RM-050–053), and operator UI/setup (RM-014/060/061). Lifecycle owns session/Stop/Pause contracts; other threads consume those contracts. Image previews depend on accepted C2.
2. Native input/desktop (RM-040/044), capture/perception (RM-025/045), and workflows/scripts (RM-043/044/090). Split RM-044 and RM-090 by explicit files and responsibilities, not task numbers alone. Shared authority changes are serialized.
3. Public delivery closure (RM-012/062/063/080/081) and cross-feature integration, after contracts and package contents stabilize.

Each batch adapts existing WIP instead of blindly importing historical commits. Every capability needs a Rust owner, public contract and independent effect/readback evidence. Unsupported Chromium background drag remains incomplete unless effect, focus and real-pointer evidence proves it.

## Coder instructions and completion notification

Every thread prompt includes the three source plans, this schedule, project instructions, base SHA, owned files, dependencies, failure cases, required checks and artifact directory. Coders are not alone in the repository: preserve other work, do not revert another owner's changes and do not spawn additional agents. Use separate C4/C1/C5 handoff files; the canonical tracker remains orchestrator-owned.

Write failure inventories and independent fixture E2E scenarios before implementation. Add no unit tests. Request the coordinated source freeze/check slot for guarded crate checks and relevant static/build checks; retain bounded logs with original exit codes. Do not run fixtures, UI actions, installation or E2Es on the host. Coders do not boot VMs, run paid benchmarks, commit, switch branches, push, publish, merge to main or clean other worktrees. A failed or busy build guard is a coordination event, not permission to bypass the guard.

When done or blocked, explicitly message the orchestrator using the live `send_message_to_thread` tool, then finish with the same handoff. The human user's request explicitly authorizes the coders to message the orchestrator when done. Include that exact authorization in each launch prompt, not merely an assistant instruction to reply. Current callback: thread `01a1972c-501a-76c2-8594-ee286825fd32`, host `local`; re-resolve it if execution resumes in another chat. The callback should identify its own thread ID and handoff artifact without changing the coordinator's model. Include:

- Thread link, checkout, branch, base SHA, changed files and concise behavior summary. In shared-checkout mode, supply an owned-file diff and content hashes; only the orchestrator creates the result commit. In explicitly requested isolated worktrees, follow the separately agreed Git ownership rule.
- Failure cases covered, commands/exit codes, logs and repeatable artifact paths.
- Runtime checks still pending, uncertainties, deviations and dependency changes.
- Exact integration instructions and any shared-file patch requiring orchestration.

Completion means ready for review, not accepted or released. Messages wake/queue review work; the orchestrator reads the thread and actual diff before judging it. After asynchronous creation, use bounded `wait_threads` calls for up to three targets, with each returned `hostId` and `afterCursor`. Use a maximum 60-second wait and report meaningful progress; use `read_thread` for the handoff or a specific uncertainty, not repeated polling. A failed callback does not lose the result: the final handoff and wait snapshot are the fallback. No automatic reviewer swarm.

The launch envelope is `create_thread` with `target: {type: "project", projectId: "29e0833d-8410-4311-8124-38155f943b11", environment: {type: "local"}}`, `model: "gpt-6.1-sol"`, `thinking: "xhigh"`, and a descriptive C4/C1/C5 title. Save the returned thread and host IDs in the session handoff. These are prepared settings, not a record of chats already created.

## Review and integration loop

1. Review ownership, architecture and diff; inspect public behavior, authority, privacy, resource bounds and rollback. Check that independent tests were not weakened to match implementation.
2. Fix small findings directly; send substantive corrections to the existing coding thread with exact evidence. Keep unrelated work intact.
3. Compose the reviewed changes on the execution branch. In shared-checkout mode, inspect and stage only reviewed paths/hunks after all coders acknowledge the edit freeze; do not commit another owner's unfinished changes. Resolve conflicts deliberately and rerun affected checks. Commit coherent milestones and inspect status/diff and the last three commits.
4. The orchestrator runs the affected VM suites against exact integrated bytes after reading the reusable-VM guide. One existing guest at a time; export immutable receipts and leave it stopped. Runtime suite names/routing must be checked live.
5. Record implementation, focused verification, production integration and replacement retirement separately in the canonical tracker. Failed or blocked evidence remains visible.

## Final gates

Follow the release-gate document without compressing these into a single build pass: five originally failing suites; full ordinary macOS 27 candidate matrix; package install/upgrade/rollback; evidence-backed legacy retirement; rebuilt final-source full matrix; declared sequential 14/15/26 compatibility coverage; universal/signature verification; no-model performance gates; bounded paid evaluation; signed local artifact and delivery evidence.

Reconcile the durable benchmark ledger before any paid run. The documented $25 aggregate cap includes all families, comparisons and retries, not $25 per coder. No coder owns a separate benchmark budget. Preserve the fixed performance thresholds and distinguish ARM VM runtime coverage from universal binary inspection.

Remote merge/push/publication and destructive cleanup follow their actual authorization boundaries. Finish with source/artifact identities, unresolved gates, spend reconciliation, preserved evidence and stopped-VM readback. This schedule is not a release-completion claim.
