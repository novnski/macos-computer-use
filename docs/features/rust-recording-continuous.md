# Rust recording: continuous stream source (RM-025B)

Moved from [the recording slice](rust-recording.md) unchanged.

## Continuous stream source above 5 fps (2026-11-08)

Above 5 fps (and `engine` other than `sampled_asset_writer`) the session reads one
`SCStream` per recording (`engine: "sck_stream_asset_writer"`). ScreenCaptureKit sends no
complete frame while a window is static, so the old "wait 2 s for a fresh frame" rule failed idle
windows with `recording_frame_timeout` after a few frames. Failure modes, written before the fix:

- An idle window must keep a continuous timeline: one frame per slot for the whole duration.
- A field that moves or appears must never be masked at its new place on old pixels (the old
  place would leak its bullets), so re-masking an older native frame needs proof that its secure
  geometry still holds.
- A frame delivered while the first scan runs, or while the writer is busy, must not be lost
  forever if the window then stays static.
- A stream that stops, returns invalid metadata or never delivers pixels still fails closed.

Each output frame is masked with equal secure-field scans taken before and after it is chosen.
A complete frame delivered after the first scan began is used as new. An older, never-validated
frame is used only after three intervals (at least 100 ms) without newer pixels. A validated frame
is masked again only while no newer complete frame exists and both scans equal the geometry
validated when it was new; otherwise the session waits for new pixels and fails after 2 s.
Idle statuses no longer re-mask the newest frame without that geometry comparison.

VM evidence (session `2026-11-08T00-57-34-746Z`, `rust-recording` continuous case): 10 fps for
3 s gave 30 of 30 masked frames and 30 decoded frames; 30 fps gave 90 of 90. Every decoded frame
had the secure-field region at 115–125 (fill 120), at exact `index / fps` timestamps, with
`stopReason: max_duration`. This is a stock single-display Tart guest; physical multi-display
recording, audio and session-activity integration remain open.
