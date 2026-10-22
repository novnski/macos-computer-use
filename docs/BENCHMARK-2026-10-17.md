# Benchmark run, 2026-10-17

> VM WORKFLOW SUPERSEDED on 2026-10-22: use [the reusable VM guide](features/reusable-vm.md).
> The machine/ops/next-step descriptions below are historical. Never recreate the two-test-VM,
> dedicated-lab, golden-copy or UTM layouts. Keep four version targets, one running at a time.
> The paused full ordinary gate remains incomplete; this workflow change does not certify it.

Main `db239d0` benched on public computer-use suites from MacArena UTM guests (macOS 15.6.1,
Apple Virtualization, 8 GB) on an Apple M3 Max host (macOS 27.0.1). The model is Claude Sonnet 5.5
through `eval/runner.ts`, with prompt caching, 15 steps per task (MacArena's own default) and the
server's default (core) tool profile.

## Where it stands (2026-10-22: paused)

The user paused the migration/gate loop early on 2026-10-22 and requested the completed work be
committed, merged to main and pushed. Every VM is stopped and no host-side or guest-side gate,
runner, fixture, worker or approval watcher remains. The loop runs in long-lived headless lab VMs
(AGENTS.md, "Benchmark loop"; docs/features/evaluation.md, "Lab VMs"), with the user's VPN on.
Every E2E suite and speed bench runs in a test VM, never on the host. UTM, `round.sh` and
`verify.sh` are retired.

### Rounds so far

| Run | Main | MacArena | macOSWorld port | OSWorld port | Report |
|---|---|---|---|---|---|
| round 1 | `db239d0` | 8 of 49 | 68 of 138 run | – | `rounds/round-1` |
| round 2 | `0369e2b` | 14 of 49 | 29 of 45 run (stopped early) | – | `rounds/round-2` |
| round 3 | `38fee2c` | 15 of 49 (33% of 46 reachable) | 97 of 133 run (73%) | – | `rounds/round-3` |
| smoke-0 (lab, same product code as round 3) | `a8d9e98`/`d51089d` | 9 of 23 (round 3: 5) | 9 of 22 (round 3: 7) | – | `rounds/smoke-0`, `rounds/smoke-0m` |
| smoke-1 (round 3 fixes) | `6f91869` | 14 of 23 | 11 of 22 | – | `rounds/smoke-1` (25 of 45; round 3: 12) |
| round 4 (labs, all three suites) | `1e27fb3` | 25 of 49 (56% of 45 reachable) | 98 of 150; 22 ran behind a hung worker (item 83): 98 of 128 valid, 77% | 44 of 219; the last 26 ran on a locked lab (item 87): 44 of 193 valid, 23% | `rounds/round-4` ($55.98) |
| smoke-2 (round 4's failures, its 22 hung-worker tasks, 10 canaries) | `520e9a8` | 7 of 25 (2 of 20 failures fixed; canaries 5 of 5) | 21 of 27 (16 of 22 hung-worker tasks; canaries 5 of 5) | – | `rounds/smoke-2` ($6.71) |
| smoke-3 (OSWorld: round 4's 21 locked-lab failures and the 24-task sample) | `0dc22d5` | – | – | 15 of 40 (10 of the 21 locked-lab tasks; sample 8 of 24, round 4: 7) | `rounds/smoke-3` |

Smoke rounds use a task list (`--smoke`) with upstream's fixed delays at 30 %; they are for
iteration speed, not scores. In the lab a task takes 41 to 66 s of slot time (round 3, UTM clones:
96 to 117 s). Corrected for its infrastructure losses, round 4 would read about macOSWorld 114 of
150 (76 %) and OSWorld 54 of 219 (25 %), going by smoke-2 and smoke-3 on later builds.

No new benchmark score round ran during this work period. It integrated the RM-051 Rust browser
transport and repaired the test/gate infrastructure uncovered by its full-matrix attempt.

### Branches and sessions

- Main started this integration at `1454ea1`. The pause merge adds branch
  `codex/rm051-integration-1454ea1` through `fde3c1f` plus this checkpoint. RM-051 is complete for
  its transport-only scope: Rust native messaging, authenticated/scoped CDP transport, profile
  isolation, cleanup, bounded wire handling and real Chrome/extension coverage. RM-052 still owns
  browser policy, RM-053 DOM/browser parity, and RM-080 the production catalog/manifest switch.
- Canonical focused VM evidence before the full gate:
  `mcu-macos-27b/out/2026-10-21T20-39-44-602Z/summary.json` has native, transport, real extension,
  telemetry, JS, Rust gateway and legacy browser-host passing. The real-extension artifact retains
  the `Connected to your Mac` screenshot and clean registry/terminal evidence.
- The exact-head formal gate at `fde3c1f` passed build/check/eval and touched suites
  (`rust-read-budget`, `rust-browser-extension`, `rust-browser-transport`). The user paused just as
  the 95-suite ordinary matrix started; it has no completed ordinary-suite result. A complete
  formal gate therefore remains required after resume.
- Issues found and fixed while attempting the full gate: suite-catalog parsing now loads the
  exported catalog and excludes declared explicit suites; watcher tracks gate processes; Tart
  readiness probes are bounded; interrupted host runs stop exact guest runners/helpers; clean
  builds stage RM044 and owner-protocol examples; copied worktrees use build-manifest provenance;
  read-only fixtures cannot become foreground apps. `lease-video` has a known batch-only playable
  duration flake and passes its isolated rerun.
- At the user's final cleanup request, all prepared work was merged into main before branch removal:
  RM044 delayed fixture dispatch `63eae7e`, activation receipts `d0807f9`, menu operability
  `6d454c3`, retained lifecycle handles `9ee0cc9`, retained category policy `459b4f8`, and the
  four-commit RM085 benchmark-iteration package through `529c1d0`. Full build/check/Rust lint/eval
  typecheck pass after these merges. Their central VM suites remain open because the user paused.
- All side sessions ended cleanly. The RM-052 prep found no new source defect; RM-053 still needs
  RM-071 correlation/file-size adaptation before replay. RM-060 and RM-062 reviews found no
  additional source issue.

### Machine state

- Every VM is stopped: test VMs `mcu-macos-27` and `mcu-macos-27b`, labs `mcu-macarena`,
  `mcu-osworld` and `mcu-osworld2`, and all golden/granted images. `mcu-macos-27` was rebuilt from
  `mcu-macos-27-granted` after its guest agent failed; permissions were refreshed and native-actions
  plus batch passed before the pause. The broken clone was deleted after verification.
- No `runner.ts run`, `gate.sh`, `vm-e2e.ts run`, guest `run.command`, approval watcher, test worker,
  fixture or test server remains. The last interrupted exact-head run cleaned both guests before
  the VMs were stopped.
- After this checkpoint is pushed, every auxiliary local Git worktree and its local branch are
  removed. The root checkout on `main` is the only remaining local workspace/checkpoint.
- gvproxy v0.9.0 built from source at `~/.local/bin/gvproxy`.
- Operator scripts in `ops/`: `gate.sh` (touched suites first, the rest split over both test
  VMs, failures rerun and compared with main in `.claude/worktrees/gate-main`, `--since`
  deltas, `--speed-only`, a speed gate of 20 samples per run pooled over two rounds with a third
  round deciding, token breaches only when both rounds show them), `merge.sh` (takes a branch or
  a gated commit), `lab-round.sh` (a full round without `--one-slot` holds both test VMs' locks
  and uses `osworld2` once MacArena is done), `watch.sh`, `vmssh`, `perf-compare.sh`,
  `smoke-r3.txt`, `smoke-r4.txt`, `smoke-osw-r4.txt`, `osworld-sample.txt`,
  `vm-main-failures.txt` (marks, lease-video), `suite-times.txt`. Local `gate.sh` and `watch.sh`
  include the catalog/explicit-suite and gate-process fixes described above; they are outside the
  repository checkout.
- `ops/secrets/anthropic-key` remains present with mode 600 for a later resume. It was pasted in
  chat: revoke it and delete the file when benchmarking ends.

### Next steps

1. Read this section, bring up only the two test VMs, verify no guest runner exists, then run the
   complete formal gate on the merged main. Do not accept focused evidence as the missing 95-suite
   ordinary matrix. Allow the known lease-video duration failure one isolated rerun; stop on any
   new signature.
2. Validate the newly merged RM044 and RM085 work in the same resumed gate: `rust-menus`, lifecycle,
   blocklist/category-policy and `benchmark-iteration`; then continue with RM-052, adapt/replay
   RM-053, and finish the RM-080 production cutover.
3. After each merge, bring the labs up, sync and run a smoke round. Run round 5 on all three suites
   when integration work no longer needs the two macOS slots, then compare with round 4.


## Historical bug log

The detailed append-only findings were split to keep each authored file within the repository limit:

- [Product and tool loop](benchmark/2026-10-17-product-tool-loop.md)
- [Runner and macOSWorld](benchmark/2026-10-17-runner-macosworld.md)
- [Rounds 2–3 and OSWorld](benchmark/2026-10-17-rounds-2-3-osworld.md)
- [Round 4, smoke and discarded runs](benchmark/2026-10-17-round-4-smoke.md)
