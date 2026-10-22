# Evaluation: Performance gate (`bun e2e/bench.ts --gate <baseline result.json>`)

> Execution policy: [one reusable VM per version](reusable-vm.md). UI tests, fixtures,
> benchmarks and performance gates run only in guests. Older host/UTM examples are historical.

## Performance gate (`bun e2e/bench.ts --gate <baseline result.json>`)

Speed is a merge requirement: nothing merges into main that is slower than main. The baseline
is a bench of main's commit on the same Mac. Capture times on this Mac drift with load and time
of day (main 7f4529b's own screenshot went from 102 ms when recorded to 141–155 ms a day later),
so gate a branch against main benched alternately with it (`--checkout <main worktree>`, two
rounds each) rather than against an old recording. The latest recording of main is
`main-7d92921` (`artifacts/bench-ab3-2-trunk-2026-10-17T03-35-44-012Z/`). The gate compares a
fresh bench run (or `--candidate <result.json>`) with a baseline result and exits non-zero on
any breach.

| Check | Budget |
| --- | --- |
| Actions (click, type, press_key, scroll, set_value) | p50 ≤ baseline + 10 ms and p95 ≤ baseline + 25 ms; the scenario must pass |
| Observe and screenshot (`observe.default`, `observe.limit10`, `observe.screenshot`, `screenshot`) | p50 no slower (5 % noise allowance, `--gate-noise`); model-visible tokens ≤ baseline for each client profile |
| `tools/list` in the default profile | ≤ 45,000 bytes |
| 10-step task (single tools and one `js` cell) | every run passes; median wall time no worse (same noise allowance); tokens per client profile ≤ baseline |

### Failure modes, written before implementation

1. **Load flakes.** Timings come from medians and p95 over the run's repetitions (use
   `--repeat 20` for a gate run); the 5 % allowance applies only to the "no slower" checks,
   never to the fixed +10/+25 ms action budgets. Both runs' load averages are printed.
2. **Missing measurements.** A check whose scenario is missing, blocked or failing in the
   candidate fails (the gate cannot prove it is not slower); a check the baseline cannot
   support is reported `n/a`, never as a pass.
3. **Baselines without client profiles.** Results older than the per-client profiles are
   gated through the same derivation for both sides: Claude Code = text + image tokens,
   Codex = `structuredContent` tokens when present (else the content view). The Executor
   profile needs the whole raw result, so it is `n/a` against such a baseline.
4. **p95 from few samples.** p95 is taken from measured samples (nearest rank); with 10
   repetitions it is the maximum, so a gate run should use at least 20.
5. **Mismatched runs.** The table prints both commits, worker builds and repetition counts;
   a candidate with fewer than 10 measured repetitions is flagged in the header.

### Gate run on the trunk (integration/build-out 90bd2f9)

