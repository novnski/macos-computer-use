# Evaluation: benchmark, schema footprint, benchmark adapters, agent smoke

> Current execution policy: [one reusable VM per version](reusable-vm.md). Run workers,
> fixtures, E2Es and performance measurements only in guests through `bun run vm`.
> Older direct-host and UTM/parallel-gate command examples below are historical; never execute
> those on the user's desktop. Offline source/report analysis is safe on the host.

Four suites measure this tool layer rather than a model:

| Suite | Command | What it records |
| --- | --- | --- |
| Call benchmark | `bun e2e/bench.ts` | Per MCP call: wall time, text and `structuredContent` bytes, image pixels, estimated tokens |
| Schema footprint | part of `bun e2e/bench.ts` (`--only schema` for just this) | `tools/list` bytes and estimated tokens per tool |
| MacArena / macOSWorld adapter | `bun eval/adapter.ts dry-run` | Task loading and action/observation mapping onto our tools; no VM, no model |
| Real-agent smoke | `bun eval/agent-smoke.ts` | claude, codex, gemini, opencode headless against the fixture, scored by fixture state |

The detailed sections are split by topic below. Existing heading anchors remain here.

## Failure modes, written before implementation

Read [Failure modes, written before implementation](evaluation-contracts.md).

### Benchmark validity

Read [Failure modes, written before implementation](evaluation-contracts.md).

### Schema footprint

Read [Failure modes, written before implementation](evaluation-contracts.md).

### Benchmark adapters (MacArena, macOSWorld)

Read [Failure modes, written before implementation](evaluation-contracts.md).

### Real-agent smoke

Read [Failure modes, written before implementation](evaluation-contracts.md).

## Locking

Read [Failure modes, written before implementation](evaluation-contracts.md).

## Call benchmark (`e2e/bench.ts`)

Read [Call benchmark (`e2e/bench.ts`)](evaluation-tools.md).

### What each client sends to the model

Read [Call benchmark (`e2e/bench.ts`)](evaluation-tools.md).

## MacArena and macOSWorld adapter (`eval/adapter.ts`)

Read [Call benchmark (`e2e/bench.ts`)](evaluation-tools.md).

## Real-agent smoke (`eval/agent-smoke.ts`)

Read [Call benchmark (`e2e/bench.ts`)](evaluation-tools.md).

## Results (2026-10-16, macOS 27.0.1, Apple M3 Max)

Read [Results (2026-10-16, macOS 27.0.1, Apple M3 Max)](evaluation-results.md).

### Call benchmark baseline

Read [Results (2026-10-16, macOS 27.0.1, Apple M3 Max)](evaluation-results.md).

### Merged tree (`main-4acd59c`)

Read [Results (2026-10-16, macOS 27.0.1, Apple M3 Max)](evaluation-results.md).

### Integration tree (`integration/build-out` merged into this branch, 4383671)

Read [Results (2026-10-16, macOS 27.0.1, Apple M3 Max)](evaluation-results.md).

### Agent smoke

Read [Results (2026-10-16, macOS 27.0.1, Apple M3 Max)](evaluation-results.md).

### Adapter dry run

Read [Results (2026-10-16, macOS 27.0.1, Apple M3 Max)](evaluation-results.md).

## Live MacArena runner (`eval/runner.ts`)

Read [Live MacArena runner (`eval/runner.ts`)](evaluation-runner.md).

### Failure modes, written before implementation

Read [Live MacArena runner (`eval/runner.ts`)](evaluation-runner.md).

### How the runner works

Read [Live MacArena runner (`eval/runner.ts`)](evaluation-runner.md).

### Verified without a VM, a download or model spend

Read [Live MacArena runner (`eval/runner.ts`)](evaluation-runner.md).

### Go/no-go for a real run

Read [Live MacArena runner (`eval/runner.ts`)](evaluation-runner.md).

### OSWorld port (`--suite osworld-port`)

Read [OSWorld port (`--suite osworld-port`)](evaluation-osworld.md).

## Reusable version VMs (2026-10-22)

The current policy and commands are in [reusable-vm.md](reusable-vm.md). Keep exactly one
VM per target OS version (14, 15, 26, 27), one running at a time. Build/check before boot;
run selected E2Es once at session end. All benchmark families share macOS 15 sequentially.
The active entry point is `bun run vm`. The shared lease is enforced by both the E2E
entry point and benchmark runner, across checkouts.

`lab reset` now restores a bounded file baseline IN PLACE and syncs the current build.
It does not delete or clone a VM. Baseline capture is explicit and refuses replacement.
App inventory drift triggers file restoration; unresolved drift/lock state stops the run.
This changes the benchmark environment: do not directly claim a score improvement against
old dedicated-image rounds without a new common baseline.

The earlier UTM per-episode provider, golden copies, osworld2, two-lab round and parallel
27/27b gate are retired. Older sections below/above describe historical evidence only;
commands that create VMs must not be used. Host-only evaluation is limited to source,
format/type/build checks and offline result analysis; all fixtures and E2Es stay in guests.

## Performance gate (`bun e2e/bench.ts --gate <baseline result.json>`)

Read [Performance gate (`bun e2e/bench.ts --gate <baseline result.json>`)](evaluation-performance.md).

### Failure modes, written before implementation

Read [Performance gate (`bun e2e/bench.ts --gate <baseline result.json>`)](evaluation-performance.md).

### Gate run on the trunk (integration/build-out 90bd2f9)

Read [Performance gate (`bun e2e/bench.ts --gate <baseline result.json>`)](evaluation-performance.md).

### Gate before merging the build-out (main 7d92921)

Read [Performance gate (`bun e2e/bench.ts --gate <baseline result.json>`)](evaluation-performance.md).

## E2E suite budget

Read [Performance gate (`bun e2e/bench.ts --gate <baseline result.json>`)](evaluation-performance.md).

### Rules, written before the changes

Read [Performance gate (`bun e2e/bench.ts --gate <baseline result.json>`)](evaluation-performance.md).

### First pass (branch claude/e2e-speed)

Read [Performance gate (`bun e2e/bench.ts --gate <baseline result.json>`)](evaluation-performance.md).
