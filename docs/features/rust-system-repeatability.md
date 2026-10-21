# Rust lifecycle and menu fixture repeatability

Failure inventory, written before implementation: a negative start request can unexpectedly launch
before its caller stores a PID; an interrupted suite can leave a fixture from an older artifact
directory; the next run shares that fixture's bundle identifier. Cleanup must discover the exact
kernel executable, not rely on the caller's last PID, process name, bundle identifier or `ps comm`.
Canonical artifact location, regular same-user file identity and PID start identity must agree
immediately before TERM/KILL. Changed or unverifiable candidates refuse cleanup, with evidence
saved even on setup/cleanup failure. A native orphan probe and a second empty sweep cover recovery
without product hooks.

Menu-recovery follow-up inventory: a menu-only official run can encounter multiple fixtures
with the same bundle ID even when lifecycle-only recovery reports no candidates. Pre-fresh
must recognize the exact menu artifact/bundle/executable shape as well. Cross-paired shapes
(for example a menu executable under a lifecycle run directory), redirected paths, changed
file/process identities and foreign ownership must remain refusals, never wider kill patterns.

Official-ordering follow-up inventory: `sync()` preserves old artifact binaries but the runner's
`fresh()` removes them before a suite starts. In-suite recovery alone therefore runs too late:
`lstat` cannot validate the deleted executable of a surviving fixture. Recovery must succeed and
persist its full report before artifact deletion. Compilation/report failure must abort `fresh`
and preserve the old artifacts; stale directories are not retained as a permanent workaround.

The official runner allocates its exchange stamp first. `fresh()` invokes the synced
`rust-system-lifecycle-prefresh.ts` entry in the verified guest before its existing `rm` step,
joined by `&&`. It compiles/runs the same Swift helper through the same TS cleanup session in a
unique private `~/Library/Caches/macos-computer-use/lifecycle-pre-fresh/run-*` directory, outside
artifacts. It saves all candidates/actions/errors in the current exchange's
`lifecycle-pre-fresh.json` before allowing deletion, then removes only that validated temporary
cache. Native canonical/lstat/UID/device/inode/start checks are unchanged. Failure leaves a failed
exchange summary and preserves artifact identities. Successful fresh still deletes old artifacts.

After the VM marker/hypervisor guard, setup compiles the test-side
`RustSystemLifecycleCleanup.swift` helper and recovers earlier fixtures before starting the engine.
It enumerates kernel PIDs, reads `proc_pidpath` and microsecond `proc_bsdinfo` start identity, and
accepts only canonical regular same-UID files with one of these exact paired shapes:

```text
<root>/artifacts/rust-system-lifecycle-*/Rust System Lifecycle Fixture.app/Contents/MacOS/rust-system-lifecycle-fixture
<root>/artifacts/rust-menus-*/AX Actions Fixture.app/Contents/MacOS/ax-actions-fixture
```

UID/device/inode, path and start identity are checked again immediately before TERM and any
bounded KILL escalation. An absent/reused PID is never signalled as its former instance;
unverifiable candidates refuse cleanup. Recovery runs under the existing shared VM lock, so
earlier matching suite processes are stale. Current-run close quiesces the owned engine first
and shares the helper, restricted to that run's artifact path. Setup failures attempt the same
restricted sweep. Artifacts are preserved.
The pre-fresh `all` sweep handles both shapes for every official invocation, including menu-only
runs. An exact run-path scope still excludes every other run; adding menu recovery does not widen
a lifecycle close to unrelated fixture directories. JSON reports retain `recognizedShapes` plus
every validated candidate's actual path, UID/device/inode/start identity, action and refusal.

Setup launches the real fixture in the background without retaining a child/PID handle, awaits
its native state receipt, reaps it through kernel discovery, and requires a second sweep to find
no candidates. The probe checks unchanged foreground identity and retains its state as
`private/fixture-repeatability-state.json`. It is a setup prerequisite; the 24-scenario count
does not change. Recovery/probe/close candidates, exact identities, signals, exit observations
and errors are retained in `private/fixture-cleanup.json`, including failed helper execution.

This probes early/unassigned-process recovery. No finite sweep proves that an arbitrarily delayed
LaunchServices job cannot appear later; the next guarded setup can recover an already-visible
fixture by exact path and process identity.

Static checks: Swift helper typecheck, focused lifecycle TypeScript and changed-file Biome,
staged-size and diff checking. Logs: `/tmp/rm044-repeatability61-{swift,tsc,biome,size}.log`.
No VM, fixture, UI or full build was run in this lane. Central must run `rust-system-lifecycle`
at least twice under the shared VM lock and retain both cleanup artifacts and successful
24-scenario summaries. See [the lifecycle suite](rust-system-lifecycle.md) for the gate command.

The runner passes its pre-fresh report path to the lifecycle suite, which validates/copies it
as `private/runner-pre-fresh.json` and records the ordering evidence in `fixture-cleanup.json`.
A direct suite invocation marks that ordering unproven. The native orphan/idempotency setup
probe still proves exact recovery independently of a retained caller PID, but does not by itself
prove official fresh ordering. For the official repeatability gate, seed a real background fixture
from a known completed/failed prior artifact and await its native state receipt; then invoke the
official runner. Require the exchange report to identify/reap that exact prior path while its
file metadata still existed, successful deletion of the old artifact directory, and the new
24-scenario suite summary. Repeat the official invocation and retain both exchange reports and
the suite copies. No host/guest runtime result is claimed by this source-only follow-up.

The menu follow-up additionally needs a seeded menu-only official run: start the real signed menu
fixture from a known retained `rust-menus-*` artifact and await its native state receipt, then run
the official menu gate. Require `lifecycle-pre-fresh.json` to identify/reap that exact prior menu
path before artifact deletion, with normal menu callback evidence afterward. The lifecycle orphan
probe checks the recognized-shape table but does not prove native menu cleanup; that verdict remains
central. If an earlier runner already deleted a live fixture's executable, strict `lstat` validation
still refuses it. This follow-up does not replace missing identity evidence with a name-based kill.

Menu-shape follow-up static logs: `/tmp/rm044-menu-recovery61-{swift,tsc,biome,size}.log`.

Follow-up static logs: `/tmp/rm044-prefresh61-{swift,tsc,biome,size}.log`.
