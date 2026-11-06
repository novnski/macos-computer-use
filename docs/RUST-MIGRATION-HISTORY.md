# Rust migration: earlier checkpoints

Moved from [the task tracker](RUST-MIGRATION-TASKS.md). These are historical records, not current state.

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

