# Rust migration release gates and delivery

Continue from the [simplicity first execution plan](SIMPLICITY-FIRST-EXECUTION-PLAN.md) after its shared foundations and feature integration gates pass. See the [work packages](SIMPLICITY-FIRST-WORK-PACKAGES.md) for reduction-specific acceptance. All commands below describe future authorized execution; planning has not resumed implementation.

## Phase 4 Verify the complete candidate before retirement

1. Finish host source checks, guarded Rust formatting/Clippy, eval typecheck and signed universal packaging. Check the catalog against the newly built binary.
2. Rerun the five originally failing suites: protocol, permissions, CLI, doctor and rust-app. Include their real native/fixture dependencies. Diagnose CaptureProbe with safe error information and an independent capture oracle; stored grants are insufficient.
3. Run the full ordinary matrix on macOS 27 against one immutable candidate. Include direct MCP and gateway coverage, real browser connections, operator UI artifacts, reset/disconnect/crash cases and all retained behavior.
4. Exercise package-only clean installation into the existing guest test environment, upgrade and rollback. Do not create another VM. Verify signatures, helper placement, entitlement/identity stability, executable entrypoints, manifests, browser registration and retained permissions.
5. Verify rollback terminates the candidate's owned work and restores the previous complete package/config generation without replaying uncertain actions. Keep saved user data and the frozen baseline intact.
6. Audit all skipped/aliased suites and runtime selection. Require every in-scope obligation to map to a passing result. Explain allowed exclusions explicitly.

**Exit:** a complete pre-retirement acceptance set tied to exact product bytes. This is the gate for deleting replaced runtime source.

## Phase 5 Retire replaced code and prove the final source

Recover the exact retirement inventory referenced by the checkpoint at `/tmp/mcu-retirement-ae5061f5.md`, `.json` and `.tsv`. If any are missing, reconstruct the inventory from source and reviewed dependencies; do not infer deletion targets from filenames.

For each removal, show the replacement, the accepted E2E, remaining imports/build references and whether the file is runtime, fixture, development client, packaging or research. Remove redundant runtime and compatibility paths in small reviewed commits. Preserve independent fixtures, historical evidence, baseline bytes, development tools and prepared benchmark environments.

Inspect packaged and live product dependencies. No external Node/Bun or legacy Swift worker should be needed by a migrated product episode; dev runners and platform libraries are classified separately. Remove obsolete copy lists and legacy default launchers as their replacements pass.

Rebuild from the retired-source tree. Rerun the full ordinary macOS 27 matrix and installation/rollback checks because the source and packaging changed. Then run the declared compatibility matrix on existing macOS 14, 15 and 26 guests sequentially. Its minimum scope includes startup, real permissions/capture, native actions, browser/JS paths, public interfaces and install/rollback; run the full ordinary matrix on any OS whose change scope or uncertainty requires it. The report must list exact selected suites per OS.

Verify both Mach-O architectures and signatures. Distinguish universal-binary build verification from runtime architecture coverage; an Apple Silicon VM does not prove execution on Intel.

**Exit:** final source/build receipts, complete macOS 27 results, explicit supported-OS coverage and a distribution inventory proving the retired runtime is absent.

## Phase 6 Measure performance and task cost

Run no-model performance gates against the final signed product, then bounded paid evaluation. Use the existing VM lanes, exact baseline/candidate bytes and the same task/configuration inputs. Separate app-cold, MCP-start and warm-session measurements.

Preserve the existing requirements, except for the explicitly accepted process-count amendment:

| Gate | Required result |
| --- | --- |
| Incremental product build after one crate edit | Under 10 seconds; actual product edit/rebuild receipt, not a no-op |
| Direct MCP readiness | p95 under 50 ms; retain the documented measurement boundary |
| Warm gateway overhead excluding tool work | p95 under 2 ms using correlated request spans |
| Telemetry producer | p95 under 0.25 ms/event; no action-path disk I/O |
| Product processes | One shared app plus one MCP per direct client; report all extra lazy helpers/gateway processes |
| Runtime dependencies | No external Node/Bun in product execution |
| Headed idle behavior | Flat idle CPU/wakeups and direct evidence that the display link parks |
| Memory | Physical footprint with allocator/graphics attribution; RSS only as supplemental data |
| Behavior and interface budgets | No regression against retained fixture contracts and applicable existing budgets |

Keep existing specialized action/capture regression criteria. Do not loosen limits to make a new architecture pass. Missing profiler or correlation evidence is blocked, not zero overhead. If a fixed gate cannot be met, report the measured shortfall and proposed correction.

