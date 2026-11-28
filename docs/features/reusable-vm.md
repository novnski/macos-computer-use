# One reusable macOS 27 VM

Installed-worker verification checks the built app's designated signing requirement before booting the guest. An ad-hoc bundle can use the private `native-distribution` gate. The normal installed-worker suites require their configured certificate-backed identity.

## Failure contracts (written before implementation)

1. Routine build, test, refresh and benchmark commands must never clone, pull, create or delete a VM.
2. `mcu-macos-27` is the only managed target.
   One job owns the VM workflow at a time, across checkouts. A busy owner fails immediately;
   a crash must not authorize a concurrent job or leave an unreported running guest.
3. Host checks finish before boot. E2E tests, fixtures, permissions and benchmarks run only in
   a headless guest. No host install, UI, password entry, TCC or VPN changes.
4. A refresh reinstalls the built product in place. It preserves guest OS, tools, SSH, TCC and
   signing identity. It must not mistake a process exit or missing suite for a passing result.
5. Changed application inventory or a locked benchmark desktop stops the run. Recovery is
   explicit and in place; it must never silently replace a disk or baseline a damaged guest.
6. Copy only runnable build and test inputs. Never copy Cargo targets, Git history, old build
   intermediates, old artifacts or a second VM disk into a guest.
7. Every session gate stops its VM even on failure/interruption and retains logs, timings,
   exact selected suites, build identity and a final machine inventory outside the guest.
8. Cleanup inventories and verifies stopped targets first, retains the one target and
   historical result artifacts, and measures actual filesystem free space before and after.
   APFS clone allocation totals are not a promise of recoverable space.
9. Swift compile reuse must invalidate on source/header, producer, compiler/SDK, architecture,
   target or flag changes. Verify cached binary bytes; a missing/corrupt cache recompiles. Store
   at most one entry per executable, never per feature/commit. Always re-sign/rebuild provenance.

## Policy

macOS 27 on Apple Silicon is the only target (user decision, 2026-11-06), to reach a stable
build sooner. `mcu-macos-27` is the only VM. It runs the E2E suites and hosts all three benchmark
families sequentially. Other macOS versions are deferred until the user asks for them, and their
VMs were retired. This replaces the older multi-version, two-test-VM, two-lab and golden-copy
workflows, including local operator scripts. A VM is never per feature, branch, suite or benchmark
family. No new version is downloaded or provisioned by a test command.

See [workflow maintenance](workflow-maintenance.md) for the three daily commands,
source/build receipts, storage ownership and protected worktree retirement.

## Daily commands

Finish a coherent feature/edit batch first. Then, from this checkout:

```sh
bun run vm prepare                                 # checks/build now; no VM
bun run vm verify --prepared /absolute/session/prepared.json --suite native-actions
bun run vm run 27 vm-workflow native native-actions  # core + the feature's suites
bun run vm run 27                                   # full ordinary matrix, sequential
bun run vm refresh 27                               # existing build; no rebuild
bun run vm status
```

`run` performs `bun run check`, `bun run check:rust`, `bunx tsc -p eval --noEmit` and
`bun run build` before boot. `native` is `bun run e2e`, executed INSIDE the guest. Don't
run that package command on the host. Suite names live in `scripts/vm-e2e-suites.ts`.
`verify --prepared` reuses those host steps only after checking an immutable preparation
receipt; it still refreshes and verifies the guest. See [workflow maintenance](workflow-maintenance.md).
Keep paired performance suites in one invocation because refresh clears guest artifacts.
The explicit capture-comparison lanes still need `scripts/stage-rust-capture-perf.ts` and a
plan bound to the current VM boot. Build first, prepare the canonical VM, stage the paired
binary sets, run the low-level `vm-e2e.ts run` on that same guest, then stop it. Sync includes
only that plan/run ID, never historical comparisons or another VM disk.
No tests are silently replaced with unit tests. The full ordinary matrix is a final/release
gate; a selected session result certifies only its named suites.

The existing guest is started headless with clipboard sharing off. Current tools, dependencies,
source and signed worker are synchronized in place, the worker is staged, its grants and
Terminal's grants are read back, then guest test state is refreshed and suites run. Cargo
targets, Git objects, prior host artifacts, host fixture intermediates and vendor benchmark
datasets are excluded. Fixture binaries are compiled in the guest; its build directory is
retained for suites that reuse generated helpers. The signed app is
replaced at the same path with the same signing identity; no developer private key is copied.
The monthly capture check returns immediately when capture succeeds.

