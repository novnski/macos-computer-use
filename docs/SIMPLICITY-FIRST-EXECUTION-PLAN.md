# Rust migration and simplicity first execution plan

Consolidation update: saved work is now reconciled on main. See the [main consolidation checkpoint](rust-migration/main-consolidation-2026-11-01.md) for source preservation and verification limits. Branch/worktree locations below describe the earlier checkpoint.

Prepared 1 November 2026. This plan combines the paused Rust migration with the [five complexity reduction briefs](COMPLEXITY-REDUCTION-IMPLEMENTATION-BRIEF.md) and the user's decision to simplify the foundation before building the remaining features.

The delivery order is: reconcile existing work, simplify shared foundations, adapt remaining features to those foundations, verify the complete product, retire replaced code, and deliver the signed release. Use the existing Rust foundation as the starting material: audit and simplify its shared paths, then adapt pending patches. Do not integrate every saved implementation first and schedule cleanup afterward. Preserve recoverable work while choosing what belongs in the product.

This is planning work. Product implementation, builds, VMs, benchmarks, installation, merges and pushes remain paused until execution is requested.

## Verified starting point

| Item | State on 1 November 2026 |
| --- | --- |
| Current checkout | `/Volumes/iulianT7/macos-computer-use`, `main`, `c7bb87d2` |
| Current production source on main | TypeScript MCP runtime and Swift worker |
| Paused integration | `codex/rust-workflow-consolidation`, `181f09d3`; current main is an ancestor |
| Saved worker work | 19 linked worktrees; source/WIP heads listed in the checkpoint's branch snapshot |
| Other chat's documents | Overview plus five briefs, currently untracked on main; preserve them |
| Last signed candidate with VM evidence | `151d1298`; universal build passed, all five selected VM suites failed overall |
| Later integrated changes | Fixes exist, but no fresh final-candidate VM acceptance |
| Release state at pause | No host installation, paid benchmark, legacy retirement or push |

The committed checkpoint is available even though it is absent from the current main checkout:

```sh
git show 181f09d3:docs/rust-migration/paused-checkpoint-2026-11-01.md
git show 181f09d3:docs/rust-migration/paused-branches-2026-11-01.json
```

The immutable failed-run summary is `/Volumes/iulianT7/mcu-vm/mcu-macos-27/out/2026-10-31T23-17-54-455Z/summary.json`. Its preparation receipts are under `/Volumes/iulianT7/mcu-vm/sessions/2026-10-31T23-15-57-613Z/`. Preserve these results and `/Volumes/iulianT7/mcu-vm/frozen-pre-rust-release-20261101/`.

Neither the old build pass nor a historical focused E2E pass certifies later source. The local integration ledger, `/Volumes/iulianT7/mcu-vm/finish-checkpoint.json`, is an index to evidence, not an acceptance result.

## Product boundaries already agreed

- Rust owns the product runtime, native engine, MCP server, gateway and evaluator. Preserve documented and exercised JavaScript APIs; arbitrary native Node addons are excluded.
- One shared native app plus one MCP process per direct client is accepted. Report the full process topology, including gateway/helpers where present. Do not add a process per ordinary tool call.
- Browser and JavaScript facilities stay optional and lazy. Keep separate processes where permission, fault containment or lifecycle requires them; simplify duplication without merging unrelated session authority.
- Deliver a local signed release. Public notarization is outside this release.
- Target macOS 27 on Apple Silicon only (user decision, 2026-11-06). Development, E2E tests and benchmarks all use the one `mcu-macos-27` VM. Other macOS versions and Intel are deferred until the user asks for them.
- Use VM display coverage. Physical mixed-density displays and native 90°/270° rotation are outside this release; state that boundary in the final report.
- The paid benchmark authorization is $25 total across families, comparisons and retries. Recorded spend at pause was $0; reconcile the live ledger before resuming.
- Preserve observation freshness, one-use action authority, target identity, secure-field handling, intervention checks, Stop/Pause, cancellation, deadlines and refused/dispatched/verified/unknown outcomes. Uncertain actions must never be automatically replayed.

Update stale process-count language in requirements and the performance evaluator during execution. Update runtime guidance that still describes Swift/TypeScript as the intended production architecture through an explicit, reviewed migration change; do not silently rewrite unrelated instructions.

