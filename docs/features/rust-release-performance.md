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
- The one-persistent-process contract is reinterpreted to hide the shared app, per-session server,
  gateway daemon, worker helper or an external Node/Bun child. Runner Bun is miscounted as product.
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
overhead excluding the called tool p95 <2 ms; at most one persistent product process for a direct
session; no Node/Bun in product; producer event p95 <0.25 ms and no action-path disk I/O; flat headed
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

The app/server split currently conflicts with the literal one-process direct-session requirement.
The gate must report total and per-client topology and retain that failed requirement until an
explicit owning decision changes it. A shared app is not silently excluded.

`proc_pid_rusage(RUSAGE_INFO_V4)` supplies physical footprint, lifetime maximum footprint, CPU time,
package idle wakeups and interrupt wakeups via the existing `CapturePerfProbe.swift`. `vmmap -summary`
and `sample` supply allocator/graphics/thread evidence in private artifacts. RSS is supplemental.
Missing attribution is blocked, not zero. Sampling tools and runner processes remain separate.

Current product probes do not prove GPUI frame/display-link parking or action-thread telemetry I/O.
Those checks stay blocked even if CPU and wakeup rates look low. The telemetry burst producer probe
can independently prove its <250 µs emission bound when its exact source/binary provenance is supplied.
No source edit/build is performed by this runtime gate; incremental-build and complete-regression
acceptance require separately bound receipts from the integration owner.

## Execution and artifacts

The integration owner runs the suite in the existing reusable VM after the final signed build.
No paid models, network benchmark service, host app, permission mutation or VM provisioning is used.
The implementation will expose its exact staging manifest, commands, statistics, gate states and
cleanup receipts in `artifacts/rust-release-performance-<run>/result.json` and `report.md`.
