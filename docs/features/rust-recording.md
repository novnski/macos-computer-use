# Rust app/window recording slice (RM-025B)

The Rust engine owns bounded, sampled app/window MP4 recordings. It acquires each frame with
the existing public ScreenCaptureKit still-window path and feeds only its privacy-masked RGBA
pixels to public AVFoundation `AVAssetWriter` / `AVAssetWriterInputPixelBufferAdaptor` and
CoreVideo APIs. There is no Swift, TypeScript, external encoder, browser or private host runtime
in the product path. The Swift decoder is a VM test-side probe only.

This is the intentionally bounded 1–5 fps slice, not continuous/high-fps `SCStream` parity.
It does not complete RM-025B or change production Swift recording defaults. Still screenshot
work, first-confirmation handling, physical display coverage and alternating performance gates
remain separately owned.

## Interface and ownership

- `mcu_rust_recording_start {app, window_id?, fps?, max_duration_seconds?, max_bytes?, audio?, engine?}`
  resolves one exact owned window. Defaults: 2 fps, 60 seconds, 16 MiB, audio false,
  `engine: "asset_writer"`. Bounds: 1–5 fps, 1–300 seconds, 64 KiB–256 MiB finalized output.
  Only even source dimensions from 2 through 3840 pixels per axis are supported. Larger or odd
  dimensions refuse; no implicit crop or scale changes the privacy coordinate system.
- `mcu_rust_recording_status {recording_id?}` reads only the current MCP session's recording.
  Omit the ID after an uncertain start to inspect that session's newest recording without
  replaying the start. Session IDs are transport-owned and absent from model tool arguments.
- `mcu_rust_recording_stop {recording_id}` requests stop and waits up to 12 seconds. A repeat
  returns terminal status. `recording_stop_pending` means stop was already requested: inspect
  status before deciding what happened. Start is never automatically replayed.

Responses contain a recording ID, exact app/window, configured limits, state, start time,
frame/redaction counts, pixel dimensions, stop reason/error code, bytes and encoded duration.
`path` stays null until successful finalization; completed responses also include a `video/mp4`
resource link. States are `starting`, `recording`, `finishing`, `completed`, `cancelled`, `failed`.
At most one recording per MCP session and four per engine are active; the engine retains at most
32 recent statuses (terminal statuses are pruned together at capacity). Completed files are
retained for the user and are not deleted by disconnect or recovery.

## Failure and privacy contract

1. The common target/operator, permission, protected-app, never-capture and first-confirmation
   gates run at start and on every sampled frame. Each frame gets the still path's exact
   AX/Quartz/SCK window binding, bounded before/after secure-field scans and geometry checks.
   Unreadable or changed secure geometry refuses rather than encoding a partially masked frame.
   The encoder receives only the resulting filled PNG; decoded transparent pixels are composited
   against opaque black. No raw unredacted frame is retained by the recording engine.
2. Any later privacy/identity/geometry/encoder failure discards the accumulated partial recording,
   reports its stable code in terminal status and publishes no path. A final passive authority
   check runs after asynchronous writer finalization and before output publication, synchronizing
   never-capture preferences and rechecking target, permissions, operator and confirmation gates.
   It does not acquire another image. Custom-drawn secret fields absent from Accessibility cannot
   be detected, as with the still capture contract.
3. Audio true refuses with `recording_audio_unsupported`; no audio or microphone API is opened.
   Alternate engines, including `recording_output` and `auto`, refuse with
   `recording_engine_unsupported`. Unknown tool fields refuse at the schema. Display recording
   and arbitrary caller-selected file names are unsupported.
4. Encoder readiness has a 500 ms bound. Each native capture observes the shared recording
   cancellation and duration deadline. On explicit stop, a pending capture is cancelled and its
   late frame discarded; previously validated frames may still be finalized. Finalization has an
   eight-second bound. A stop request deadline/cancellation does not undo an already requested
   stop; observe status. Start cancellation cancels its pending writer and never publishes media.
5. Recordings use constant frame timestamps `frameIndex/fps`. If capture or privacy scans cannot
   sustain the requested rate, encoded duration is shorter than wall time: no stale/unvalidated
   frame is repeated to fill missing slots. This is sampled video, not a real-time timing claim.
   Byte limits are strict on publication. An encoder may transiently write a partial file larger
   than the requested cap; a finalized file over the cap is discarded with `recording_byte_limit`.
