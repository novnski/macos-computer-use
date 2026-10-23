# Capture and Electron marks regressions

WindowServer and Accessibility can disagree during a real native window resize.
Window capture binds the requested PID/window to the compositor before SCK, compares
privacy regions and AX geometry afterward, then checks fresh WindowServer geometry
at the final image-return boundary. A mismatch refuses without returning pixels,
even when the app's AX provider continues reporting its original frame. A native
slow-read fixture publishes compositor readiness before capture exercises its fault;
selection deadlines remain privacy failures rather than ordinary missing-window results.

Electron's [AX enable implementation](https://github.com/electron/electron/blob/main/shell/browser/mac/electron_application.mm)
defers complete accessibility setup. Repeated requests restart its debounce. Request
setup once for a live application instance, bound the initial passive settle by the
existing read budget, and discard that cached setup when the instance terminates.
Its mode getter can report false despite successful native actions, so observation
metadata records the readback as unverified instead of claiming input readiness.
Every action still reports its independently observed effect; never replay an unknown result.

The deliberately non-activating Electron fixture sets
[`acceptFirstMouse`](https://www.electronjs.org/docs/latest/api/structures/base-window-options)
so inactive pointer clicks can reach its web contents. This is an explicit fixture
capability, not a claim that arbitrary Electron apps accept background pointer input.
The regression dispatches each initial AX press, coordinate click, text entry and
canvas-mark click once, saves native replies and DOM event receipts, and verifies the
original frontmost app keeps focus. The original 51-check marks suite remains intact.

Run through the existing reusable VM gate:

```sh
bun run vm verify --suite rust-capture --suite marks --suite marks-electron --suite build-accounting
bun run vm verify --all
```

`build-accounting` exercises the real Cargo status CLI while owned temporary compiler
folders are created and deleted. It does not lower compiler admission or storage limits.
Only vanished descendant directories are tolerated; unrelated I/O failures remain fatal.
All evidence is exported, verified and acknowledged before another fresh invocation.

Session video advances its append clock for repeated frames as well as new frames,
so stop does not add an already encoded idle span twice. Lifecycle hooks are installed
after the recording is registered: startup pumps the run loop, and an earlier timer
could otherwise cancel itself as idle. Native MP4 regressions retain the original
duration bounds and verify automatic stopping. Frame-status mixes vary by OS and
are recorded as diagnostics rather than required producer behavior. Recording state,
frame operations, lifecycle manager and callback support live in separate modules.

The marks fixture retains explicit Agent Desk coordinates instead of accepting AppKit’s initial primary-screen constraint. It remains invisible until its existing window-order safety check passes. Rendering, runtime setup, canvas assertions, distractions, Electron input and occlusion scenarios now live in separate modules; assertions and artifact names are preserved.

Native capture fixtures now wait for owner-bound AX/CoreGraphics window publication before testing slow reads, cancellation and preference changes. Preference-race fixtures publish a complete unarmed privacy tree before the test arms them. Readiness uses passive observations; capture actions are never replayed. Unexpected refusal text is retained before assertions, including failed runs.
