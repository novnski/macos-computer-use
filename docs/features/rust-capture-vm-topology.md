# Capture topology gate and the existing VM

This source inspection was performed on 2026-10-31. It did not start, configure or capture a VM,
operate a host display, request a permission, or establish the current guest's display inventory.

The strict `rust-capture-displays` lane requires two adjacent, active, unmirrored outputs, mixed
backing densities, and an independently reported native quarter-turn rotation. It also checks
negative origins, windows crossing a density boundary and off-display regions. The window PNG
must remain upright; physical display rotation must not be applied to it a second time.

The installed `tart set --help` exposes one `--display WIDTHxHEIGHT[pt|px]`, with display refit,
CPU/memory and disk options. It exposes no output-count or rotation option. The repository's
`scripts/vm-e2e-swift.ts` pins that one configured output to a matching mode; changing width and
height alone cannot establish native rotation. `native/AgentDesk.swift` can create an additional
virtual output with size and HiDPI settings and arrange its origin, but its supported selectors
contain no rotation setter. This may support a useful two-output/mixed-density subcase; it does
not establish the required quarter-turn case.

The installed SDK's public `VZMacGraphicsDisplayConfiguration.h` describes width in pixels,
height in pixels and pixels per inch. Its screen-based initializer explicitly says the guest
may not expose a mode with the requested host screen's backing scale. The public CoreGraphics
display-configuration header exposes `CGDisplayRotation` as a read. No public rotation mutation
is exposed by these existing controls. A portrait resolution with reported rotation zero must
remain blocked.

The central operator can run the existing opt-in lane against the same prepared guest:

```sh
bun run vm run 27 rust-capture-displays
```

Its `inventory.json`, final inventory, build receipt and preflight refusal are the evidence of
the topology actually observed. A blocked preflight is an acceptance gap, not a passing matrix
or a product failure. Neither changing the oracle nor synthesizing rotated metadata closes it.

The user has approved VM-only display coverage for this release. Physical rotated/mixed-density
hardware acceptance is excluded by that release decision; it is neither tested nor passed and
is not a release blocker. Feasible VM geometry, scaling, multiwindow composition and Agent Desk
coverage remain required.

No demonstrated recipe in the existing VM tools satisfies the complete strict topology. A future
separately scoped completion of that matrix
requires either a separately verified VM backend/configuration that actually reports the required
outputs/rotation, or a dedicated macOS hardware acceptance target with two adjacent displays of
different backing densities and an output reporting native 90/270-degree rotation. A literal
hardware run also needs an explicitly approved test-harness exception: current repository policy
and the existing suite require a hypervisor and prohibit host GUI/capture. It must not run on the
user's daily desktop by inference. These describe a future separately scoped acceptance lane; they
are not evidence that every possible virtualization backend is incapable of rotation.
