# Workflow maintenance

Use `./scripts/mcu-dev vm status`, `bun run vm verify`, and `bun run vm maintain --plan`.
The existing `run`, `refresh`, `stop`, recovery and capped benchmark commands remain available.
Read [VM recovery and invariants](reusable-vm.md) before VM operations.

## Prepare now, verify later

`bun run vm prepare` runs the required host checks and build without booting or refreshing
a VM. It prints an immutable `prepared.json` path. This proves preparation only, not runtime
behavior. Continue later with:

```sh
bun run vm verify --prepared /absolute/session/prepared.json --suite native-distribution
```

The Rust developer driver owns the v2 preparation receipt. `mcu-dev preparation inputs` hashes the dependency trees and tool versions. `seal` binds the five successful check logs to the source and build outputs. `reuse` recomputes those bindings before handing off to the guest. The VM coordinator supplies its actual Bun version and process architecture. Existing v2 receipts work with either implementation.

All selected suites share one refreshed VM session. `--all` selects the complete ordinary
matrix. Use `--plan` to inspect the selection without executing it; the actual run validates
the preparation before any guest work. `bun run vm prepare --prepared <path>` validates an
existing preparation without starting a VM or repeating checks/build. `vm check` remains
compatible with the host-only preparation path.

Reuse checks the checkout, tracked/untracked source bytes, product bytes/modes/link targets,
dependency bytes, Bun/Node/Rust/Swift/SDK identity, relevant build configuration and successful
check-log hashes. Changed or missing inputs refuse reuse; run `prepare` again. Dependency links
outside their dependency tree are not reusable. No timestamps or Git commit alone authorize
reuse. A later guest receipt links the original preparation and retains new build provenance;
guest permissions, readiness, fixture cleanup and shutdown still run normally.

Preparation can also be reused with `vm bench 27 --prepared <path> ...`. Repeat `--suite` to
run benchmark families serially in the same canonical VM, with one aggregate `--max-usd` cap:

```sh
bun run vm bench 27 --suite macarena --suite osworld-port --max-usd 5 --approved --plan
```

The example only prints a plan. Executing benchmarks still requires explicit authorization
and a cap. The first baseline restore is followed by one product sync; families retain normal
per-episode cleanup/readiness. The next family receives only the remaining budget. Missing
spend evidence, infrastructure failure, a stopped run or cap exhaustion stops the batch.
`benchmark-batch.json` records each run, spending and completion; partial batches are not passes.
Resume one family at a time. Historical 2026-10-23 timings and the implementation failure
inventory are in [the consolidation plan](../rust-migration/consolidation-plan.md).

## Verification

`./scripts/mcu-dev vm verify --plan` reads tracked changes and untracked source, computes SHA-256 identities,
and prints exact suite selection without booting. Default coverage includes workflow,
maintenance, native fixture and Rust foundation E2Es. Changes to recognized E2E entrypoints
and mapped implementations add their owning suites. Shared or unknown inputs select the
full ordinary matrix. Explicit `--suite name` selects just that suite and its declared
prerequisites, including when the working tree also contains other changes. Repeat the flag
to run several suites with one build and one guest startup. `--all` selects
the canonical ordinary matrix shared with the low-level runner. Benchmarks and performance
lanes are manual; `--suite rust-action-perf --approved --max-usd 1` includes its paired lane.
The cost cap records authorization for a manual lane; it does not estimate local compute.
Paid benchmark families use the existing capped `vm bench 27` entrypoint.

Host check, Rust lint, eval typecheck and build finish before boot. Signed worker, runtime
inputs and test helpers sync with content checksums. Host research, Git history, Cargo
outputs and old evidence do not travel. The Rust developer driver compiles the guest helpers with `guest-helper ROLE SOURCE EVENTS`. Each role has one
bounded cache entry, keyed by source, producer, Swift compiler, SDK and architecture;
binary hashes are verified on every reuse. Corruption rebuilds, a compile failure fails.
DONE polling runs every second; storage sampling stays bounded at five-second intervals.
Logs expose boot, tool/source/product sync, readiness, export verification and acknowledgement
phase timings. Sessions retain `source-snapshot.json`, `build-provenance.json`, a copy of the
Rust product manifest, `result.json`, and the exact coverage. Source drift invalidates a run.
`last-result.json` is only a convenience pointer; immutable session evidence is retained.

## Storage ownership

Status inventories every registered checkout, compiler/cache ownership, four VM disks,
artifact export quotas and the latest result. Aggregate checkout budgets are 32 GiB artifacts,
8 GiB research, 8 GiB build, 4 GiB dist, 8 GiB node_modules, 4 GiB prepared eval environment,
and 2 GiB eval vendor inputs. Existing compiler, VM, export and session budgets also apply.
Allocation totals can overcount APFS shared extents; available-volume space is the actual
reclamation measure. Legacy evidence is pinned and visible; it is never silently expired.
A quota blocks new work and asks for preservation/archive rather than deleting evidence.
Bun keeps its normal copy-on-write dependency installation; mutable Cargo targets stay private.

## Protected worktree retirement

Preview with `bun run vm maintain --plan --worktree /absolute/checkout`.
A primary checkout, changed/untracked source, ignored evidence, produced artifacts, secrets,
prepared environments or evidence links blocks removal. Preserve those outside the retiring
checkout, verify the destination, and preview again. There is deliberately no automatic
archive or deletion policy for unique reports, screenshots, logs or traces.

Only target outputs, dependencies, Swift cache and .DS_Store are recognized as reproducible.
An unblocked preview has a SHA-256 approval digest. Pass the reviewed digest to
`bun run vm maintain --retire /absolute/checkout --approved-sha256 <digest>`.
The plan is recalculated, the shared workflow lease excludes sessions, all VMs must be stopped,
and the Cargo queue lock excludes live builds. Git removes only that registered worktree.
A stale digest or preservation blocker fails before removal. Never remove a worktree with
raw `rm -rf` or treat `.gitignore` as permission to lose data.

## Repeatable verification evidence

`workflow-maintenance` runs inside the VM. It exercises the actual CLI against a synthetic
Git repository/worktree, verifies unique ignored evidence and environment protection,
approval mismatch and successful safe retirement, canonical suite selection, source drift,
and real Swift helper compile/reuse/invalidation/corruption/failure. Its result and helper
cache events are exported through the existing verified artifact receipt protocol.
