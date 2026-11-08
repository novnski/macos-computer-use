# Rust whole-display still capture (RM-025B)

`mcu_rust_display_screenshot {display_id, apps?}` returns one upright PNG of one active
display. `apps` narrows capture to 1–50 exact app names, bundle identifiers or decimal PIDs;
a name or bundle ID shared by several processes selects each of them (each still passes every
eligibility check).
With no filter, eligible regular apps are selected. This migration tool does not change the
production Swift tool catalog. Whole-display implementation does not complete RM-025B.

The engine types are `DisplayCaptureOptions` and `DisplayCapture`; MCP metadata contains
`display` (ID, global point frame, native pixel dimensions, separate X/Y scales and physical
rotation), `pixelWidth`, `pixelHeight`, captured `windows` (exact ID/app/frame/secure regions),
`excludedWindows`, `redactions`, `captureEngine`, `background`, `confirmation`, `pngBytes` and
`elapsedMs`. Metadata window order is front to back. Empty captures report
`confirmation=not_needed_no_windows_captured`; no successful native capture is inferred.

## Failure inventory and design

Before implementation, the privacy failure cases are:

- A system overlay, desktop, menu bar, worker window, blocked app or never-capture app leaks.
  Capture only exact owned, on-screen, layer-zero regular-app windows; compose them back to
  front on opaque `#28282c`. Never request a display image/filter. An excluded window may
  uncover an eligible window beneath it; no pixels of the excluded window are requested.
- A field appears or moves after its scan, an AX window cannot be paired injectively with a
  Quartz window, a window moves/closes, or privacy preferences change. Refuse the entire image.
  Scan secure fields before/after each native capture and once again before output; require
  unchanged selected window order, PID, geometry, app identity and display geometry.
- Secure fill is misplaced by per-display density, a negative desktop origin or clipping.
  Mask full-density window RGBA using its AX frame, compose by its Quartz frame, translate
  redaction metadata to that frame, then conservatively mask the display result again.
  X/Y density are independent; display rotation describes the already-upright image.
- A request selects arbitrary/unbounded content or allocates excessive memory. Bound the native
  list to 4,096 rows, 50 selected owners and 64 windows; limit both native windows and the
  display to 16,384 pixels per axis and 32 million pixels. Windows are processed one at a time.
- Cancellation or an eight-second overall deadline arrives during selection, SCK, scanning,
  composition or encoding. Share cancellation with the window capture, checkpoint every
  composition row and before returning, discard late results, and never retry capture.
- Grants or macOS confirmation are missing. Use the existing passive permission and shared
  confirmation gate; never request a grant or interact with system UI.
  Every attempted window SCK call updates the shared passive outcome and starts the bounded
  first-attempt observer, even if the composite later fails. Empty composition records no
  native capture outcome. The combined confirmation suite covers this boundary.

Unknown input fields are rejected. An inactive display, invalid filter or bounds violation
returns no image. A valid display with no eligible windows returns only the neutral fill.
Window failures fail closed rather than silently omitting a selected window. The returned
metadata names only captured apps/windows; omitted content is represented by a count.

## Central verification

Independent privacy-oracle failure cases (recorded before the E2E change):

1. A mask and its returned `redactedRegions` both shrink or move, letting a self-referential
   pixel query pass while part of the native secure control remains exposed. Publish the
   control's global bounds through AppKit view/window conversion and probe those bounds with
   the required two-point padding, independently of product metadata.
2. Missing, stale, wrong-owner or differently positioned fixture geometry silently supplies
   the oracle. Require the expected PID/window, compositor publication and stable independent
   control/window geometry before and after capture or recording.
3. A probe is clipped or rounding omits a padded edge. Use separate X/Y transforms, outward
   pixel rounding, explicit image bounds and exact measured pixel counts.
4. Video privacy is only checked in its first frame or excludes the mask boundary. Decode
   every frame and check the entire independently expected padded rectangle with RGB 108–132
   codec tolerance; do not shrink the expected area to avoid codec edges.
5. A failed privacy assertion loses the oracle or actual measurements. Save the independent
   fixture receipt, pixel queries and probe output before evaluating the privacy assertions.

Run only in the native-fixture VM through the shared lock:

```sh
"$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" bun scripts/vm-e2e.ts run mcu-macos-27 rust-display-capture rust-capture rust-foundation rust-observe capture-privacy rust-protected-target rust-blocklist rust-engine-read-cancel rust-engine-deadline
```

Exact optimized-product display evidence passes in 43 seconds at
`~/Library/Caches/mcu-vm/mcu-macos-27b/out/2026-10-21T12-47-22-614Z/summary.json`.
The integrated matrix at `12-08-03-854Z` passes the same suite in 39 seconds.

`rust-display-capture` must save `result.json`, `display.png` and `pixels.json` under
`artifacts/rust-display-capture-<stamp>/`. It checks real native green pixels, the entire
padded secure fill, neutral menu-bar/uncovered pixels, omitted never-capture and protected
windows, front-to-back composition of two eligible windows (`stacked.png`, `stacked-pixels.json`),
invalid inputs, transient resize, cancellation recovery, a preference race and a neutral empty
selection. It refuses to save pixels if returned
window metadata contains a non-fixture owner. An absent tool cannot pass this suite.
The required secure rectangle comes from the fixture's independently converted AppKit control
bounds, expanded by two points on each side. The oracle also requires the reported mask to cover
that rectangle; shrinking both product mask and metadata cannot shrink the expected pixel query.
`native-privacy-oracle.json`, private queries and `pixels.json` retain the independent receipt and
actual full-area measurements, including failures. Native geometry must remain unchanged across
capture, and every expected pixel must fit without query clipping.

Static checks do not prove native pixels, cancellation timing, system confirmation, physical
multi-display/rotation or performance parity. The respective sibling/central lanes own those
gates. The VM receipts above prove this single-display functional slice, not RM-025B completion.
