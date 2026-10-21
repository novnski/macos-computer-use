# Rust capture: native display geometry evidence

This is an opt-in RM-025B evidence suite, not a completion claim. It captures real native
fixture windows through `mcu_rust_screenshot`; it does not configure a display, synthesize a
desktop, rotate an image, or substitute expected metadata for an observed display.

## Failure inventory (before implementation)

1. A single display, mirror pair, portrait resolution with zero rotation, or one density is
   mislabeled as a physical multi-display/rotation pass. Refuse before starting the server or
   opening fixture windows; save native inventory and an explicit `blocked` result, exit 2.
2. A rotated mode's native width is divided by the rotated desktop width. Compare each reported
   axis to the native mode and separately to AppKit backing conversion; a quarter turn swaps
   mode X/Y density, not the upright PNG.
3. A scalar transform silently substitutes X scale for Y. Map each global marker rectangle
   using returned width/frame width and height/frame height independently. Report whether
   unequal physical X/Y density was actually observed; equal axes do not certify anisotropy.
4. Negative desktop origins, crossing windows, or off-display areas shift/clamp the returned
   image. Verify full-window geometry and four asymmetric native colour markers, including
   markers outside the display union. Mere display-edge contact is not an intersection.
5. Fixtures are constrained by AppKit, not present in Quartz, or capture another owned window.
   Read their actual Quartz owner/ID/frame and AppKit marker positions; await publication and
   fail if placement differs. Each scenario has distinct dimensions and explicit window IDs.
6. Topology changes between inventory and capture, or stale fixture state supplies geometry.
   Re-read native inventory for every capture and after the run; reject any change.
7. A capture refuses or fails, but a retry hides it. Capture each window once and preserve
   failure evidence. Only passive native publication reads are retried.
8. A host runs the suite, pixels are accepted from a non-PNG, or a clipped probe has zero pixels.
   Require both the VM marker and hypervisor sysctl before native helper compilation; verify
   PNG dimensions and require every complete probe to fit and contain the expected colour.

## Required desktop and repeatable run

The installed Tart `set --help` exposes one `--display WIDTHxHEIGHT[pt|px]` mode. The existing
`scripts/vm-e2e.ts` also pins that main mode before suites. Neither is a documented mechanism
to create a second display or set `CGDisplayRotation`; a `1080x1920` mode with rotation 0 is
not rotated-display evidence. The stock `mcu-macos-27`/`27b` configuration must therefore be
treated as blocked until a native inventory demonstrates the prerequisites.

The lab owner must supply a dedicated macOS VM image/backend with two active, non-mirrored
native desktop outputs, an adjacent mixed-density pair, and at least one output whose
`CGDisplayRotation` is 90 or 270. The suite is intentionally read-only with respect to that
configuration. Example target geometry: primary `{x:0,y:0,width:1920,height:1080}` at 1x;
secondary `{x:1920,y:0,width:1080,height:1920}` at 2x and rotation 90. This is a required
configuration, not a claim that Tart can provision it. No tested backend/configuration recipe
for that physical matrix is currently established by this change. The saved inventory is
the reproducible acceptance check; absent a capable backend the gate remains blocked.

`rust-capture-displays` is registered as an **opt-in** VM suite with command
`bun e2e/rust-capture-displays.ts`, outside the default single-display matrix. Run
from the integrated candidate checkout, using the usual shared lock and a dedicated configured
test VM:

```sh
"$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" bun scripts/vm-e2e.ts run mcu-macos-27 rust-capture-displays
```

Do not run the suite directly on the host, change the user's displays, or enable Agent Desk
to manufacture a physical result. If runner preparation changes the intended main mode,
the lab owner must align its configured Tart mode with the required primary mode first.
No configuration, VM, lab, build, or UI action was performed while authoring this suite.

Current strict preflight evidence is
`~/Library/Caches/mcu-vm/mcu-macos-27b/out/2026-10-21T12-46-03-072Z/summary.json`.
The suite exits 2 with `outcome: blocked` after independently observing one active unmirrored
1920x1080 display at 2x and rotation 0. The saved plan refuses for
`two_active_unmirrored_displays_required`, `native_quarter_turn_rotation_required` and
`adjacent_mixed_density_displays_required`; it captures no pixels and claims no physical pass.

## Artifacts and scope

`artifacts/rust-capture-displays-<stamp>/result.json` records the copied build manifest (including
its source Git SHA when available), server binary hash, VM identity, hypervisor check, native
inventories, plan, per-window metadata, checks, and the terminal
outcome. `inventory.json` and `final-inventory.json` are independent CoreGraphics/AppKit reads.
Each captured case saves its actual PNG, exact pixel queries and `PixelProbe` measurements.
The manifest is recorded with `buildProvenanceVerified: false`; central integration must check
its binding to the candidate before using the artifact as source-bound evidence. An initial
preflight refusal also saves a separate `preflight-refusal.json`; it contains no
PNG and is not a product refusal or a physical pass.

The native fixture draws distinct colours and unequal patch shapes in each corner. Their
global point rectangles come from AppKit's own view/window conversion, independently of
the product metadata. The oracle checks upright pixels without applying display rotation,
the returned image's two axis ratios, native display metadata, a mixed-density crossing,
and an off-display marker. No new product module or schema is required. Whole-display
composition, video/session capture, first confirmation and performance have separate owners.

Static type/format/Swift checks establish source validity only. A successful run proves the
observed native virtualized desktop configuration; it does not certify physical monitor
hardware, unobserved rotations/scales, or unequal X/Y density when the inventory has equal
axes. The blocked preflight is native runtime evidence, not a successful physical matrix result.