Swift compilation uses `build/swift-cache/`: one unsigned compiler output per executable
(worker, Scripts helper, clipboard bridge), plus its key/hash. Reuse includes the build entrypoint and cache helper,
Swift compiler version, selected SDK path/settings, architecture/universal mode, target/flags
and every explicit Swift/header input. Cached bytes are rehashed before use; a mismatch forces
compilation. Signing, icons, JS/extension bundling, Cargo's incremental build and the final
provenance manifest still run on every build. The compiler cache is excluded from guest sync.
`bun run build` uses it directly; removing that directory requests a cold compile.
Rust compilation now uses the [bounded cross-worktree cache and queue](rust-build-cache.md).
Targets stay private; only eligible compiler results are shared. `bun run build:status`
reports all linked-worktree targets and cache storage before another build is admitted.

Source/dependency sync uses incremental rsync over `tart exec -i` (`scripts/tart-rsync.sh`),
with content checksums so unchanged timestamps cannot hide changed bytes. It bypasses
virtiofs's source-file cache, needs no guest network/SSH and writes no full-checkout tarball.
The first sync seeds dependencies; subsequent syncs transfer changes and deletions only.
Abandoned tarballs from the retired implementation are removed under the workflow lease.
The spaced app basename travels in rsync's binary protocol, preserving guest fixture caches.

One exchange root lives at `~/Library/Caches/mcu-vm/<vm>/out/` for result artifacts.
Unique result directories avoid virtiofs stale-file reads. Session logs and
timings are under `~/Library/Caches/mcu-vm/sessions/<stamp>/result.json`. The guest's timestamped
`summary.json`, suite logs and fixture artifacts remain outside its disk. A session always
attempts to stop its guest, including on an interrupted or failed suite.

### Bounded artifact export

See [artifact retention, verification, recovery and quotas](vm-artifacts.md). New runs
retain deduplicated file objects, never loose host app bundles. Capacity failures block
new runs and preserve guest evidence until the host verifies and acknowledges export.

## Permissions and reinstall

Ordinary refresh preserves TCC and toolchains. SIP is off in this guest, so `prepare`/`run` stage
the worker and grant Accessibility, Screen Capture and PostEvent to its designated signing
requirement and Terminal, then verify real permission APIs afterward. SSH sessions used by the
benchmarks hold Accessibility, Screen Capture, PostEvent and Automation grants through
`sshd-keygen-wrapper`. An absent grant is a failed readiness result, never a pass or a reason to
ask for a VM password. Reinstall is simply `refresh`: no uninstall/recreate, host `install:local`
or new VM.

The guest agent is Homebrew's `tart-guest-agent` 0.15.0, a persistent login agent with no clipboard
sharing. `tart exec <vm> /bin/echo ready` is the harmless readback (always bound probes with a
timeout). No agent reinstall is needed on refresh. These development dependencies are not product
runtime dependencies.

E2E sessions run through Terminal, which keeps a window for each finished session. macOS reopens
those windows at every login even with `NSQuitAlwaysKeepsWindows` off: `evidence.windowList` in the
activity suite shows consecutive window IDs from one launch, growing by three per boot to 129 rows
on 2026-11-06. An app with more than 64 windows correctly refuses `macos_activate_app` as
`observation_incomplete`, so this broke the native suite. `scripts/vm-terminal-session.ts` therefore
starts each Terminal session by stopping Terminal, deleting its saved state and setting
`ApplePersistenceIgnoreState`. It waits up to 3 s for the previous session to exit and leaves a live
session alone. A signal needs no Automation grant and shows no prompt. Each session prints one
`terminal-reset:` line; afterwards `evidence.windowList` should hold one Terminal row.

## Guest Agent recovery without replacing a VM

`bun scripts/vm-rescue.ts prepare 27` is one-time preparation after a known-good E2E run
(already completed for macOS 27). It enables the guest's SSH service, installs the
existing evaluator's public key, and saves the working agent binary/configuration with SHA-256
under `~/Library/Application Support/macos-computer-use/agent-recovery/<vm>/`. There is one
small tool backup; no disk, user-data or VM copy. Preserve this durable directory.

