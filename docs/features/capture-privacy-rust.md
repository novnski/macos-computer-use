# Capture privacy: Rust engine contract (2026-11-08)

The Rust engine is the shipped product; where it differs from the Swift design in
[capture privacy](capture-privacy.md), this wins.

- Every still image (window, paired `macos_observe {includeScreenshot}`, display, zoom) is filled
  from secure-field scans taken before and after its pixels. A scan that is incomplete or that
  changes between the two refuses the image (`capture_privacy_incomplete`) instead of returning a
  partial one, so `redaction` is always `{complete: true, source: "scan", fill: "#787878"}`.
  Paired captures report `source: "scan"`, not `observation`.
- `redactions`/`redactedRegions` count only regions that touch the returned crop, so a zoom away
  from a secure field reports 0 while the retained capture keeps every region for pointer guards.
- Display captures add `windows`, `excluded {windows, apps, neverCapture, notRequested}`,
  `appRules: "off"` (approval belongs to the MCP host) and `background`. A name or bundle ID in
  `apps` that several processes share selects each of them; each owner still passes every
  eligibility check. An inactive display refuses with `display_not_found`.
- `macos_record`: `engine` is always `asset_writer` (the native frame source is `pipeline`, for
  example `sck_stream_asset_writer`); states are `starting`, `recording`, `finishing`,
  `completed`, `cancelled` and `failed`. Every status adds `redactions` (most regions in one frame)
  and `redaction {maskedFrames, maxRegions, fill}`. `stop` adds one `resource_link` per completed
  file. `engine: "recording_output"` refuses with `recording_redaction_unsupported`.
- Continuous (above 5 fps) recordings read a ScreenCaptureKit stream, which delivers no frame while
  the window is static. Each output frame is masked with fresh, equal secure-field scans taken
  before and after it is chosen. A complete frame that arrived after the first scan began is used
  as new; an earlier frame that was never validated (the stream's first, or one that arrived while
  the writer was busy) only after three intervals (at least 100 ms) without newer pixels. A
  validated frame is masked again only while no newer complete frame exists and the scans equal
  the geometry validated when it was new. A moved or new field waits for new pixels and, after 2 s
  without them, fails the recording (`recording_frame_timeout`).

## Capture by a sheet's window ID (2026-11-08)

An attached sheet is its own WindowServer window but not one of the app's Accessibility windows,
so `macos_screenshot {app, windowId}` with the ID a blocker names answered `window_not_found`.
Failure modes, written before the implementation:

1. **Wrong pairing.** A sheet ID paired with its parent window, a sibling sheet or another window
   would mask the wrong subtree. Exactly one `AXSheet` (attached to an AX window, or to such a
   sheet: two levels) must match the CG window's bounds, and exactly one of the app's layer-0 CG
   windows must match that sheet's frame and be the requested ID.
2. **Secure fields in the sheet.** The secure-field scan is rooted at the sheet, before and after
   the pixels, as for any window. A sheet whose content cannot be read completely (for example an
   out-of-process save or open panel) refuses with `capture_privacy_incomplete`; it never returns
   a partially masked image.
3. **Ordinary window IDs unchanged.** The sheet path runs only when no AX window maps to the ID.
4. **Observation binding.** The observation still roots at the owning window, whose subtree holds
   the sheet, and lists the sheet's window (`matchStrategy: "sheet"`) so pixel authority binds to it.
5. **The sheet closes or moves** between scan and return: the existing geometry, scan and CG
   bound revalidations refuse.
6. **App policy.** The sheet belongs to the same process, so blocked, never-capture, protected and
   operator checks apply unchanged. Display captures that list a sheet's window now scan it too.

Verification (session `2026-11-08T04-09-17-980Z`): `capture-privacy` case 14 attaches an in-process
sheet holding a plain and a secure field and captures it by the sheet's window ID. The result has
the sheet's window and bounds, one region from a complete scan, the field filled (also in a zoom)
and the plain text visible. `blockers` case 06's save sheet now resolves to its sheet and refuses
with `capture_privacy_incomplete`: its content is a remote view drawn by the open and save panel
service (the blocker's `remoteService`), whose children answer `kAXErrorNoValue` to this app.


See [capture privacy](capture-privacy.md) for the failure modes and interfaces this refines.
