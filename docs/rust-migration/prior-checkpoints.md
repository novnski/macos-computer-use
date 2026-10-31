# Historical Rust integration checkpoints

These are dated observations preceding the current consolidation work. See the
[current tracker](../RUST-MIGRATION-TASKS.md) for pending scope and acceptance.

## Prior capture checkpoint

`RM-025B` retains partial implementation and outstanding acceptance. `RM-025A` completes exact
ScreenCaptureKit still-window capture, secure-field redaction, app/privacy refusal and real-pixel
evidence. The parent remains open for whole-display and video/session capture, first-confirmation
handling, physical multi-display/rotation and a provenance-bound performance comparison.
The five sibling slices and their review fixes are integrated through `d585e98`. Functional
display/recording/confirmation and alternating performance evidence pass; the strict physical
multi-display/rotation lane is blocked by the stock Tart VM's single unrotated 2x display.
See the [RM-025B integration checkpoint](../features/rust-capture-integration.md).
`RM-040D` is complete through `RM-040D3`. D1 owns observed AppKit insertion/replacement and bounded exact readback. D2 owns
AppKit key/control/focus delivery, foreground leases and Chromium's safe background-key refusal
with same-observation value reuse. D3 adds app-domain substitution suspension, an independent
crash owner, durable journal recovery, exact conditional restoration and privacy-safe reporting.
Its final integrated product/E2E HEAD is `4b0d424`.

Latest completed parent prerequisite: `RM-039` via `RM-039C`, focused failure-contract gate
`~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-20T20-51-14-719Z/summary.json`, final focused
split `2026-10-21T00-06-54-546Z` (8/11 pass) plus clean-boot exact retry
`2026-10-21T00-16-59-248Z` (3/3 pass), and same-boot 105-sample performance baseline/candidate
`2026-10-20T23-56-04-358Z`, `2026-10-21T00-01-00-702Z` with a passing transition gate.

Latest `RM-040D1` evidence: focused `rust-type-text` 15/15 scenarios
`~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-21T01-58-43-879Z/summary.json`; exact clean-boot
38/38 Rust matrix
`~/Library/Caches/mcu-vm/mcu-macos-27b/out/2026-10-21T02-28-24-864Z/summary.json`.

Latest `RM-040D2` evidence on `mcu-macos-27b`: focused `2026-10-21T06-03-40-291Z/summary.json`
passes 23/23 scenarios in 56s. Touched regression `2026-10-21T06-07-47-445Z/summary.json` passes
13/14 Rust suites plus `native-actions` (178s) and `chromium-input` (136s); its only failure is
pre-fix D1, which passes isolated in `2026-10-21T06-25-45-031Z/summary.json`. Exact final cold
matrix `2026-10-21T06-40-53-296Z/summary.json` passes 38/39, including D1 and D2. Its sole
`rust-read-budget` failure precedes action: `target application is ambiguous (2 matches)`.
Its exact isolated rerun passes in 21s in `2026-10-21T06-53-18-339Z/summary.json`; earlier isolated
`rust-foundation` + `rust-read-budget` both pass in `2026-10-21T06-38-47-241Z/summary.json`.
These are separate artifacts, not a clean 39/39 run. Paths share the root
`~/Library/Caches/mcu-vm/mcu-macos-27b/out/`; final product/E2E commit is `5ea830e`.

Latest `RM-040D3` evidence on `mcu-macos-27b`: focused
`2026-10-21T07-22-56-912Z/summary.json` passes the 26-scenario substitution, recovery,
restoration and privacy matrix in 29s. The final integrated parent gate
`2026-10-21T07-31-27-744Z/summary.json` passes `rust-type-text` in 29s,
`rust-type-text-d2` in 43s and `rust-type-text-d3` in 27s. Two attempts on
`mcu-macos-27` were discarded before test execution because its Tart Guest Agent did not answer.
The final D3 implementation/E2E range is `0ac5ca7` through `4b0d424`; both test VMs were stopped
after the gate.

Latest `RM-025A` evidence on `mcu-macos-27b`: the canonical functional gate
`2026-10-21T09-01-11-923Z/summary.json` passes `rust-observe` (9s), `rust-capture` (18s),
`capture-privacy` (22s), `rust-protected-target` (6s) and `rust-blocklist` (10s). The exact
post-helper-split `rust-capture` rerun passes in 20s at
`2026-10-21T09-06-06-109Z/summary.json`. Its 20 native samples are measurement-only
(p50 75.3 ms, p95 172.3 ms); no alternating baseline/performance pass or physical rotated display
is claimed. Final still-capture implementation/E2E range is `f21a897` through `fa67c46`; both test
VMs were stopped after the gate.