## Completion and control

Use the existing `docs/RUST-MIGRATION-TASKS.md` as the canonical migration tracker on the integration branch. Link the work packages below to its RM tasks; avoid inventing another independent status system.

For each package, record implementation state, focused verification, production integration and retired replacement separately. Each accepted result needs a source/build identity and an immutable evidence path. A conditional proposal may be recorded as unnecessary only with the artifact inventory and explanation proving why.

One implementation owner proceeds sequentially by default. Do not start agents from this plan. Any future delegation needs explicit authorization and disjoint ownership; builds and VMs still share their existing guarded queues.

After execution resumes, commit each coherent reviewed milestone and inspect status/diff and `git log --oneline -3`. Preserve unrelated files. Do not auto-commit all worktrees or import whole branch histories. Merge/push/publication remain separate delivery actions governed by the user's authorization and repository instructions.

## Phase 0 Reconcile and protect the starting state

1. Re-read the current branch, status, worktrees, instructions, manifests and checkpoint. Create an isolated execution worktree from the preserved integration head; leave main and the other chat's untracked documents intact. Include these planning documents explicitly in the execution branch.
2. Record refs and patch identities for every saved worker head. Compare each with the integration branch: already integrated, needed dependency, adaptable implementation, superseded implementation, or unresolved WIP. Preserve all heads until delivery and cleanup verification.
3. Inventory runtime entrypoints, process owners, protocols, catalog generation, image representations, search implementations and release artifacts. Map each public capability to one intended Rust behavior owner and its boundary adapters.
4. Inventory existing artifact stores, schemas and generators before adding any. Record a deletion candidate only with its replacement and independent acceptance test.
5. Freeze a baseline table for the exact current source: schema/documentation/output bytes, capture encodings and copies, search IPC bytes, definitions per operation, package components and process topology. Runtime baselines run later inside the VM using identified product bytes.
6. Characterize the known failed public paths with the existing evidence and narrow fixture runs where needed. Fix only blockers needed to observe or exercise the foundation. Preserve the original failures; a broken baseline cannot lower acceptance requirements.
7. Reconcile the test runner's production routing. Every result must identify Rust, legacy comparison, or an independent fixture. Legacy compatibility tests cannot silently select the old implementation and certify Rust.

**Deliverables:** branch/commit reconciliation table, capability-owner map, duplicate-responsibility inventory, baseline manifest and updated task dependencies.

**Exit:** every saved branch and proposed reduction has a disposition and an intended production owner. No full feature integration is required to pass this phase.

## Phase 1 Define the smaller shared foundation

Write failure inventories and independent fixture E2E scenarios before implementation. Establish the following boundaries in existing modules:

| Concern | Intended owner | What adapters may do |
| --- | --- | --- |
| Wire fields, defaults and structural bounds | One versioned operation contract | Map intentional public aliases and interface-specific differences |
| Native action authority and policy | App-owned Rust engine | Forward typed requests; preserve outcomes |
| Session and evaluator lifecycle | Existing session/runtime owners | Bind output to the correct session and evaluator generation |
| Documentation | Finite topic registry | Compose bootstrap, topic help and full recovery guide |
| Encoded capture bytes | Existing store extended for owned immutable artifacts | Materialize bytes or encode once at the client boundary |
| Search traversal and target registration | Native observation owner | Project matching results without changing authority |
| Release contents | Build-derived artifact manifest | Package, verify and sign the complete generation |

Start with the set-value contract pilot in work package C4. Use an existing supported schema and a small generator, not a new schema language or a broad abstraction framework. Prove that manual definitions decrease before expanding generation.

The architecture review must also address separate agent/session identity, explicit waiting feedback and portable action reports from the earlier consolidation plan. Carry these through the existing session/operator/result owners, without a second desktop engine.

**Exit:** one real operation exercises the shared contract through public interfaces, while independently authored E2Es preserve its existing behavior. The rules for new features are concrete enough to apply to pending commits.

## Phase 2 Implement the reductions before broad feature completion

Use the detailed [work packages](SIMPLICITY-FIRST-WORK-PACKAGES.md). The recommended order is C4 pilot, C1 documentation, C2 capture artifacts, C3 search projection, then C5 packaging disposition. C1 may proceed immediately after its topic/schema boundaries are agreed; it need not wait for broad contract generation.

