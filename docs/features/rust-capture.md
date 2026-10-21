# Rust ScreenCaptureKit still capture (RM-025)

The migration screenshot path uses public ScreenCaptureKit APIs directly from Rust through
`objc2-screen-capture-kit`. It has no Swift, TypeScript, browser, or private host runtime dependency.
`mcu_rust_screenshot {app, window_id?}` returns one PNG and bounded metadata. The optional window
ID must belong to the resolved app and map unambiguously to one of its AX windows; without it,
the focused/main AX window (or the app's sole window) must match exactly one owned Quartz window. Matching uses geometry;
when headless AX and Quartz origins differ, dimensions must identify exactly one candidate in the
owner's entire window list. No nearest-window fallback authorizes pixels. Windows on other Spaces
remain eligible.
An explicit ID also requires the reverse AX-to-Quartz mapping to be unique: an unexposed
sibling with the same geometry cannot borrow another AX window's privacy scan.

## Failure contract

- A protected target or explicit user block is rejected by the shared target/operator gates.
  A `ConsentApps.<app key>.neverCapture` preference independently rejects capture. The existing
  password-manager bundle list and Keychain Access default to never-capture; an explicit false
  preference removes that capture-only default. Settings use the migration settings domain when
  configured and otherwise the existing worker preferences domain. No new preferences are written.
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
  first success and every two seconds while a protected prompt naming this process is present.
  A fresh check before each screenshot refuses while it is visible. Each check is bounded to
  500 ms and reads protected static text only; it never dismisses or answers system UI. An
  unreadable prompt does not prove consent and SCK continues to decide its own outcome.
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
  Errors are never automatically retried.
- Window dimensions are bounded to 16,384 per axis and 32 million pixels. Source byte order is
  normalized through a public CoreGraphics bitmap context before privacy fill.

## Geometry and scope

`frame` and redacted regions use global desktop points with a top-left origin. `pixelWidth`,
`pixelHeight`, and `pixelsPerPoint` describe the returned upright window PNG. Every active
display intersecting the capture has its own `displayId`, global frame, pixel dimensions,
independent `scaleX`/`scaleY`, and `rotationDegrees`. Rotation describes the display; callers must
not rotate the PNG again. This supports windows crossing displays with different scales without
pretending there is one desktop-wide density.

This stage is still images only. Video, session recording, whole-display capture, OCR, zoom and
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
Its cancellation case aborts a slow native AX read; late ScreenCaptureKit callback disposal
remains source-reviewed rather than independently exercised by that case.
