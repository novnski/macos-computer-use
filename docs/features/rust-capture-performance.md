# Rust capture performance protocol (RM-025B)

This is a live, VM-only comparison of two exact Rust builds. It does not accept saved
performance results as inputs. The existing `rust-capture --baseline` comparison remains
`compared_unverified_baseline`; it cannot satisfy this protocol.

## Failure contract, before implementation

1. A physical host, missing VM marker, missing grants or missing native fixture cannot pass.
   No permission dialog is answered by this suite, and an uncertain capture is never replayed.
2. Dirty or unexpected source commits, mismatched build manifests/products, changed harness or
   fixture sources, missing provenance, reused staging plans and plans older than four hours
   are rejected. A new random run ID is consumed once in the guest, outside checkout artifacts.
3. A missing/failed image, invalid metadata, missing process metrics, changed process identity,
   incomplete sample matrix or changed product bytes prevents a performance pass. Partial
   results remain evidence of failure, never a replacement for missing samples.
4. Both builds run in the same VM boot, with one native fixture, the same arguments, and two
   rounds of opposite pair ordering. Each round has three warmup pairs, then twenty measured
   pairs. Warmups are retained but excluded from all gate statistics.
5. A baseline round p50 spread above 5% is inconclusive (`blocked`), even if pooled medians
   favor the candidate. A complete stable comparison gates unrounded pooled and each-round p50 at +5% and
   maximum text/non-image reply metadata bytes at no growth. p95, RSS, physical footprint and
   wakeups are diagnostics with no invented pass threshold. Both rounds must satisfy p50 so
   pooling cannot hide a regression in one round behind twenty faster samples in the other.
6. A nonzero exit or an absent final artifact is a failed/incomplete central run. The complete
   evidence directory is renamed atomically only after cleanup and source/product rechecks.
   A crash leaves a `.pending` directory; no successful report may be inferred from it.

## Central procedure

The central operator builds clean baseline and candidate checkouts first using `bun run build`.
The build manifests must identify their exact commits. From the clean candidate checkout:

```sh
bun scripts/stage-rust-capture-perf.ts --baseline-checkout /absolute/baseline \
  --expected-baseline-commit BASELINE_FULL_SHA --expected-candidate-commit CANDIDATE_FULL_SHA
"$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" \
  bun scripts/vm-e2e.ts run mcu-macos-27 rust-capture-perf
```

Staging reads both clean source trees and manifests, verifies both product hashes, and copies
only local comparison inputs under ignored `build/rust-capture-perf/`. It neither builds nor
starts a VM, touches permissions, modifies ops, or runs capture. `vm-e2e` sync includes these
inputs. Every attempt needs a newly staged plan, including retries after a failed attempt.

`bun scripts/vm-e2e-suite-map.ts` lists ordinary suites as `name|command` for operator scripts.
`--all` also lists `rust-capture-perf` and `rust-capture-displays`, which require explicit staging
or a capable display topology and are excluded from the default suite matrix.
Operator scripts should consume this command instead of parsing a
TypeScript object from `vm-e2e.ts`. No installed ops script is changed by this feature.

## Evidence and limits

The VM writes `artifacts/rust-capture-perf-<runId>/result.json`, `report.md`, native pixel
proofs, input manifests and private process logs. `vm-e2e` copies these into the exchange
directory beside `rust-capture-perf.log` and `summary.json`. JSON retains every ordered sample,
warmup, host load, VM boot identity, source tree/commit, source and binary hashes, manifest,
PID/start identity, timestamps and all gate calculations. Latency uses nearest-rank p50/p95.

The measured product process is `mcu-server` in migration-probe mode, with its embedded Rust
engine. `mcu-app` is also hash-verified and recorded, but is not launched or included in the
latency claim. A native `proc_pid_rusage(RUSAGE_INFO_V4)` helper samples the product before
and after each call. RSS/footprint are snapshots, not allocation totals or sampled peaks;
lifetime maximum footprint includes warmups. Wakeup deltas are process counters, not a
systemwide energy measurement. Runner and fixture memory are reported separately; WindowServer
and ScreenCaptureKit service memory are not attributed to the product. Probe overhead, fixture
compilation and PNG pixel verification are outside the capture wall timer.

This window-still protocol does not certify display/rotation matrices, video/session performance,
connected `mcu-app` behavior, consent-dialog handling or an absence of leaks. Central native
execution is still required; static checks never establish a performance pass.