Implement in the current Rust owners already preserved in the integration branch. Use TypeScript/Swift as a compatibility reference or an explicitly needed mixed-version boundary. Do not create a new optimized legacy runtime that will immediately be retired.

Each slice follows: failure inventory and E2E scenarios, smallest implementation, static checks/build, affected VM E2Es, evidence review, commit. Capture comparable before/after byte, allocation, latency and process measurements in the VM at this stage; run the applicable approved no-model performance lane before calling a foundational optimization accepted. Final performance validation repeats on the delivered composition. Bring in only the missing worker dependencies required for that slice. If a foundational path fails, fix that path before adding broader features.

Remove duplicate helpers, redundant conversions and obsolete definitions inside each verified slice immediately; preserve their baseline evidence. Broad legacy-runtime deletion waits for replacement coverage, but local simplification does not wait for the whole migration.

Capture artifacts and search filtering must preserve their public formats, privacy and observation rules. Keep bounded compatibility fallback only where an actually supported older peer needs it. Assign that fallback an owner and removal condition.

C5 requires a shipped-file decision before code changes: the Rust cutover may eliminate the six Node bundles the original proposal targeted. In that case, remove them from the intended shipping graph and retain manifest-driven packaging; record chunk splitting as unnecessary with evidence. Browser extension JavaScript or embedded QuickJS scripts do not by themselves imply that Node runtime splitting is useful.

**Exit:** the shared patterns are implemented and verified on representative public paths. Remaining features can use them without adding parallel schemas, broad automatic documentation, base64 through internal JSON, or full-tree search transport.

## Phase 3 Adapt and complete the remaining features

Review each pending patch against the simplified foundation before integrating it. Preserve useful behavior and tests; rewrite adapters or reject a duplicated implementation where appropriate. A saved WIP commit is recoverable input, not a requirement to ship its architecture.

| Cohort | Required remaining behavior | Existing RM scope |
| --- | --- | --- |
| Lifecycle and recovery | Guardian, helper attestation, owner-death cleanup, startup admission, deferred polling, reconnect and cancellation | RM-090 and lifecycle prerequisites |
| Native input and desktop | Foreground-auto, keyboard selection, pinned scroll, modifier holds, window/system surfaces, Chrome/LibreOffice/GTK behavior | RM-040, RM-044 |
| Capture and perception | CaptureProbe diagnosis, marks/AX fusion, no-image behavior, popup/modal layers, OCR, recording and policy refresh | RM-025, RM-045 |
| JavaScript and browser | Persistent state/reset, documented utilities, output limits, browser API mappings, dialogs, transfers, downloads, tracing and recording | RM-050–RM-053 |
| Workflows and scripts | Saved workflows, teach, per-step authority, bounded waits, structured scripts and least-privilege execution | RM-043, RM-044, RM-090 |
| Operator UI and setup | Timeline, thumbnails/previews, cursor/presence, waiting state, Stop/Pause, settings, health and real permission probes | RM-014, RM-060, RM-061 |
| Public delivery surfaces | Catalog/schema parity, CLI validation/output, doctor, direct MCP, gateway, Executor and installers | RM-012, RM-062, RM-063, RM-080, RM-081 |

Do not mark Chromium background drag supported until effect, focus and real-pointer evidence demonstrates it. A guarded unsupported result is honest but does not count as completing a required capability.

For every cohort, review cross-session ownership and resource cleanup, then run the mapped focused suites. Preserve useful tests as independent oracles; do not rewrite them simply to agree with the new result. Do not report capabilities complete from schema checks alone.

**Exit:** every required capability has a Rust production owner, a compatible public contract, independent effect/readback evidence and no hidden legacy runtime fallback.

## Release validation and completion

Continue with the [release gates](SIMPLICITY-FIRST-RELEASE-GATES.md), covering phases 4–7: full candidate verification, legacy retirement, final-source compatibility, performance and bounded paid evaluation, signed delivery and protected cleanup. The gate document contains the command examples and final completion checklist.

The [implementation work packages](SIMPLICITY-FIRST-WORK-PACKAGES.md) specify each reduction's implementation sequence, failure cases, E2E scope, metrics and rollback. Apply those patterns to incoming features before integration.
