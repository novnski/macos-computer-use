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
7. A build whose commit/tree/branch changes between its pre-build and post-copy observations
   must not publish a comparison manifest. Either observation being dirty makes that build
   ineligible. A legacy manifest lacking both observations cannot establish provenance.
8. Every measured image must decode and satisfy the native fixture's colour, orientation and
   secure-region assertions after its wall timer stops. A truncated PNG or a blank/unredacted
   image after warmup must fail rather than count as a fast successful capture.
9. Staging binds the plan to one named VM's current boot-session UUID. Another guest or a
   reboot must reject it before consuming the plan or compiling/launching native helpers.
   The existing exclusive per-guest claim still rejects a second attempt in the same boot.
10. A selected source directory must resolve to its Git worktree's top level and contain the
    required project manifests, native/Rust sources and build entrypoints. Nested copies,
    symlink aliases to nested copies, and unrelated/incomplete repositories must refuse before
    deleting an existing manifest or creating any build output. Correct top-level symlink aliases
    resolve to the same source identity and remain valid.

## Central procedure

The central operator builds clean baseline and candidate checkouts with the candidate's updated
producer. This allows an older baseline to obtain the same before/after proof without editing
its source tree. The build manifest stays version 1 for action-performance consumers; capture
protocol version 2 additionally requires `sourceTree`, identical clean `sourceProvenance.before`
and `.after` snapshots, and the digest of the producer used for both builds. Legacy manifests
must be rebuilt. Ordinary dirty developer builds remain possible but cannot pass this protocol.
The producer removes any old manifest first and publishes a new one atomically only after
source and product rechecks; source movement aborts publication. Before that first mutation,
it resolves the selected path, requires equality with Git's resolved worktree top level, and
checks the project identity, workspace, source directories and required build entrypoints.
Invalid/nested source selections preserve existing manifests and create no build output.
These are endpoint observations,
not a continuous filesystem lock: keep both checkouts idle throughout the builds.

From the clean candidate checkout, with the target test VM already running:

```sh
bun scripts/build.ts --source-checkout /absolute/baseline
bun run build
tart exec mcu-macos-27 /usr/sbin/sysctl -n kern.bootsessionuuid
# Use that exact UUID below; a different guest or reboot invalidates this plan.
bun scripts/stage-rust-capture-perf.ts --baseline-checkout /absolute/baseline \
  --expected-baseline-commit BASELINE_FULL_SHA --expected-candidate-commit CANDIDATE_FULL_SHA \
  --target-vm mcu-macos-27 --target-boot-session-uuid TARGET_BOOT_SESSION_UUID
"$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" \
  bun scripts/vm-e2e.ts run mcu-macos-27 rust-capture-perf-contract rust-capture-perf
```

Staging reads both clean source trees and manifests, verifies both product hashes, and copies
only local comparison inputs under ignored `build/rust-capture-perf/`. It neither builds nor
starts a VM, touches permissions, modifies ops, or runs capture. `vm-e2e` sync includes these
inputs. Every attempt needs a newly staged plan, including retries after a failed attempt.
The contract suite uses separate random plan IDs and linked copies of the real staged products
to drive the real comparison CLI through missing/mismatched/dirty build proof, another boot,
and already-consumed-plan refusals. Each must terminate in provenance with zero native setup
and zero capture samples. It restores the original staging plan for the live comparison and
writes `artifacts/rust-capture-perf-contract-<id>/result.json` plus child artifacts/logs.
It also drives the actual builder CLI against a disposable clean outer repository: a nested
copy, its symlink alias and an incomplete top-level project must all refuse with an unchanged
sentinel manifest and no build directory. These rejection cases never reach compilation.

`bun scripts/vm-e2e-suite-map.ts` lists ordinary suites as `name|command` for operator scripts.
`--all` also lists `rust-capture-perf`, `rust-capture-perf-contract` and `rust-capture-displays`, which require explicit staging
or a capable display topology and are excluded from the default suite matrix.
Operator scripts should consume this command instead of parsing a
TypeScript object from `vm-e2e.ts`. No installed ops script is changed by this feature.

## Central evidence

Exact same-boot evidence is
`~/Library/Caches/mcu-vm/mcu-macos-27b/out/2026-10-21T12-43-03-122Z/summary.json`.
`rust-capture-perf-contract` passes ten fail-closed provenance/claim/root scenarios in one second;
`rust-capture-perf` passes in 113 seconds against pushed baseline `232a91e` and candidate
`d585e98`. Baseline round p50 spread is 0.4%. Candidate pooled p50 is 144.1 ms versus baseline
147.3 ms; candidate round p50s 150.9/141.5 ms satisfy both +5% gates against baseline
147.3/146.7 ms. Text and non-image reply bytes do not grow. All 80 measured images have native
pixel evidence and the truncated-PNG negative control is rejected.

The prior fresh attempt at `12-28-22-927Z` was blocked by 30% baseline-round spread; a second
fresh plan at `12-31-42-945Z` produced a stable but failing +12% candidate result. The admitted
capture check was then reduced from two fresh probes to one without weakening the mandatory fresh
post-SCK release gate, producing the passing result above. These superseded runs remain evidence,
not inputs to the passing comparison.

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
Every warmup and measured sample has its own native PNG/pixel evidence directory. All must
decode and satisfy the fixture colour/orientation/redaction assertions before the sample can
be marked successful. A truncated real-capture negative control verifies native decoder refusal.
The fixture is static; this establishes per-sample image validity/privacy, not a changing-pixel
freshness oracle or permission for a product implementation to cache screenshot responses.

This window-still protocol does not certify display/rotation matrices, video/session performance,
connected `mcu-app` behavior, consent-dialog handling or an absence of leaks. Central native
execution is still required; static checks never establish a performance pass.