Some Cirrus Data volumes are encrypted, so stopped-disk repair is not a general solution.
The rescue path uses gvproxy/localhost SSH independently of the Guest Agent and keeps the VPN
on. It uses existing passwordless guest sudo and never needs a disk-unlock password.

```sh
# After stopping the target and observing that its agent is unavailable:
bun scripts/vm-rescue.ts repair 27
bun run vm run 27 vm-workflow native
```

Repair verifies the saved binary, restores only its executable and launch configuration over
SSH, cold-starts the **same** guest to clear stale RPC connections, verifies `tart exec`, then
stops it. Its `prepare-result.json`/`repair-result.json` record the observed inventory. The
macOS 15 E2E deliberately removed its agent executable: the recorded before-probe was false,
SSH recovery passed, and the native E2E passed afterward. This replaces the old recovery that
cloned `mcu-macos-27-granted`. Capture a new tool backup only after validating an agent upgrade.

## Benchmarks and recovery

The single checkout also owns the pinned task catalog and the graders' Python environment:
`bun install --cwd eval` and `bun eval/runner.ts setup-osworld` prepare them once (already done
on this machine). Setup fetches MacArena over SSH at `dcdc7d366da12641578ab90f085d69db91651c58`
and installs the pinned `eval/osworld/requirements.txt` into the ignored `eval/.venv-osworld`.
Neither that host-only venv nor the vendor catalog is copied into E2E guests. Deleting a runner
worktree must never delete the only configured benchmark dependency environment again.

MacArena, macOSWorld and OSWorld use the same `mcu-macos-27` image. The `macarena`
and `osworld` lab names are compatibility aliases for that disk and SSH port 2202; `osworld2`
is rejected. SSH and Chrome debugging use gvproxy, preserving the host VPN. Switch between
E2E sharing and benchmark networking by stopping the guest first.

```sh
# ONE-TIME only, after inspecting a known-good prepared guest (already done on this machine):
bun run vm baseline 27
# Explicit budget/authorization required, one family at a time:
bun run vm bench 27 --suite macarena --max-usd 5 --approved
bun run vm bench 27 --suite macosworld-port --max-usd 5 --approved
bun run vm bench 27 --suite osworld-port --max-usd 5 --approved
```

Supply the model credential through the existing environment/secret provider; never put it in
arguments, docs, logs or Git. This workflow maintenance does not authorize paid benchmark runs.
Use `--no-agent done --limit 1` with the same capped command for setup/grader smoke without
model spend. Its task score is not product performance evidence.

The baseline is a compressed application installer archive plus selected settings/documents,
under `/Users/admin/.mcu-baseline` IN the existing guest. It is not a bootable disk/image or
second VM. Capture refuses to overwrite a baseline. It archives `/Applications` once and the
explicit paths in `eval/lab/refresh.sh`; it excludes caches and preserves OS, TCC, keychains,
SSH, toolchains and staged builds. A session restores these files, cold-starts the SAME guest,
then reinstalls/verifies the build. Between episodes it resets the selected user settings and
documents, quitting old apps/workers first. Missing app inventory triggers app restoration;
remaining lock/inventory drift stops the benchmark rather than cloning a golden image.

Capture omits macOS extended metadata/ACL blobs and system-owned secure-control-center
preferences, validates both tar streams before publishing, and records SHA-256 digests.
The settings data/modes are restored through a bounded temporary directory; application
recovery streams only missing apps out of the single installer archive, avoiding a second
application staging tree.

This is a bounded file reset, not a forensic OS revert. Unknown changes to system services,
users, application internals or unlisted data need diagnosis/reinstallation in the same guest;
do not silently bless them as a new baseline or claim cross-round comparability. Record the
OS/baseline/build with reports. New baseline scores are needed before comparison with the old
separate-image setup. A damaged baseline or permission/readiness failure is infrastructure,
not a model/product failure.

### macOS 27 benchmark environment

Moved in place on 2026-11-06 from the retired macOS 15 image. `tart set --disk-size 130` grew the
existing disk and kept its recovery partition. The move imported these into the guest:

- GIMP, Google Chrome, Pages, Numbers, Keynote, LibreOffice, Thunderbird, VS Code and VLC.
- Miniconda with its `server` environment, at the same path the OSWorld harness activates.
- `socat`, `~/Benchmark_Backup`, and those apps' first-run settings.