Latest `RM-025B` evidence on `mcu-macos-27b`: integrated functional matrix
`2026-10-21T12-08-03-854Z/summary.json` passes all eleven Rust/new/shared capture suites; only
unchanged legacy `lease-video` fails its media-duration timing check. Exact pushed baseline
`232a91e` reproduces that duration failure (and two foreground-busy checks) at
`12-19-11-413Z`, so it is shared rather than an RM-025B regression. Exact optimized-product
focused evidence passes confirmation + still capture at `12-37-40-993Z`, display capture at
`12-47-22-614Z`, and hook-free recording at `11-41-33-458Z`. The provenance/negative contract
and alternating live performance gate both pass at `12-43-03-122Z`: stable baseline spread 0.4%,
candidate p50 144.1 ms versus baseline 147.3 ms, both round p50 gates and reply-size gates pass,
and every measured image has native pixel proof. Physical lane `12-46-03-072Z` is honestly
`blocked`: one 1920x1080 2x display, rotation 0, with no two-output/mixed-density/quarter-turn
topology. RM-025B stays open for that native matrix, continuous/high-fps streaming, session
activity integration and the explicitly unproven internal publication-order races.

Latest `RM-043` evidence on `mcu-macos-27b`: the exact-source canonical gate
`2026-10-21T10-18-58-693Z/summary.json` passes `rust-workflows` (60s),
`rust-pointer-cleanup` (10s) and `rust-pointer-foreground` (36s). The workflow lane keeps the
MCP server alive while seven inert peers saturate engine admission, cancels the live request,
proves the active socket and process-shared action lock are released, and separately proves
disconnect cleanup. The wider 36-suite regression is intentionally split: integrated run
`09-42-51-680Z` passed 22/23 suites and its sole pre-action D2 inactive-fixture failure passed
cold in `09-51-44-404Z`; the remaining input/focus/pointer suites passed through
`09-53-50-959Z`, `09-57-57-538Z`, `10-07-53-035Z`, `10-10-07-421Z` and the canonical gate
above. The two post-cancellation action-lock handoff races were fixed and rerun in the canonical
gate. No single
clean 36/36 artifact is claimed. Final implementation/E2E range is `662af61` through `30f50c7`.

Latest `RM-044` subset evidence on `mcu-macos-27b`: the canonical combined gate
`2026-10-21T16-38-38-485Z/summary.json` passes `rust-menus` (33s) and
`rust-system-lifecycle` (34s, 24/24). Lifecycle repeat passes at `16-15-47-895Z` and
`16-18-20-669Z`; the latter pre-fresh sweep is empty. Focused menu evidence at `15-19-54-919Z`
retains the 83ms saturated cancellation lock handoff, exact flushed cancelled span, and embedded
post-dispatch Unknown outcome. Blocklist, workflows, foundation, deadline and read-cancel pass in
`16-20-56-448Z`; IPC passes cold at `16-27-32-025Z`; key/focus/foreground/action and
capture/D3/protected/intervention regressions pass in the split artifacts recorded by the
[integration report](../features/rust-rm044-integration.md). RM-044 remains pending because system UI,
broader topology/lifecycle operations and production schema/catalog ownership are still open.

Latest `RM-071` evidence on `mcu-macos-27b`: the exact-source telemetry gate
`2026-10-21T17-25-40-560Z/summary.json` passes the failure, crash, rotation, ownership,
diagnostics and correlation contract in 7s. Its `result.json` records emit p95 4.041 microseconds,
bounded child-exits-before-drain FIFO cleanup in 2ms, and four-span gateway/server/app chains for
wait, batch, workflow, menu, display capture, recording status and permissions. The exact-final
13-suite regression passes completely at `2026-10-21T17-26-59-224Z/summary.json`. An earlier
`mcu-macos-27` attempt is discarded as infrastructure-only because its Tart Guest Agent never
answered and no suite ran. Final integration/E2E head is `db2b4f2`; comparative startup, gateway,
resource and idle-performance evidence remains owned by `RM-072`.

Latest `RM-050` checkpoint on `mcu-macos-27b`: final exact-head core gate
`2026-10-21T18-42-55-161Z/summary.json` passes `rust-js` (3s), `rust-telemetry` (9s),
`rust-foundation` and `gateway-rust` (64s). The JS artifact covers 92 persistent, async,
prototype-isolation, bridge-validation, cancellation and cleanup cases; a live CPU cell settles as
cancelled and its server exits in 185ms. Native coexistence passes across workflows, D1/D2/D3,
capture and the Rust app in the split artifacts recorded by the
[integration report](../features/rust-javascript.md). Clean same-boot performance evidence at
`18-35-00-048Z` (baseline `e00fb41`) and `18-39-00-902Z` (candidate `a6786dc`) passes all 105
samples per side and the same-contract gate with distinct product hashes. RM-050 remains pending:
the migration-only catalog still exposes `mcu_rust_js`, and native/browser bindings plus production
`js` publication remain owned by RM-051/RM-053/RM-080.
