# Rust builds across worktrees

The native entry point is `./scripts/mcu-cargo`. The standalone Rust policy is in `crates/mcu-cargo`. A cold host compiles this fixed, dependency-free tool with the pinned compiler into the worktree’s Git metadata directory. A separate bootstrap lock limits concurrent policy compilation while status queries can still inspect an active Cargo build. User-selected Cargo commands always use the permanent repository admission lock. The guest developer executable embeds the same policy. Older `python3 scripts/cargo.py` invocations forward to it.

## Current default: shared Cargo fork (6 November 2026)

`./scripts/mcu-cargo` now prefers installed
[huacnlee/cargo](https://github.com/huacnlee/cargo), validated at **0.102.0-9**,
without mbx underneath it. Rust is pinned to **1.99.1** (also the workspace minimum), which passes the shared release graph.
Atomic update calls use the compiler’s `try_update` name; ordering and closure logic are unchanged. Existing Bun build,
check, packaging and VM commands keep using the guarded entrypoint.

The fork owns project intermediates under `~/.cargo/targets/<project>-<identity>`
and dependencies under `~/.cargo/targets/shared-deps`. On this Mac that store is
linked to `/Volumes/iulianT7/workspace/.cache/cargo-targets`, shared with PINK and
pink-ui. Checkout binaries still appear under `target/`. Keep the SSD mounted.
The fork handles build-unit locks, cross-worktree reuse and automatic collection.
No Blaze integration is used.

Rust 1.97.1 failed reexported procedural macros in the fork's release layout
(E0463 in tokio, foreign-types and futures-util). Rust 1.99.1 passes the same
shared release compilation. No compiler wrapper, release-sharing exception or
profile change is installed. The original toolchain remains available for explicit
historical verification; the fork's stock-Cargo fallback follows the current pin.

The repository queue, compiler cancellation, 4 GiB reservation and free-space
floor remain. The 32 GiB project cap includes this project's intermediates,
checkout outputs, Swift cache and retained legacy cache; other projects' shared
artifacts are reported but do not consume this project's cap. Shared-store disk
headroom is checked live. Runtime samples scan project-owned output and read
filesystem free space; full shared byte counts are collected before/after.

`build:status` reports the backend, shared store, project bytes and total bytes.
`build:gc` explains that the fork collects automatically; it does not invoke mbx
or delete another project's artifacts. Custom target/config overrides still fail
before compilation, because the fork ignores target overrides.

`MCU_BUILD_CACHE=0` uses stock Cargo from the project's rustup toolchain.
`MCU_BUILD_CACHE=1` explicitly selects the existing mbx integration with stock
Cargo, for its retained guest-only E2E. Without the fork installed, the legacy
fallback below remains available. `.git/mcu-build-last.json` records the selected
backend and the real command result. Existing staged application work is unrelated
to this build-tooling change and must be preserved.

## Legacy mbx reference

The following historical policy and E2E apply to the explicit legacy backend.
The current fork owns shared intermediates instead of private compiler targets;
its shared store is the deliberate exception to the legacy no-symlink rule.

Research date: 22 October 2026. This project pins Rust 1.97.1.

## Failure contract (written before implementation)

The verification boundary is the public build command, real Cargo/mbx processes,
and independent Git worktrees. No unit tests. UI and verification fixtures run
inside a reusable VM; compilation itself may run on the host.

- Linked checkouts must queue behind one compilation owner, including plain-Cargo
  fallback. Timeout and cancellation must never kill another worker.
- The permanent advisory-lock file must not be unlinked. A crashed parent must
  not release admission while its compiler children are still running.
- Targets remain private, without symlinks or overridden intermediate directories.
  A changed source must rebuild; a failed compiler must retain its exit status.
- Cache restoration must not overwrite another checkout's mutable outputs or
  introduce a hardlink that a later compiler write could corrupt.
- Cache collection may touch only this repository's disposable action store.
  Never adopt targets, change global Cargo settings, collect LUNA's cache, or
  delete source, applications, evidence or user data.
- Compiler-created child directories may disappear during accounting. Ignore only those
  ENOENT samples; roots disappearing during a sample, permissions and other read failures
  still fail closed. Initially absent targets remain valid empty storage.
- Invalid options, unknown cache versions, external paths, unreadable storage
  accounting, insufficient free space and exhausted budgets fail before building.
- Bound aggregate storage over every registered worktree, reserve growth before
  admission, monitor it during builds and record before/after evidence. A sampled
  guard is not a filesystem quota; brief overshoot is possible between samples.
- Release compilation, packaging, signing and source provenance must remain
  equivalent. A warm no-op alone is not proof of cross-worktree cache hits.

## Research and choice

Today a single checkout uses about **6.6 GiB** in `target/`, including **2.9 GiB**
of incremental state. Plain Cargo has no aggregate worktree budget or queue beyond
its own per-target locks. Registry downloads are already shared by Cargo; compiled
outputs and incremental state are different caches.

| Option | Evidence and decision |
| --- | --- |
| [Cargo caches](https://doc.rust-lang.org/cargo/reference/build-cache.html) | Keep final and intermediate outputs private to each checkout. Sharing a mutable target adds locking and output ownership problems. Cargo's automatic GC currently covers downloads, not target artifacts. |
| [mbx 1.26.0](https://github.com/jdx/mr-boxington/releases/tag/v1.26.0) | Installed and already verified in the referenced LUNA work. Reuse this executable with a separate bounded MCU action store. Preserve Cargo incremental mode, source paths, OUT_DIR paths and Apple's linker. Disable managed targets, hardlink restore and incremental seeding. New seeding requires a newer compiler; no toolchain migration here. |
| [sccache 0.18.0](https://github.com/mozilla/sccache/blob/v0.18.0/docs/Rust.md) | Incremental Rust compilations and linker-invoking crate types have limitations. Avoid a second cache or daemon layered on mbx. |
| [kache 1.2.2](https://github.com/kunobi-ninja/kache/releases/tag/v1.2.2) | Credible alternative with APFS cloning and compiler coordination. No evidence it beats mbx on this project; trial separately rather than stacking wrappers. |
| [Cargo debug guidance](https://doc.rust-lang.org/cargo/guide/build-performance.html) | Use workspace line tables and no dependency debug information for development; provide a full-debug profile. Preserve release LTO, optimization, signing and performance verdicts. |
| Native shared Cargo cache / alternate backends | Cargo's cross-workspace-cache work is still experimental. Nightly Cranelift changes the compiler/runtime tradeoffs; Linux Wild is not a macOS linker replacement. Neither is required for this fix. |

The referenced chat is **Count pending tasks** in LUNA. Its measured results belong
to LUNA, not this project. This implementation does not edit that repository or its
global 20 GiB action store. Upstream speed claims are not MCU measurements.

## Daily workflow

```sh
# First feedback while editing: only the affected Rust graph, no app/VM startup.
./scripts/mcu-cargo check --locked -p mcu-protocol
./scripts/mcu-cargo check --locked -p mcu-engine

# Build the development workspace only when executable outputs are needed.
bun run build:rust

# End of coding session: checks, release packaging, one VM, evidence, automatic stop.
bun run vm run 27 rust-build-cache rust-foundation native

# Storage inspection and disposable compiler-cache collection.
bun run build:status
bun run build:gc

# Full local-variable debug information (creates a separate target/debugging profile).
./scripts/mcu-cargo build --locked -p mcu-server --profile debugging
```

Normal `bun run build`, `build:rust` and `check:rust` use the guard automatically.
The Python file uses only the standard library for POSIX advisory locking and
process groups; it adds no Python environment or package dependency. Invoke it
from the worktree root, using that worktree's script. Do not run plain Cargo for
build/check/clippy, point several worktrees at one target, or run `cargo clean`
as a routine speed fix. Formatting and metadata commands also use the guard.
No CI configuration currently exists in this repository, so this change adds no
hosted cache upload, remote service or paid storage dependency.

Each worktree keeps `target/` and its `build/swift-cache/`. The compiler action store
is `~/Library/Caches/macos-computer-use/rust/<Git-common-directory-hash>/`.
Linked worktrees use the same hash, permanent `.git/mcu-build.lock`, and budgets.
An unrelated repository clone has an independent budget/cache; do not create clones
to bypass the worktree policy. Cargo's registry/toolchain downloads remain shared
through its existing Cargo home; they are not copied per worktree or into VMs.

| Policy | Default |
| --- | --- |
| Concurrent heavy Cargo commands per linked repository | 1; edits remain concurrent |
| Queue wait | 900 seconds; `MCU_BUILD_WAIT_SECONDS=0` fails immediately; maximum 3600 |
| Action store after collection | 8 GiB, checked before and after commands |
| All registered worktrees' targets + Swift caches + MCU action store | 32 GiB |
| Admission reservation | 4 GiB below the aggregate ceiling and above the free floor |
| Free-space floor | 50 GiB, or 10% of a smaller volume's capacity |
| Monitoring | Two-second samples; stop the owned process group on violation |

For a known small graph, `MCU_BUILD_RESERVE_GIB` explicitly selects a reservation
from 0.25 through 16 GiB (default 4). It changes admission headroom only, never
the aggregate ceiling or free-space floor, and appears in the report. Keep the
default for this project's full workspace/release builds. The standalone guest
cache fixture uses 0.25 GiB because its entire standard-library-only graph is
under 10 MiB. Non-finite and zero values are rejected. No guest disk resize or
removal of operating-system files is needed to run it.

Numbers count `max(logical bytes, allocated blocks)` per file, conservatively
charging APFS clones/hardlinks more than physical unique storage. The 32 GiB
ceiling is an admission/monitoring policy, not a kernel disk quota. A fast write
can overshoot between samples. Other repositories, registries, SDKs, application
data, old QA artifacts and VM disks have separate storage owners; this guard does
not silently delete or budget them. New worktree registration during an admitted
command is discovered on the next sample.

Admission returns **75** for a busy zero-wait queue, timeout or exhausted disk
budget; invalid policy/path/tool errors return **2**. Compiler failure codes are
preserved and never automatically retried. Ctrl-C/SIGTERM stops only the admitted
compiler process group; queued cancellation leaves the owner alone. Do not unlink
the lock file, including after a crash. A child inherits its open lock descriptor.
The kernel releases it after the last inheriting process exits. Inspect owner PID
and commands before stopping an abandoned process; never kill every Cargo process
on the machine. Same-checkout packaging commands should not run concurrently;
independent workers must use independent worktrees.

`MCU_BUILD_CACHE=auto` uses installed mbx 1.26.0, or plain Cargo with a visible
notice when absent. `=1` requires mbx; `=0` explicitly bypasses it while keeping
the queue and aggregate guard. An installed unverified version is rejected in
cache mode. No automatic installer, global shim, compiler upgrade, path remapping,
managed-target adoption or remote-cache upload is performed. The installed
Apple Silicon 1.26.0 archive was verified by the LUNA installation workflow:
`mbx-aarch64-apple-darwin.tar.gz`, SHA-256
`5927803d54f313600f7c6792369867eb26f9dfaa909b04fb5727efcf0d17b0b7`.
For another machine use the [pinned release](https://github.com/jdx/mr-boxington/releases/tag/v1.26.0)
and verify its archive before installation; do not run `mbx setup`.

## Collection, evidence and recovery

The wrapper collects oversized MCU action-store objects before admission and
after compilation. It disables mbx's other automatic collection tiers. A failed
collector prevents admission; targets are never adopted, moved or removed.
`build:gc` explicitly collects only this disposable action store. It preserves
warm Cargo targets, source, signed apps, fixture state and evidence. Old debug
variants remain until a deliberately scoped cleanup; changing a profile does
not reclaim their existing bytes.

The last command report is `.git/mcu-build-last.json` in the Git common directory;
the last collection is `.git/mcu-cache-last-gc.json`. Reports include command,
exit, timing, limits and per-path before/after storage. These are local diagnostics,
never part of the distributable app. A queued command reports its owner regularly.

If the aggregate guard refuses admission, inspect `build:status`, run `build:gc`,
then retire finished worktrees only after preserving their source changes and
evidence. Removing a worktree must use Git's scoped lifecycle, not a broad `rm`
over workspaces. Keeping unlimited private outputs cannot fit a fixed SSD budget.
Do not delete targets currently owned by another command, caches shared by LUNA,
dictation models, VM recovery tools, or historical results.

The explicit `rust-build-cache` E2E creates disposable Git worktrees and a real Rust
dependency/binary fixture in the guest. It verifies cache restoration, changed
source outputs, compiler failure, aggregate/symlink rejection, collection
preservation, queue waiting/cancellation and crashed-parent locking. It writes
`artifacts/rust-build-cache/result.json` and command logs, then removes only its
own temporary worktrees/cache. The VM boot shares the compiler and mbx read-only
for this suite; no registry download, private key, Cargo credential or extra VM
is needed. The ordinary `rust-foundation` and `native` suites verify the packaged
build separately. The runner also exports the verifier's JSON/log files into its
host exchange session under `rust-build-cache-artifacts/` before stopping the VM.
See the measured report under `artifacts/rust-build-workflow-2026-10-22/`.
