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
Known same-session and engine-capacity conflicts are refused before the initial ScreenCaptureKit
call, then checked again while inserting the new entry so a racing start cannot bypass them.

## Failure and privacy contract

Review regression inventory (written before the fix):

- A start can be cancelled after its registry entry/thread exists, including after the first
  frame or completed output becomes observable. Its reply must identify an admitted start and
  require status inspection; it must never claim before-dispatch or nothing-sent semantics.
- A stop can be admitted and then lose its caller deadline/cancellation while finalization is
  pending. The stop remains requested; its response must say pending/no-replay, and a later
  status read must reveal the terminal outcome.
- A real window/privacy read or encoder error can race an explicit stop or the recording
  duration deadline. Only cancellation/deadline errors caused by that stop/deadline may finish
  normally; independent privacy/window/encoder failures must retain their stable failure code.
- Owner loss, session disconnect or a never-capture change can occur while finalized bytes
  are being flushed. Flush must precede the final authority checks. A session cancellation
  accepted before the publication commit must prevent the final link; a committed artifact
  remains completed and is never reclassified as an unstarted/cancelled operation.
- Pause/Stop All/Target can arrive while native publication validation is reading authority.
  Operator authority must be checked again after native validation immediately before commit.
- VM E2E may synchronize only through shipped status, filesystem results, native-fixture receipts
  and process lifetime. No recording product checkpoints, frame mutation or alternate test build
  may manufacture an internal race. If those observations cannot identify the phase reliably,
  record the race as unproven. Retain independent final-file stat/decode/partial-absence evidence
  for every successful stop attempt, including a cancellation/deadline attempt.
- In particular, admitted-stop cancellation/deadline after publication has committed must preserve
  the known terminal result. A normal repeated stop after completion does not prove that race.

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
   stop; observe status. After a start/stop is admitted, caller cancellation/deadline reports
   `recording_start_pending`/`recording_stop_pending` with an unknown outcome and explicit
   status/no-replay guidance. Start cancellation accepted before publication cancels its writer;
   a completed artifact committed first returns its known terminal status and is retained.
   Privacy, window-binding and encoder errors are never converted into normal stops merely
   because a stop or deadline arrived concurrently; only typed cancellation/deadline errors
   caused by that interruption can finalize earlier validated frames normally.
   BGRA buffers declare width, height, format and IOSurface compatibility to both CoreVideo and
   the asset-writer adaptor. Output is a normal non-fragmented MP4: partial media is private and
   never published, so fragment boundaries add failure modes without providing a recoverable
   artifact.
5. Recordings use constant frame timestamps `frameIndex/fps`. If capture or privacy scans cannot
   sustain the requested rate, encoded duration is shorter than wall time: no stale/unvalidated
   frame is repeated to fill missing slots. This is sampled video, not a real-time timing claim.
   Byte limits are strict on publication. An encoder may transiently write a partial file larger
   than the requested cap; a finalized file over the cap is discarded with `recording_byte_limit`.
6. Clean MCP disconnect cancels that session's capture and drains thread cleanup for up to 12
   seconds before embedded stdio exit, removing its partial file. (Restored 2026-11-08: the
   disconnect had become asynchronous, so the embedded engine exited before the recording thread
   discarded its partial; the server now waits through `EngineService::settle_session_cleanup`,
   a no-op for the app-owned engine. A timeout logs `session_cleanup_unsettled`.) The app-owned
   engine separately monitors the transport process instance using public kqueue `NOTE_EXIT`, so
   abrupt MCP death also cancels and discards output. Native capture may take its bounded wait
   before observing owner loss. Process-exit monitoring does not guess liveness from reusable PIDs.