6. Clean MCP disconnect cancels that session's capture and drains thread cleanup for up to 12
   seconds before embedded stdio exit, removing its partial file. The app-owned
   engine separately monitors the transport process instance using public kqueue `NOTE_EXIT`, so
   abrupt MCP death also cancels and discards output. Native capture may take its bounded wait
   before observing owner loss. Process-exit monitoring does not guess liveness from reusable PIDs.
7. Engine death closes capture/writer resources at process exit. It can leave private partial
   media on disk. The next engine startup uses nonblocking `flock` to remove abandoned generated
   partials and skips live writers. It never promotes a partial after a crash and preserves all
   completed videos. Storage is capped at 512 generated recording directories, reserved under
   a root lock across processes; capacity refuses instead of deleting user media. This bounds
   recovery to those entries plus the root lock. Move retained artifacts to make room; automatic
   deletion of completed videos is outside this slice.

Output defaults to `~/Library/Application Support/macos-computer-use/recordings-rust/<uuid>/`;
`MACOS_COMPUTER_USE_RECORDING_DIRECTORY` selects an isolated private root for VM evidence.
The root and each generated directory must be user-owned mode 0700, with no final-component
symlink. Files become mode 0600 before status reports recording; a 0700 directory protects the
writer's initial creation. Only `recording.partial.mp4` is written, then fsynced and published
without replacement as `recording.mp4` using a same-directory hard link. No caller supplies a
file name and no existing artifact is overwritten. Recovery never follows partial-file symlinks.

## Central VM evidence required

Run from the integrated candidate, through the existing shared VM lock:

```sh
"$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" bun scripts/vm-e2e.ts run mcu-macos-27 rust-recording rust-capture rust-observe rust-protected-target rust-blocklist lease-video capture-privacy
```

`rust-recording` verifies the hypervisor before compiling or launching any fixture. It records
the included AppKit privacy fixture, decodes every H.264 frame with AVFoundation, probes the
secure rectangle and real green fixture pixels, verifies no audio track, and saves first/last
decoded PNGs, frame timestamps, private MP4s and `result.json` under
`artifacts/rust-recording-<stamp>/`. Expected secure-control bounds come from the fixture's
AppKit view/window conversion to global Quartz points, independently of product mask metadata.
The probe includes the entire required two-point padding with outward pixel rounding; no
codec-edge pixels are omitted. Every decoded frame must stay within RGB 108–132 around the
120 gray fill. The independent native window/control geometry must remain stable across the
recording. The still metadata must cover the independently required mask after its window-relative
AX coordinates are rebased to the native window origin; expected video pixel queries always use
the independent native geometry, including where a headless guest's AX/Quartz origins differ.
`native-privacy-oracle.json`, private `mask.json` and `video.json` retain the expected geometry
and actual per-frame measurements before pixel assertions, including failures.
It also covers automatic duration stop, explicit and
idempotent stop, unsupported modes/bounds, foreign-session refusal, clean disconnect, abrupt
embedded-engine crash and abandoned partial cleanup, cancellation during a real native AX read,
and a live never-capture change.
The app-owned engine case kills only the connected MCP server, proves the surviving engine
observes `NOTE_EXIT`, and reads its cancelled status through the same logical session without
publishing a video. It separately verifies foreign-session refusal in that shared engine and
clean connected-session disconnect. `private/owner-evidence.json` and its traces retain proof.

Focused static checks are not native evidence. No build, VM suite, capture, recording, UI or
fixture was run in the implementation lane. Central integration must establish native writer
ABI/runtime behavior, sample timing, pixel privacy and all lifecycle claims before accepting
this slice. Continuous/high-fps stream capture, audio, first-confirmation UI proof, physical
multi-display recording, session activity integration and performance parity remain open.

Public API reference: Apple's
[pixel-buffer adaptor append contract](https://developer.apple.com/documentation/avfoundation/avassetwriterinputpixelbufferadaptor/append(_:withpresentationtime:))
defines frame timestamps relative to `startSession(atSourceTime:)`. This compatibility API is
deprecated in the macOS 27 SDK in favor of pixel-buffer receivers; it remains the public API
used for compatibility with the existing supported macOS deployment range.