For C1–C5, collect the specific before/after measures in the work packages. Compare like-for-like source, toolchain, architecture, image dimensions, fixture state and dependency sets. Report sample counts, failures, p50/p95 and variance where appropriate. Do not infer billed tokens from JSON byte counts.

Proposed $25 allocation: up to $5 for smoke coverage across the three benchmark families, $15 for controlled baseline/candidate task comparisons, and $5 reserve for corrections/retries. These are allocations within the existing cap, never additional caps. Set run limits to the remaining balance and reserve estimated costs before calls; unknown/unreadable spend stops further paid work. Use the shared durable ledger.

Keep model/version, task set, prompt, image detail and tool profile fixed for comparisons. Record completion, correctness, input/output/image tokens, documentation output, calls, retries, latency and cost. Break total time into preparation, model, queue, server/worker, settling, grading and teardown.

Use the project-local credential without displaying or committing it. Do not revoke a pre-existing shared key as cleanup; only retire a dedicated run-created credential when authorized. Stop after the bounded comparison and reserve are exhausted; the historical instruction to iterate until scores stop improving is not an unlimited run authorization. An insufficient budget leaves evaluation incomplete rather than justifying a fabricated pass.

**Exit:** reproducible performance report, proposal-specific measurements, bounded evaluation results and a reconciled spend ledger.

## Phase 7 Deliver and clean up

Prepare the exact local signed release, checksums, install/upgrade/rollback instructions, compatibility matrix, supported JavaScript surface and release notes. Update the canonical tracker and link final evidence. Include an explicit disposition for all five reduction proposals.

Prepare a reviewable merge/push result under existing authorization. Use `gh` for GitHub reads and SSH for Git transfers. Do not infer publication authorization from this planning request. If merge resolution changes source, rerun affected gates; rebuild and bind final evidence to the delivered commit. Verify the actual remote/delivered SHA after authorized Git operations.

Retire disposable worktrees only after their unique source is reachable from preserved commits and their evidence/environments have verified destinations. Use `bun run vm maintain --plan --worktree <path>` and the documented digest-guarded workflow. Preserve main's canonical path, baseline archives, recovery tools and benchmark environments. Stop all four VMs and confirm no owned test/build processes remain.

**Exit:** delivered artifact and source identity agree, all in-scope gates pass, each conditional item has evidence, authorized remote state is verified and cleanup readback is saved.

## Verification commands and evidence

Commands are examples for the reconciled execution branch. Confirm that branch's live manifests and runner flags first; main and the paused branch have different production entrypoints.

```sh
# Host source checks and guarded build only
bun run check:source
python3 scripts/cargo.py check --locked -p <changed-crate>
bun run check:rust
bun run build
bun run check:catalog

# Preview coverage without booting
bun run vm verify --plan --suite protocol --suite permissions --suite cli --suite doctor --suite rust-app

# Focused production acceptance in the existing guest
bun run vm verify --os 27 --suite protocol --suite permissions --suite cli --suite doctor --suite rust-app

# Complete ordinary matrix
bun run vm verify --os 27 --all
```

The VM workflow owns eval typecheck, packaging preparation, guest readiness, E2Es, export verification and shutdown. Use the current branch's receipt reuse commands only when all source/output/toolchain identities match. Source checks must finish before boot. Do not run E2Es, fixtures, installation or UI activation on the host.

Each accepted package retains: source/build manifest, selected-suite list, fixture effects and refusal results, privacy-safe transcripts/screenshots, output or schema comparisons, resource/latency counters, exit codes and reproduce instructions. Keep the immutable session report as the index; do not replace older failures with a new convenience summary.

## Final completion checklist

- [ ] Shared foundations simplified before remaining feature integration.
- [ ] C1 documentation, C2 capture artifacts, C3 search projection and C4 contract pilot accepted; measured expansion decisions recorded.
- [ ] C5 shipped-artifact decision accepted; relevant packaging work verified.
- [ ] Every in-scope native/browser/JS/workflow/UI/delivery capability accepted in Rust.
- [ ] Full final-source matrix, compatibility, install and rollback evidence complete.
- [ ] Replaced runtime code removed with independent contract coverage preserved.
- [ ] Fixed performance gates and bounded task-cost evaluation complete.
- [ ] Signed artifact, final source, checksums and reproduction instructions agree.
- [ ] Authorized Git delivery and protected cleanup verified; all VMs stopped.

No unchecked in-scope item is described as finished. Optional experiments in the work packages are future improvements, not silently included release promises.
