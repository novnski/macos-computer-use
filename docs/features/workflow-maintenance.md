# Workflow maintenance

Use `bun run vm status`, `bun run vm verify`, and `bun run vm maintain --plan`.
The existing `run`, `refresh`, `stop`, recovery and capped benchmark commands remain available.
Read [VM recovery and invariants](reusable-vm.md) before VM operations.

## Verification

`verify --plan` reads tracked changes and untracked source, computes SHA-256 identities,
and prints exact suite selection without booting. Default coverage includes workflow,
maintenance, native fixture and Rust foundation E2Es. Changed E2E entrypoints add their
ordinary suite; unknown/runtime changes broaden to the full ordinary matrix. Explicit
`--suite name` requests focused coverage and the result says selected. `--all` selects
the canonical ordinary matrix shared with the low-level runner. Benchmarks and performance
lanes are manual; `--suite rust-action-perf --approved --max-usd 1` includes its paired lane.
The cost cap records authorization for a manual lane; it does not estimate local compute.
Paid benchmark families use the existing capped `vm bench 15` entrypoint.

Host check, Rust lint, eval typecheck and build finish before boot. Signed worker, runtime
inputs and test helpers sync with content checksums. Host research, Git history, Cargo
outputs and old evidence do not travel. Guest grant/approve/display helper executables have one
bounded cache entry per role, keyed by source, producer, Swift compiler, SDK and architecture;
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
