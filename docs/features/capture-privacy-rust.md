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

See [capture privacy](capture-privacy.md) for the failure modes and interfaces this refines.
