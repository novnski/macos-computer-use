# RM-025B integration preparation

RM-025B remains `in_progress`. This isolated candidate starts exactly at `e3de385` and combines
the authored siblings in this order: display `fe0f5cee`, video `afe8a90`, confirmation `00b1cc2`,
native display evidence `9ad04882`, and performance `c0bbd4d3`. No main, VM, host UI, fixture,
capture or full build operation is part of preparing this candidate.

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
after restart. These assertions require central execution and save repeatable artifacts.

## Central functional validation

From the exact clean candidate, build and run the repository checks first. Then use the shared
lock and test VM for this focused combined matrix:

```sh
"$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" bun scripts/vm-e2e.ts run mcu-macos-27 rust-foundation rust-observe rust-capture rust-display-capture rust-recording rust-capture-confirmation capture-privacy rust-protected-target rust-blocklist lease-video rust-engine-read-cancel rust-engine-deadline
```

Preserve `summary.json`, every suite log and each suite's artifact directory; bind the built
manifest/source SHA to the clean candidate before using them as evidence. Static checks cannot
establish native writer ABI, real pixels, cancellation timing, lifecycle cleanup or permission
behavior. No VM pass is claimed by this preparation.

## Separate acceptance lanes and remaining limits

`rust-capture-displays` and `rust-capture-perf` are opt-in and excluded from the default suite
matrix. `bun scripts/vm-e2e-suite-map.ts --all` exposes them to the central operator.

The [display matrix](rust-capture-displays.md) requires independently observed adjacent mixed
density outputs with native 90/270-degree rotation. A single stock Tart output or portrait mode
with zero native rotation must remain blocked. No proven backend recipe is supplied here.

The [performance protocol](rust-capture-performance.md) requires newly staged, clean baseline
and candidate builds, live alternating samples in one VM boot, stable baseline rounds and both
round/pooled latency and reply-size gates. Existing saved or unbound baselines cannot pass it.
It measures window still capture, not display or recording performance.

The [recording slice](rust-recording.md) is bounded 1–5 fps sampled window MP4 without audio.
Continuous/high-fps SCStream, physical display recording and session activity integration stay
open. The [confirmation fixture](rust-capture-confirmation.md) proves passive protected-owner
handling only after its native gate; it does not certify fresh monthly OS prompts or a user's
Allow/Deny choice. Those limits and all missing native/performance evidence keep RM-025B open.
