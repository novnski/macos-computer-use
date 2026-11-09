# Rust local release performance gate (RM-072)

## Failure inventory — recorded before implementation

- A migration probe, raw unbundled binary, headless engine or legacy fallback is timed as production.
- App-cold startup is hidden inside warm MCP samples, or an initialized SDK connection is mistaken
  for an earlier server-ready event. A loose proxy metric hides the real public CLI startup cost.
- A p95 uses too few samples, rounds values before comparison, excludes failed attempts, or silently
  discards slow samples. A negative duration is clamped instead of exposing a correlation error.
- Gateway and upstream durations come from different requests, include a tool's native work twice,
  or subtract a separately measured estimate. A missing/dropped trace is counted as zero overhead.
- A fresh gateway daemon/session is called warm, or fixture/profiler/model work enters product cost.
- The approved one-shared-app plus one-MCP-per-client accounting hides an extra gateway daemon,
  worker helper or external Node/Bun child. Runner Bun is miscounted as product.
- RSS is presented as physical footprint; allocator/Metal/IOSurface residency is omitted, summed
  twice, or guessed from a single opaque total. A PID is reused between resource samples.
- Startup settling, requested UI work or another VM changes the idle comparison. Low CPU is
  incorrectly treated as proof that GPUI's display link parks.
- A historical timing file, source receipt or host baseline is substituted for a fresh same-boot
  measurement of the exact frozen bytes. Missing source attribution is upgraded into a source claim.
- Telemetry producer timing comes from a stale helper, missing events hide overhead, or asynchronous
  writer I/O is confused with action-thread I/O. Fast file I/O is assumed to be nonblocking I/O.
- A blocked profiler, missing build receipt or unmeasured schema/native regression is declared pass.
- Cleanup launches a worker, kills another owner, replays an uncertain action, or deletes frozen
  baseline data. A runtime probe escapes the verified VM or invokes a paid model.

## Fixed contracts and measurement boundary

The owning requirements remain [Performance gates](../RUST-MIGRATION.md#performance-gates):
incremental product build after one crate edit <10 s; direct MCP readiness p95 <50 ms; warm gateway
overhead excluding the called tool p95 <2 ms; one shared app plus one persistent MCP process per
direct client; no Node/Bun in product; producer event p95 <0.25 ms and no action-path disk I/O; flat headed
idle CPU/wakeups with parked display link; physical footprint plus allocator/graphics attribution;
no schema/token/native regression. Limits are strict, with no configurable noise allowance.

The public signed `mcu mcp` entrypoint is measured from immediately before process creation to the
successful MCP initialize response. This includes SDK/handshake overhead and is a conservative upper
bound on readiness; an earlier uninstrumented readiness instant is never invented. The actual headed
app remains warm during these repeated process-start samples. App-cold startup is reported separately.
Failed attempts remain failures; they cannot disappear from percentiles.

Gateway measurements reuse a live daemon, session and initialized proxy, and call a real public
read-only tool. Each call carries a unique versioned trace UUID. Its wall duration minus the matched
upstream `mcu-server` tool span is the end-to-end overhead; proxy-span minus upstream duration is a
second diagnostic. Missing, duplicated, unrelated or negative spans fail the measurement.

All baseline and candidate runtime samples must be collected in the same VM boot with frozen,
verified bytes. Historical receipts establish provenance only. The legacy baseline's native source
identity may remain explicitly unverified; that does not invalidate its exact byte identity, and
does not make it a verified d8fe build. The prepared guest Node executable is separately hashed.

The accepted process-count amendment is one shared app plus one MCP process per direct client.
The gate reports the shared fixed cost, per-client topology and all extra lazy helpers and gateway
processes. Both the app and the client remain part of the physical-footprint ledger.

`proc_pid_rusage(RUSAGE_INFO_V4)` supplies physical footprint, lifetime maximum footprint, CPU time,
package idle wakeups and interrupt wakeups via the existing `CapturePerfProbe.swift`. `vmmap -summary`
and `sample` supply allocator/graphics/thread evidence in private artifacts. RSS is supplemental.
Missing attribution is blocked, not zero. Sampling tools and runner processes remain separate.

The display-link proof can establish that no GPUI rendering window/link is constructed using exact
app and pinned GPUI source. A window-creating path instead requires runtime link/frame evidence.
Low CPU and wakeup rates alone prove neither case. Normal telemetry emission requires a reviewed,
build-bound producer/writer call path; lifecycle and panic terminal writes remain explicit.
The telemetry burst probe independently measures its <250 µs emission bound when exact source and
binary provenance is supplied.
No source edit/build is performed by this runtime gate; incremental-build and complete-regression
acceptance require separately bound receipts from the integration owner.

## Execution and artifacts

The integration owner runs the suite in the existing reusable VM after the final signed build.
No paid models, network benchmark service, host app, permission mutation or VM provisioning is used.
The implementation will expose its exact staging manifest, commands, statistics, gate states and
cleanup receipts in `artifacts/rust-release-performance-<run>/result.json` and `report.md`.

## Rebuilt baseline and staging

`bun scripts/rebuild-legacy-baseline.ts --worktree ABS --output ABS --evidence ABS` reconstructs
c7bb87d2 in a new detached source worktree. It preserves the exact source archive and original and
derived builder bytes. The derived builder omits only the unrelated Rust migration candidates.
No application is installed or launched. The output is labeled rebuilt and never claimed to be
recovered original bytes. Keep the external source archive, reconstruction receipt and runtime
archive with their manifest hashes before retiring current legacy source/builders.

Use the existing `--prepare --candidate-app --baseline-root --out --telemetry-probe
--probe-source-commit` options to bind performance provenance to the final clean signed candidate.
The VM stager forwards the selected baseline and proof to fixed guest directories, validates
receipt artifacts, and exports their guest paths. Then run `bun run vm run 27 native
rust-release-performance`. The workflow stops the same macOS 27 guest afterward.

A paid or no-agent benchmark chooses a rebuilt baseline explicitly with
`bun run vm bench 27 --baseline-root ABS --suite macarena --max-usd 5 --approved`.
Omit `--baseline-root` to select the current signed Rust candidate. Both roles share the existing
durable ledger and its current aggregate $25 allocation. Run identity binds the runtime, exact
package hashes and guest Node bytes where applicable; a resume cannot switch them. Add
`--no-agent done --limit 1` for setup/grader smoke with no model calls.