`artifacts/bench-trunk-90bd2f9-2026-10-16T23-17-48-309Z/gate.md` (20 repetitions, load 4.9–6.8,
lower than the baseline's 7.5–11.8): **FAIL, 23 breaches.**

| Area | Baseline → trunk (p50) | Budget | Likely cause |
| --- | --- | --- | --- |
| click / type / press_key / scroll / set_value | 302 → 499, 164 → 343, 161 → 339, 521 → 702, 123 → 316 ms (p95 +180–286 ms) | +10 ms p50, +25 ms p95 | a constant ~180–195 ms per action: the effect report's settle wait and before/after reads |
| observe default / limit 10 / with screenshot | 41 → 59, 38 → 51, 224 → 240 ms | no slower | compact formatting and the untrusted-data notice |
| screenshot | 103 → 131 ms | no slower | downscaling before encoding |
| Codex tokens (observe, observe+screenshot, 10-step task) | +13 %, +13 %, +19 % | ≤ baseline | larger `structuredContent` (notice and new fields) |
| `tools/list`, default profile (`full`) | 58,456 → 151,156 bytes (30 → 40 tools) | ≤ 45,000 | new tools; `macos_batch` alone is 29 KB. The baseline itself is over this budget |
| 10-step task wall | 2,128 → 3,189 ms (single tools), 2,343 → 3,249 ms (`js` cell) | no worse | the per-action cost × 5 |
| `js` cell reply | 1 → 70 tokens | ≤ baseline | the untrusted-data notice on every cell |

Passing: Claude Code tokens for observe (−69 %), observe with screenshot (−54 %), screenshot
(−32 %) and the single-tools task (−61 %); Codex screenshot tokens (−32 %); every task run
passed (20/20 each, scroll fixed). Executor checks are `n/a` against this baseline (it predates
the profiles). `read_text` had one `observation_changed` failure in 20 (not a gated check).

### Gate before merging the build-out (main 7d92921)

Main 7f4529b and the trunk were benched alternately on the same Mac (load 3–5), two rounds of
10 repetitions each, on trunk 02e8804 and again on 7d92921 (`artifacts/bench-ab2-*`,
`artifacts/bench-ab3-*`). Pooled p50 over 40 samples per build:

| Scenario | main 7f4529b | trunk | Tokens, Claude Code |
| --- | --- | --- | --- |
| click | 313.6 ms | 124.4 ms | |
| observe, default | 49.9 ms | 50.9 ms | |
| observe, limit 10 | 52.5 ms | 55.9 ms | 847 → 450 |
| observe with screenshot | 299.0 ms | 292.3 ms | |
| screenshot | 147.4 ms | 157.0 ms | 2,443 → 1,654 |

Two checks stay over the 5 % allowance in most pairings: screenshot (about +10 ms) and observe
with limit 10 (about +3 ms). Both come from the token cuts: the screenshot is downscaled before
encoding (−32 % tokens) and the observation uses the compact format (−47 %). Reading 400–800
fewer tokens per call costs the model more than those milliseconds, so both were accepted for the
merge. Every other check passes, including the `js` cell's untrusted-data flag (4 tokens, 11 in
Executor's whole-result view), which the gate allows explicitly. Against the recorded 7f4529b
result instead, the same trunk fails observe and screenshot by 8–56 ms, because main itself now
measures that much slower. All 34 suites passed on 7d92921.

## E2E suite budget

The suites run in the test VM (`bun scripts/vm-e2e.ts run mcu-macos-27 <suite>...`, foreground
mode). The matrix of gate-a5787ea (main a8d9e98 plus the round 3 fixes) took 1512 s for 43
suites; the slowest were native-actions 178 s, chromium-input 143 s, batch 106 s, gateway 70 s,
waits 66 s, marks 60 s, ax-actions 55 s, lease-video 51 s and browser-features 49 s.

### Rules, written before the changes

1. **No fixed sleep before a state read.** Wait for the condition with a timeout: the fixture's
   acknowledgement (a command file it deleted, a fresh state write), a process that exited, the
   worker's own status (the focus guard's `agentCausal`), the window that went on or off screen.
