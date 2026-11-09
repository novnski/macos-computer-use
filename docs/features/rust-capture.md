# Rust ScreenCaptureKit still capture (RM-025)

The migration screenshot path uses public ScreenCaptureKit APIs directly from Rust through
`objc2-screen-capture-kit`. It has no Swift, TypeScript, browser, or private host runtime dependency.
`mcu_rust_screenshot {app, window_id?}` returns one PNG and bounded metadata. This migration-only
raw pixel probe does not publish an observation family or clear a fresh-observation requirement;
use a successful `mcu_rust_observe` for recovery. Production `macos_screenshot` separately
returns a paired capture authority. The optional window
ID must belong to the resolved app and map unambiguously to one of its AX windows; without it,
the focused/main AX window (or the app's sole window) must match exactly one owned Quartz window. Matching uses geometry;
when headless AX and Quartz origins differ, dimensions must identify exactly one candidate in the
owner's entire window list. No nearest-window fallback authorizes pixels. Windows on other Spaces
remain eligible. Capture selection enumerates the full WindowServer ID list and then resolves
its descriptions, using the same public CoreGraphics path as observation. ScreenCaptureKit also
requests off-screen windows. Explicit-ID ownership, unique AX matching, geometry revalidation and
secure-field scans still apply before any pixels are returned.
An explicit ID also requires the reverse AX-to-Quartz mapping to be unique: an unexposed
sibling with the same geometry cannot borrow another AX window's privacy scan.

## Failure contract

- A protected target or explicit user block is rejected by the shared target/operator gates.
  A `ConsentApps.<app key>.neverCapture` preference independently rejects capture. The existing
  password-manager bundle list and Keychain Access default to never-capture; an explicit false
  preference removes that capture-only default. Settings use the migration settings domain when
  configured and otherwise the existing worker preferences domain. Capture policy is read-only;
  confirmation handling stores a separate internal unresolved marker as described below.
  A fresh synchronized check immediately before returning pixels also refuses a preference
  changed while the native capture or privacy scans were pending.
- Accessibility and Screen Recording grants are required. This path never requests a grant or
  answers a system dialog. ScreenCaptureKit may show the system's first-capture confirmation.
  Its documented `SCStreamErrorDomain` / `UserDeclined` code (`-3801`) becomes
  `screen_recording_consent_required`, with no PNG and instructions to have the user answer it.
  Other SCK errors retain their numeric code only, avoiding localized user-controlled text.
- A successful screenshot does not establish that the user has accepted macOS's delayed
  confirmation. Result `confirmation=capture_succeeded_system_confirmation_unverified` makes
  that distinction explicit. A passive observer checks at one, three, and six seconds after the
  first attempt and every two seconds while a protected prompt naming this process is present.
  A fresh check before each screenshot refuses while it is visible. Each check is bounded to
  500 ms and reads protected static text only; it never dismisses or answers system UI. An
  unreadable prompt is indeterminate and preserves unresolved history across restart.
  The passive status, final pixel-release gate and bounded observer contract are documented in
  [Rust capture confirmation](rust-capture-confirmation.md).
- Before and after capture, a fresh bounded AX traversal finds secure fields. It never reads their
  values or children. A role/subrole/child read error, missing secure geometry, time/depth/node
  bound, window move/resize, or changed secure regions returns `capture_privacy_incomplete` and
  no image. A missing optional subrole or absent leaf children is not a read failure. Cycle
  detection prevents infinite trees. The limits are 6,000 nodes, depth 40, two seconds per scan,
  and at most 200 ms per AX read. The field rectangle has two points of padding on every side.
  Window selection and all geometry reads use the same per-object AX timeout and a shared
  two-second selection budget; setting a timeout on an app root does not affect its windows.
- Privacy fill is opaque `#787878`, applied to full-density normalized RGBA pixels before PNG
  encoding. It uses separate X/Y pixel ratios and the matched AX window frame; no encoded or
  unredacted image is retained by the engine. Results report the count and padded global regions.
- The native asynchronous capture has an eight-second bound. Request deadlines and cancellation
  are checked while waiting, in both callbacks, before redaction and after encoding. A late
  shareable-content callback checks again after ownership/filter setup at image dispatch, so
  cancellation during setup cannot launch a screenshot. An already-dispatched
  SCK call has no cancellation API: its late result is discarded and never returns an image.
  The eight-second deadline is checked again after native pixel normalization and after the
  waiting thread receives the result, so conversion or channel delivery cannot admit a late image.
  Errors are never automatically retried. The VM MCP-abort case requires a prompt caller abort
  during a fresh native AX read, no returned result/image and an immediate successful recovery
  capture. The dedicated engine cancellation suites own exact transport-level cancellation and
  terminal-span propagation.
- Requested and returned image dimensions are bounded to 16,384 per axis and 32 million pixels.
  A returned image must match the requested dimensions before allocating a normalization bitmap.
  Source byte order is normalized through a public CoreGraphics bitmap context, then converted
  from premultiplied to straight alpha for PNG before privacy fill. Fully transparent pixels have
  their hidden RGB channels erased; partially transparent native content retains its colours.

## Geometry and scope

`frame` and redacted regions use global desktop points with a top-left origin. `pixelWidth`,
`pixelHeight`, and `pixelsPerPoint` describe the returned upright window PNG. Every active
display intersecting the capture has its own `displayId`, global frame, pixel dimensions,
independent `scaleX`/`scaleY`, and `rotationDegrees`. Rotation describes the display; callers must
not rotate the PNG again. This supports windows crossing displays with different scales without
pretending there is one desktop-wide density.
Immediately before image dispatch, both a fresh CoreGraphics window row and ScreenCaptureKit's
window frame must stay within four points of the validated Quartz snapshot. The fresh read matters
because `SCShareableContent` can briefly retain a stale frame after WindowServer has resized the
real window. The bounded allowance covers CoreGraphics visible-shape insets on a stable translucent
window; the PID and window ID remain exact. Larger changes close the transient resize/move case
where the AX frame and secure rectangles return to their initial values before the final scan.
Single-window global clipping is disabled explicitly so off-display content uses the same complete
window coordinate system. The public `frame` remains the matched AX frame used for redaction;
its window-local transform is also the boundary for later OCR/marks integration, which must not
reuse another observation's tree or apply physical-display rotation to the upright PNG.

This tool is still images only. [Whole-display still capture](rust-display-capture.md) has a
separate `mcu_rust_display_screenshot` schema. Video, session recording, OCR, zoom and
paired observation screenshots are not implemented by this Rust tool. Unknown screenshot fields
are rejected rather than silently requesting a broader capture. Those existing production Swift
surfaces remain separate until their own Rust migration gate.

## Repeatable evidence

Central integration runs, from the candidate checkout:

```sh
"$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" bun scripts/vm-e2e.ts run mcu-macos-27 rust-capture rust-observe rust-protected-target rust-blocklist
```

`e2e/rust-capture.ts` refuses to run outside a hypervisor-verified E2E VM. It captures the native
AppKit privacy fixture, probes real green pixels and every pixel inside the secure fill, verifies
exact app/window ownership, exercises an unreadable native AX tree, cancels an in-flight capture
and verifies recovery, and checks explicit/default never-capture and unsupported-mode refusals.
The preference-race fixture writes its isolated never-capture setting during the native AX
scan; that same pending request must return `capture_excluded` without pixels.
An overlapping-window fixture exposes only one of two identical owned windows through
AXWindows; both explicit IDs must refuse instead of using the same privacy scan for either.
A window whose native geometry getter stalls for 750 ms must refuse within the per-read
privacy budget, even though its app root responds normally.
The transient-geometry fixture pins the original AX frame, then widens the real AppKit/WindowServer
window after explicit-ID pairing and the baseline frame read. Subsequent AX reads still report the
original frame; the fresh Quartz/SCK dispatch guard must refuse before image dispatch or a second
privacy scan. Two asymmetric native red/orange patches independently establish upright image
orientation, and pixel probes verify the entire padded privacy rectangle rather than only its
interior.
A separate translucent native window checks that decoding its PNG yields the original
premultiplied half-opacity green, rather than the quarter-density green from double premultiplication.
Its PNG is saved as `translucent.png` alongside the opaque privacy artifact.
A partially off-display native window also probes the original left-side green pixels and saves
`offscreen.png`, verifying that global clipping does not shift or omit that part of the image.
Existing protected-target and blocklist suites cover the shared guards.
The artifact is `artifacts/rust-capture-<stamp>/result.json`, `redacted.png`, `pixels.json`, and a
private trace. Twenty captures produce p50/p95 samples and maximum metadata bytes. Supplying
`--baseline <result.json>` to the suite checks p50 within the documented five percent noise
allowance and no metadata growth, but records `compared_unverified_baseline`: a file alone
cannot prove the fresh same-VM alternating protocol. Without a baseline it records
`measured_only`. Central validation must establish that provenance before a performance pass.

Static validation does not establish native runtime, first-confirmation UI, cancellation timing,
or rotated/multiple-display proof. Those require central VM execution; the still-capture suite
currently covers single-display metadata and leaves the physical display matrix explicit.
Its cancellation case aborts while a slow native AX read is in flight, verifies the caller receives
no image and then proves a fresh capture recovers on the same client. The detached stdio request's
terminal span is outside this suite's claim; late ScreenCaptureKit callback disposal remains
source-reviewed rather than independently exercised by that case.

## VM evidence (2026-10-21)

The final functional gate passed all five suites on `mcu-macos-27b`:

`~/Library/Caches/mcu-vm/mcu-macos-27b/out/2026-10-21T09-01-11-923Z/summary.json`

It records `rust-observe` 9s, `rust-capture` 18s, `capture-privacy` 22s,
`rust-protected-target` 6s and `rust-blocklist` 10s. After extracting the readiness/refusal helpers
to satisfy the authored-file size gate, the exact final `rust-capture` source passed again in 20s:

`~/Library/Caches/mcu-vm/mcu-macos-27b/out/2026-10-21T09-06-06-109Z/summary.json`

The public Rust artifact reports p50 75.3 ms, p95 172.3 ms and 702 maximum metadata bytes across
20 native samples. It labels that result `measured_only`; no alternating baseline, rotated/physical
multi-display, whole-display or video/session pass is claimed. This completes `RM-025A`, not the
parent `RM-025` task.

## Capture stabilization candidate (2026-11-09)

Failed JavaScript captures clear the binding's retained image metadata and mark image authority
invalid even when the binding has never captured successfully. Coordinate input checks this state
before a hidden tree refresh, returning `screenshot_required`. An explicit tree read restores element
input only. A successful new capture restores coordinate input. `coherence` phase 3 covers both
previous-image and first-capture failures, zero returned images, later element input and recovery.
Its first-capture cases also cover coordinate-to-coordinate and element-to-coordinate drags.
After a successful capture, malformed coordinate lengths and nonfinite endpoints must still be
refused without changing fixture clicks or text.

`perception-fingerprint` keeps changing its private suffix on every value getter until explicitly
disarmed, while preserving the public 4,000-character prefix. Its two refusal rounds use
`macos_screenshot`, whose required-image contract must return `observation_changed` after retries.
A plain `macos_observe` may instead return a fresh text-only successor with `screenshotSkipped`.
The fixture records switch/read counts and requires no image, no stale click and no action-gate
acknowledgement from a failed pair. These candidate checks still require the central macOS 27 VM
run. No runtime acceptance is established by the source changes.

Truncated-tree pairing remains strict. The native walker defers children after the first 150 and
rotates each completed batch into preorder. At the 500-row limit, boundary churn can change the
published sequence. A stable-prefix follow-up must trim the already-retained observation and its
capture alias before publishing, and omit OCR/mark targets derived from discarded rows. Comparing
sets or shortening only the serialized tree would retain authority over unseen controls.