The baseline is 2.2 GiB. All three families passed a no-model setup and grading smoke at $0 (session
`2026-11-06T12-39-39-924Z`). Scores from macOS 15 rounds are not comparable, so a new baseline
score is needed before claiming any change.

Limitations:

- Xcode 16.4 was left out to save 12 GB, so the one Xcode task (`3c1ab04a`) is [excluded and reported](evaluation-spend-ledger.md#current-exclusion-xcode-task-3c1ab04a). The exclusion was confirmed on 2026-11-08.
- GIMP and Chrome fail `codesign --deep --strict` after the file-level copy, but both launch.

The source archive stays at `/Volumes/iulianT7/mcu-vm/macos15-benchmark-environment/`, including the
Xcode bundle. The foreground policy is app-owned in the Rust product, so with no user present the
lab seeds `/Users/admin/mcu/foreground-policy.json` set to `always`.

## Crashes and storage discipline

Before every boot, the shared policy rejects extra `mcu-*` VM names, aggregate project disk
allocation above **250 GiB**, or less than **50 GiB** available on the VM volume. It fails
before launching another guest and never resolves capacity pressure by making a new image.
`bun run vm status` reports the inventory, measured allocation, free bytes and policy problems.

For an explicit audit/retirement of the old layout (no evidence/log deletion):

```sh
bun scripts/vm-storage.ts --retired-utm-dir /Volumes/iulianT7/macos-computer-use/vms
# Apply the exact printed/recorded allowlist only when retiring that old layout:
bun scripts/vm-storage.ts --apply --retired-utm-dir /Volumes/iulianT7/macos-computer-use/vms
```

The cleanup refuses running Tart/UTM guests, verifies the keeper first, limits deletion
to the named retired project VMs/bundles, and saves before/after inventories and measured free
space under `artifacts/vm-storage-*/result.json`. It never deletes exchange/evidence directories.

A live workflow owner blocks a second job immediately. The lease is shared across checkouts
and nested commands inherit its token; stale locks are never automatically stolen.
After an actual owner crash, inspect its logged PID and the guest, stop it, then recover:

```sh
tart stop mcu-macos-27 --timeout 30
bun run vm recover
bun run vm status
```

Never replay an uncertain UI action. Observe after recovery. Never delete a VM to fix a stale
agent socket: stop/cold-start, check the LaunchAgent via SSH, reinstall it in the same disk if
necessary, then run bounded readiness and permission checks.

Keep exactly one canonical VM disk, stopped when idle. No local golden copies, UTM
sources/bases, per-episode disks, second test VM or spare lab. `eval/lab/from-utm.py` and the
UTM clone provider are disabled. Old local `gate.sh`, `lab-round.sh` and `merge.sh` operators
are retired; use the versioned session CLI. Preserve historical reports and failed artifacts;
don't conflate their storage with VM disks. Audit actual free space with `df -k` and disk
allocation with `stat`: APFS clones can make summed allocation exceed physical SSD usage.
Never copy Git history, Cargo targets, whole host build directories or VM disks into a guest,
or retain transfer tarballs after sync.

## Research and verification record

The sections below describe the 2026-10-22 multi-version layout and are kept as history.

The 2026-10-22 audit found 11 Tart VMs (about 518 GiB summed allocated blocks), six retired UTM
bundles (about 318 GiB), and about 192 GiB of exchange/evidence files. These sums overlap APFS
shared blocks; they do not mean 1 TiB was physically reclaimable on the 932 GiB SSD. Actual
free space and explicit image manifests are retained in `artifacts/vm-consolidation-2026-10-22/`.
The prepared OSWorld golden disk was renamed into the canonical macOS 15 target, replacing its
plain image without making another copy. Three other version targets were retained.

Primary references: [official Tart guest agent](https://github.com/cirruslabs/tart-guest-agent),
[Cirrus image provisioning](https://github.com/cirruslabs/macos-image-templates/blob/main/templates/base.pkr.hcl),
and installed Tart 2.41.1 `exec`, `rename`, `run` help. Local source evidence: the former
`labReset` deleted/cloned from golden; old `ops/gate.sh` split over 27/27b; `from-utm.py`
copied UTM disks; full-checkout E2E sync duplicated Git/build intermediates. The new workflow
removes those active paths. See the accompanying consolidation report for measured runs,
remaining limitations, retained image inventory and real free-space recovery.