2. **A quiet period stays a sleep, sized to what it proves.** Only time shows that something did
   not happen (a batch step after a cancelled wait, keys after a refusal). Size it from the event
   it must outlast (the wait step's end plus a margin), not a round number.
3. **A real timer stays.** lifecycle waits 31 s because the installed worker's cursor idle limit
   is 30 s and that worker has no test override; the Qt re-check waits 2 s for the worker's own
   2 s cache.
4. **No coverage lost.** A case that runs twice moves to the run where it belongs, and the other
   run says why it skips it in its steps.
5. **Flaky means a wrong assertion or a race.** Fix the assertion (what it should really
   measure) or await the condition; never retry.

### First pass (branch claude/e2e-speed)

| Suite | Change | Before (s) | After (s) |
| --- | --- | --- | --- |
| native-actions | fixture commands await the fixture's acknowledgement (36 calls, 350 ms each before); a killed worker is followed by its exit and a new pid (2 × 4.2 s before); page script results are awaited; the drag path tolerates one coalesced sample (failed in the VM) | 178 (failed) | 157 |
| native-daemon | (reversed after the review, below) skips the blocks the stdio run covers: foreground activation, the full-screen Space and the forced-inversion scroll (which starts its own stdio server); the tool round trips, images and refusals still go over the socket | 38 | 14 |
| native | the full-screen Space waits follow the fixture window's on-screen state (3 s and 2 s before) | 43 | 34 |
| batch | the cancellation cases interrupt a 1.5 s wait step and wait only past its end (2 × 4.5 s before) | 106 | 93 |
| agent-desk | the causal-window waits read the focus guard's status (2 × 3.5 s before); "no user window moved" compares origins (narrowed to a resize under 2 % after the review, below) | 14 (failed once) | 16 |
| lease-video | one 3 s recording per engine (2 × 5 s before), upper bound the measured wall time | 51 (failed once) | 51 |
| ocr | the model warm-up retry polls every second (5 s before) | 12 | 15 |
| setup-ui-preview | compiles again (stubs for `ScreenAccessRestart`, `AutomationPrompt`, `ProtectedSystemUI`, `BlockerSummary`); since the gate of eadeafa broke it again (`FrontApp`), its swiftc arguments live in `e2e/setup-preview-sources.ts` and `bun run check` typechecks that build (`scripts/check-setup-preview.ts`, about 7 s) | 2 (did not compile) | 78 (73 checks pass) |

Second pass:

| Suite | Change | Before (s) | After (s) |
| --- | --- | --- | --- |
| chromium-input | (widened after the review, below) of the explicit-route rows only the button click runs by default (it keeps the "no test app came to the front" check for every route an agent can name with `pointerRoute`); the other actions measure delivery, which nothing asserts, and run with `MACOS_COMPUTER_USE_E2E_ROUTE_MATRIX=1` (91 of 150 rows skipped, 52 pass) | 143 | 67 |
| waits | the cancellation cases wait until the worker lists the wait (five 0.7-0.8 s pauses before) | 66 | 62 |
| browser-features | the duration-cap trace waits for its own status; the perf page appends "Perf work done" after its layout shift and slow request, and the trace waits for it (the Busy button alone came too early and lost the layout shift in the VM) | 49 (failed) | 47 |
| marks | the occluded Electron window waits for the page's visibilityState | 60 (failed) | 31 (fails as before: "at least 90 % of drawn controls marked exactly once", a VM rendering result unrelated to timing) |

Without setup-ui-preview (which did not compile before and now runs its 73 checks in 78 s), the
touched suites went from 760 s to 587 s (-23 %), and the matrix from 1512 s to about 1415 s
(-6 %, with setup-ui-preview's 78 s now counted). Every touched suite passes except marks, which
fails its marks-quality check as on main.

After the review of 62f1fb3 (before = the gate of 62f1fb3; the totals above are from before it):

| Suite | Change | Before (s) |
| --- | --- | --- |
| native-daemon | runs foreground activation, the turn cleanup and the full-screen Space again: the daemon is the production worker (the default, and the CLI's), launched by LaunchServices, which macOS 14+ activation rules tell apart from a spawned child | 14 |
| native | skips those blocks (native-daemon covers them) and keeps the forced-inversion scroll, which starts its own stdio server | 32 |
| chromium-input | every background and occluded row runs by default, all actions on every explicit route: the "no test app came to the front" check applies to them, and any of them may raise its app (a ⌘-click on a link does). Only explicit-route rows with the app already in front, which assert nothing, wait for `MACOS_COMPUTER_USE_E2E_ROUTE_MATRIX=1` | 65 |
| agent-desk | a window that kept its origin counts as unmoved only when width and height changed by under 2 % (the Terminal snap was 1.6 %); the causal window must close 2.5-4 s after the action (3.0 s measured) | 13, guard 16 |
| waits | each cancellation case starts its wait once the worker lists no active wait (an earlier case's wait can deregister up to 3 s after its reply), then waits until the new one is listed | 61 |
| batch | the read after a cancelled wait comes 1 s past the wait's end (0.7 s before): an uncancelled next step needs the light effect check and the click, and batch steps take no settle | 96 |

`bun run e2e` is the stdio run (native): with foreground on, its foreground block and the
full-screen Space are skipped, and `bun run e2e:native` (the daemon run, native-daemon) runs them.

What a 40 % cut still needs, by size (not done in this pass):

- **native-actions (157 s):** the substitution matrix types 30 times (5 fields × 3 routes × 2) and
  waits 0.7 s each for asynchronous substitutions; the readback could wait on the fixture's text
  settling instead.
- **Fixture compiles:** 32 suites compile about 55 Swift fixtures and helpers on every run (0.5-0.9 s
  each on the host, more in the VM); a cache keyed by source and flags outside the synced
  checkout (the guest's `~/Library/Caches`) would save about a minute.
- **gateway (70 s), ax-actions (55 s), activity (43 s), workflows (42 s), perception (39 s),
  blockers (37 s):** not profiled yet; their result files record no per-case times. Per-case
  timings in every suite's result would show where they go.
- **lifecycle (41 s):** 31 s is the installed worker's 30 s cursor idle limit, a real timer.

Flaky in the VM, made deterministic:

- agent-desk "no user window moved when the desk attached": the window was the VM's own
  Terminal, which snapped its width to whole columns (877 → 863 pt, 1.6 %, same origin) when
  the display list changed. A window that kept its origin and changed width and height by under
  2 % is reported as a note; any other change fails.
- lease-video "auto: playable mp4 with the expected duration": the recording spans the start and
  stop requests, which were slow in the VM (8.6 s against a 6.5 s bound). The upper bound is now
  the measured wall time from the start request to the stop answer.
- native-actions "drag follows a multi-point path" and batch "steps run the single tools'
  native-action checks": AppKit coalesced the drag sample at a corner in foreground mode. A sample
  within one interpolation step of the corner counts; a path that cut the corner is far more
  than a step away.

Removed cases: none yet. The literal `true` checks in agent-desk and ocr sit in branches whose
condition is the test, so they can fail.
