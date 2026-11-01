# Main consolidation checkpoint

Prepared 1 November 2026 at the user's request to commit and push all saved work into main, then remove every other branch and linked worktree.

This is a consolidation of implemented and unfinished work. The simplicity-first plan remains the next implementation objective. Consolidation does not certify the migration, runtime acceptance or release performance.

## Source preservation

The planning overview, five complexity-reduction briefs and three execution-plan documents are committed. The paused Rust integration checkpoint at `181f09d3` is merged into main.

Remaining unique WIP changes from native recovery/input/perception, browser actions/services, operator UI, the production catalog and release-performance work are integrated. Shared-file conflicts preserve the newer root session ownership, health handling, Stop/Pause policy and workflow cleanup.

Earlier branches contain many cherry-picked or rebased versions of the same work. Original branch heads are retained in main's ancestry after source reconciliation; they are not blindly reapplied over their newer replacements. The branch manifest identifies every original head. Both safety stashes are retained through their commit ancestry, including the untracked-file parents.

Before consolidation, all refs and stash history were also saved in the verified local bundle:
`/Volumes/iulianT7/mcu-vm/consolidation-20261101/pre-consolidation.bundle`.

Detailed local inventories, commit reconciliation, stash-successor diffs and logs remain in that same evidence directory. No secrets or environment files are part of the new source changes.

## Integration corrections

- Preserve both the precise native AX modules and the new selection/structural-identity modules.
- Combine targeted capture cancellation with existing Stop/Pause policy and teaching cleanup.
- Integrate operator ActivityControl with existing health/session dispatch and telemetry outcome reporting.
- Pass the observed application's target key into display capture's revised cancellation contract.
- Align Security-framework FFI declarations and the signing-information pointer type.
- Update the independent owner-crash E2E's Status type for the existing activeRequests wire field.
- Apply repository formatting, remove a now-unused internal key forwarding wrapper and name the marks-fusion result type.

No unit tests were added. Unfinished feature wiring remains visible rather than being represented as an accepted release.

## Validation

- `bun run build`: passed; Rust app build ID `7d0297ff0323a543`, local architecture (`universal: false`), plus eight E2E support artifacts.
- `bun run check`: passed, including TypeScript/source checks and production Rust catalog budgets. Biome reported 15 warnings and 68 informational diagnostics.
- Rust formatting: passed.
- Strict Rust Clippy: failed on the unfinished `resolve_visual_element_id` binding. An earlier pass also identified unfinished browser resource-marker/manager interfaces and lint in that saved WIP. These are preserved, not hidden with blanket lint suppression.
- VM E2Es: blocked by the required strict-lint prerequisite; no new runtime acceptance is claimed and no guest was booted for this consolidation.
- Staged file-size and whitespace checks passed; no changed authored file exceeds the repository's 20 KB limit.
- Added-source filename/key-pattern scan found no credential files or key material. This is a bounded check, not a security audit.

Build/check logs are stored under `/Volumes/iulianT7/mcu-vm/consolidation-20261101/`. The build ran against the integrated source plus the recorded integration corrections before their final commit; it is compilation evidence, not an exact-final-release acceptance receipt.

## Cleanup and resuming work

The user authorized removal of all non-main local and remote branches and all linked worktrees. Cleanup followed verified push of `23185018bb4d8218a62faa39a7116bf133ee308e`, containing every original branch/stash head. GitHub readback matched the local commit.

The 19 linked worktrees had no uncommitted source. Their 33 untracked dependency links pointed to the primary checkout's node_modules or eval/node_modules. Unlinking those entries must preserve both targets. Each worktree was re-inventoried and removed through the repository's guarded maintenance flow. The primary checkout and its artifacts, research, prepared evaluation environment, baseline archive and VM recovery tools are retained.

After cleanup, old checkpoint worktree paths and branch names are historical references. Use current main plus this report and the branch manifest. Original source can be inspected with `git show <recorded-head>:<path>`; do not recreate all old worker branches to resume the simplicity-first plan.

The earlier planning documents' first inventory phase is partly satisfied by this consolidation. Architecture simplification, final runtime verification, performance acceptance and signed delivery still require execution.

## Verified cleanup result

- Removed all 19 linked worktrees; only the primary main checkout remains.
- Deleted all 30 non-main local branches and all three non-main remote branches. GitHub lists only main.
- Removed 33 dependency symlinks while preserving the primary node_modules and eval/node_modules targets.
- Both safety-stash entries were dropped only after their complete commit ancestry was verified in pushed main.
- Every original branch head in the committed manifest remains reachable from main.
- All four project VMs are stopped. No paid benchmarks or host installation ran.
- Detailed before/after inventories and per-worktree guarded removal receipts remain in the external consolidation evidence directory.
