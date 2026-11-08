# RM-025B integration checkpoint

RM-025B remains `in_progress`. Main integrates whole-display stills, bounded sampled recording,
passive first-confirmation evidence, strict native display evidence and alternating performance
through product/E2E commit `d585e98`. Review fixes preserve admitted recording outcomes, remove
all product test hooks, fence publication, use independently observed secure-control geometry,
bind performance evidence to clean builds/one VM boot and keep confirmation traversal fail-closed.

## Shared boundaries

The engine retains one `CaptureOptions`/`ScreenCapture` definition in `capture.rs`, plus all
display, recording and confirmation types. Both engine enum directions, service dispatch,
operation names and every MCP router retain the sibling operations. Recording disconnect
cleanup remains in the server lifetime path. The native display path records each SCK outcome
through the shared confirmation state, including failed attempts; empty composition does not
invent an SCK outcome. Recording frames continue through the guarded still capture path.

`rust-foundation` requires the combined tool catalog. The native confirmation stand-in suite
requires a fresh display-only attempt to update evidence, keeps empty composition unattempted,
and refuses still, display and recording start while confirmation is unresolved, including
after restart. These assertions run centrally and save repeatable artifacts.

## Central functional validation

From the exact clean candidate, build and run the repository checks first. Then use the shared
lock and test VM for this focused combined matrix:

```sh
"$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" bun scripts/vm-e2e.ts run mcu-macos-27 rust-foundation rust-observe rust-capture rust-display-capture rust-recording rust-capture-confirmation capture-privacy rust-protected-target rust-blocklist lease-video rust-engine-read-cancel rust-engine-deadline
```

The integrated matrix at
`~/Library/Caches/mcu-vm/mcu-macos-27b/out/2026-10-21T12-08-03-854Z/summary.json` passes
foundation, observe, still/display/recording/confirmation, privacy, protected-target, blocklist
and both engine cancellation/deadline suites. Its only failure is unchanged legacy `lease-video`;
exact pushed baseline `232a91e` reproduces that timing failure at `12-19-11-413Z`.
Focused optimized-product receipts pass confirmation + still at `12-37-40-993Z`, display at
`12-47-22-614Z`, and recording at `11-41-33-458Z`. Hidden post-fsync/pre-link race ordering is
not manufactured with product hooks and remains explicitly unproven.

## Separate acceptance lanes and remaining limits

`rust-capture-displays` and `rust-capture-perf` are opt-in and excluded from the default suite
matrix. `bun scripts/vm-e2e-suite-map.ts --all` exposes them to the central operator.

The [display matrix](rust-capture-displays.md) requires independently observed adjacent mixed
density outputs with native 90/270-degree rotation. A single stock Tart output or portrait mode
with zero native rotation must remain blocked. No proven backend recipe is supplied here.

The [performance protocol](rust-capture-performance.md) passes at `12-43-03-122Z` with newly
staged clean builds on one VM boot. It measures window still capture, not display or recording
performance.

The [recording slice](rust-recording.md) is bounded 1–5 fps sampled window MP4 without audio.
Above 5 fps a window recording now reads a continuous `SCStream` and keeps its timeline while the
window is idle: 10 and 30 fps for 3 s produced 30/30 and 90/90 masked, decoded frames at exact
slot times (session `2026-11-08T00-57-34-746Z`). Physical display recording and session activity
integration stay open. The [confirmation fixture](rust-capture-confirmation.md) proves passive protected-owner
handling only after its native gate; it does not certify fresh monthly OS prompts or a user's
Allow/Deny choice. The strict display lane at `12-46-03-072Z` records one unrotated 2x display and
blocks for missing two-output/mixed-density/quarter-turn topology. That physical matrix plus
session-activity parity keep RM-025B open; continuous window streaming has single-display VM
evidence only.
