# Rust action successor safety and performance

Status: RM-039C complete on 2026-10-21; this completes parent task RM-039.

## Authority and read-health contract

Every action consumes its original observation immediately before dispatch. The paired successor
has one monotonic deadline: the earlier of the request deadline and 1.3 seconds. Immediate routes
perform one bounded read; adaptive AXPress/key/pointer routes may poll inside that same deadline.

- a complete changed adaptive read becomes a candidate and must survive a 75 ms quiet confirmation;
- when a slow read leaves less than the usual 75 ms + 250 ms headroom, a pending candidate still
  gets one confirmation if 75 ms + this paired read's fastest read (floor 40 ms) fits before the
  same deadline. It follows the same rule. If it cannot finish, for any reason, the result is the
  healthy cap below;
- a healthy cap returns an effect with `settled: false`, `requiresObservation: true` and no ID or
  rows. Its diagnostic kind may be changed or unchanged;
- first/later native errors, time-cut or structurally incomplete reads return dispatched success,
  `requiresObservation: true`, a stable `postReadError`, and no effect or authority;
- cancellation, request timeout, operator stop, lease loss or intervention still wins as a
  post-dispatch unknown error. The consumed action is never replayable.

Structural health distinguishes an ordinary caller limit/depth truncation from missing required AX
data. Strict successors use exact stable-ID prior child counts: absent children are safe for the same
previously empty element or a new known leaf, but not for a previously populated or new container.
One fast structural omission gets a single 75 ms retry; timeouts do not. Secure controls remain
no-read leaves. Title-bar control subtrees are excluded independently in before/after settlement
predicates, while full effect counts retain every stable-ID change.

AX calls can ignore their configured messaging timeout. Each native successor read therefore runs
in a detached, passive worker behind a service-side channel deadline. The caller checkpoints
cancellation/intervention every 25 ms and drops late results at the hard wall. At most four late
reads may exist; they cannot access the observation store, lease or intervention read. The sole
non-passive exception preserves the established one-time Chromium renderer publication for an
observation-free app-menu successor.

## VM failure proof

`rust-successor-faults` uses fresh native processes for first-read, later-read, partial and healthy
cap modes. The final artifact proved:

- first read: `app_unresponsive`, 1.054 s, no authority;
- later read: complete first pass, fault 683 ms later, hard-bounded no authority;
- partial read: earlier rows survived but no ID/effect was issued;
- healthy cap: 1.305 s, unsettled effect, no authority;
- every original ID replayed as stale without another AXPress, and every cleared mode recovered from
  a fresh observation.

### Fixture main-thread stalls on macOS 27

Runs on 2026-11-06 showed the fixture's main thread stalling for 284-669 ms around a recovery, which
missed the 1,300 ms budget. The stalls stopped once the guest's Terminal no longer reopened 129
saved windows at login (`scripts/vm-terminal-session.ts`): the next runs measured 0 ms in every
scenario and settled near 780 ms. The recovery oracle therefore stays strict: an unsettled recovery
is a regression. The fixture still samples its main thread during any stall and writes
`private/<mode>.json.stalls.jsonl`, with module and symbol names only.

Focused pass:
`~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T20-51-14-719Z/summary.json`.
The expanded 37-suite matrix was 31/37 at
`~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T21-06-10-110Z/summary.json`;
the six exact fixes were proven through `21-23-46-939Z`, `21-31-47-047Z` and the cold set-value
`21-35-07-136Z`. On the final product, the touched 11-suite set was 8/11 at
`2026-10-21T00-06-54-546Z`; its three exact cold retries passed at `00-16-59-248Z`.

## Repeatable Rust action gate

`rust-action-perf-main` and `rust-action-perf` each write a versioned `result.json` and `report.md`.
They run one warmup plus 20 measured samples for immediate, unchanged, delayed 600 ms, first-hung
and later-hung paths. Every row records dispatch, settle and MCP wall time, response authority,
effect/error, exact down/up delivery and fixture fault coverage.

`bun run build` writes `dist/rust-build-manifest.json` with the clean source commit/branch, build
duration and SHA-256/size of `mcu-app` and `mcu-server`. The VM rehashes the copied binaries before
sampling. The gate requires expected SHAs, fresh same-boot VM/OS identity and distinct Rust builds.
The RM-039B→C transition compares dispatch latency plus candidate absolute budgets; it deliberately
skips relative wall/settle comparisons because RM-039B could return stale authority before doing
equivalent work. Future same-contract runs compare all three timings.

Final cold same-boot evidence:

- RM-039B harness-only product baseline (105/105):
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T23-56-04-358Z/summary.json`;
- RM-039C candidate (105/105):
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-21T00-01-00-702Z/summary.json`;
- transition gate: pass with no failures/blocks at
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-21T00-01-00-702Z/artifacts/rust-action-perf-candidate/gate.json`.

The final candidate p50/p95/max wall times were 700/842/847 ms immediate, 1362/1371/1375 ms
unchanged, 840/843/852 ms delayed, 1349/1377/1393 ms first-hung and 1357/1377/1386 ms later-hung.
All 20 first-hung and 15/20 later-hung samples exercised the real fault; the other five later cases
safely reached the cap before starting a second AX pass. Dispatch p50/p95 stayed inside the
transition gate.
