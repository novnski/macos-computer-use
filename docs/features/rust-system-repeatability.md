# Rust lifecycle fixture repeatability

Failure inventory, written before implementation: a negative start request can unexpectedly launch
before its caller stores a PID; an interrupted suite can leave a fixture from an older artifact
directory; the next run shares that fixture's bundle identifier. Cleanup must discover the exact
kernel executable, not rely on the caller's last PID, process name, bundle identifier or `ps comm`.
Canonical artifact location, regular same-user file identity and PID start identity must agree
immediately before TERM/KILL. Changed or unverifiable candidates refuse cleanup, with evidence
saved even on setup/cleanup failure. A native orphan probe and a second empty sweep cover recovery
without product hooks.

After the VM marker/hypervisor guard, setup compiles the test-side
`RustSystemLifecycleCleanup.swift` helper and recovers earlier fixtures before starting the engine.
It enumerates kernel PIDs, reads `proc_pidpath` and microsecond `proc_bsdinfo` start identity, and
accepts only canonical regular same-UID files with this exact shape:

```text
<root>/artifacts/rust-system-lifecycle-*/Rust System Lifecycle Fixture.app/Contents/MacOS/rust-system-lifecycle-fixture
```

UID/device/inode, path and start identity are checked again immediately before TERM and any
bounded KILL escalation. An absent/reused PID is never signalled as its former instance;
unverifiable candidates refuse cleanup. Recovery runs under the existing shared VM lock, so
earlier matching suite processes are stale. Current-run close quiesces the owned engine first
and shares the helper, restricted to that run's artifact path. Setup failures attempt the same
restricted sweep. Artifacts are preserved.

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