7. **Graceful SIGTERM (2026-11-08 decision).** SIGTERM asks for an orderly shutdown (for example
   at logout), so the engine host saves requested recordings. Failure modes, written before the
   implementation: work inside a signal handler; a finalization that hangs and keeps the process
   alive; a file published without the normal authority, never-capture and operator checks; a
   second SIGTERM ignored; SIGKILL or a crash changing behaviour. The host ignores the default
   SIGTERM action only while a dispatch signal source is installed. Its handler runs on a normal
   queue, stops every active recording with `stopReason: "engine_shutdown"` through the ordinary
   stop path (same finalization and publication checks), waits at most 2 s, then quits through
   the host's normal shutdown. Anything not finished by then keeps the contract below: a private
   partial that the next launch removes. A second SIGTERM, or a quit that has not ended the
   process 5 s later, restores the default action and re-raises it. Statuses carry `finalPath`,
   the destination the file is linked to on success (`path` stays null until then).
8. Engine death closes capture/writer resources at process exit. It can leave private partial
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
File flushing and byte validation finish before the final owner/privacy/operator check. The
per-entry stop mutex fences that final check, no-replace link and completed status against
admitted session/start cancellation. Post-commit partial cleanup/directory syncing happens after
the fence is released; later disconnects retain a completed artifact.

## Central VM evidence required

Run from the integrated candidate, through the existing shared VM lock:

```sh
"$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" bun scripts/vm-e2e.ts run mcu-macos-27 rust-recording rust-capture rust-observe rust-protected-target rust-blocklist lease-video capture-privacy
```

Focused hook-free native evidence passes in 16 seconds at
`~/Library/Caches/mcu-vm/mcu-macos-27b/out/2026-10-21T11-41-33-458Z/summary.json`.
The integrated matrix at `12-08-03-854Z` also passes `rust-recording` in 15 seconds. Its only
capture-set failure is unchanged legacy `lease-video`; pushed baseline `232a91e` reproduces that
Swift timing failure at `12-19-11-413Z`.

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

`e2e/rust-recording-races.ts` runs the shipped app-owned engine through its local wire protocol
and the real native fixture/writer. It uses only public recording/operator status, process
lifetime, native-fixture compositor receipts and filesystem output. The recording implementation
has no synchronization hooks, frame corruption controls or alternate test build.

The externally driven cases verify ordinary native window-binding failure, an acknowledged
operator pause during active recording, and two explicit stop attempts with caller cancellation
or a deadline. Stop admission is observed through `stopReason: "requested"`; a pending reply
must carry unknown/pending/no-replay semantics. If completion wins, the known terminal status
must be returned. The artifact records whether a pending interruption was actually observed;
the test does not require or claim that timing can be forced. Every successful stop attempt
independently stats its MP4 and private directory, verifies partial absence, and decodes every
frame using the Swift AVFoundation probe, retaining pixel/privacy checks and first/last PNGs.
Replies, terminal states, resize receipts, complete file/decode evidence and explicit unproven
cases are retained in `private/recording-races/result.json`.

Exact admitted-start cancellation/deadline before its reply, start or admitted-stop cancellation
after publication but before its reply, independent privacy/window/encoder failure racing a stop
or deadline, owner/disconnect/privacy changes during the blocking flush, and an operator change
during native publication validation remain unproven by deterministic E2E. A repeated stop on an
already completed recording establishes idempotency only, not the post-publication cancellation
race. Ordinary owner-loss, disconnect and privacy-change coverage remains in the original suite.
The earlier fourteen-case claim depended on removed product hooks and is withdrawn.

Publication rechecks operator authority after native validation and immediately before the
no-replace commit, under the cancellation fence. Pause/Stop All/Target changes observed there
prevent publication; no earlier pre-validation operator check substitutes for this final read.

Review-fix static handover: focused `mcu-engine` Clippy with warnings denied, Rust formatting,
the recording E2E's TypeScript/import checks and changed-file Biome are the side-session checks.
Hook-removal follow-up logs: `/tmp/rm025b-recording-nohooks61-{clippy,fmt,tsc,biome}.log`.
The central owner must rebuild
the integrated candidate and run `rust-recording` in the test VM. No native writer, fixture,
VM or full build was run in this implementation lane; no runtime pass is claimed here.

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
