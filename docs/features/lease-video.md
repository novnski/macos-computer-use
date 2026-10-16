# Foreground lease, session video and universal build

## Failure modes, written before implementation

### Foreground lease

- Leasing without being asked. The lease runs only when the caller passes
  `foreground: "lease"`. Any other value is refused as `invalid_input`; without the option
  nothing changes (background routes and `*_requires_foreground` errors stay as before).
- The user is working. Wait until every HID input type has been quiet for the idle
  threshold (default 2 s). If that does not happen within the bounded timeout, fail
  `user_not_idle` without activating anything. A Stop, pause, disconnect or expired
  observation during the wait ends it without activating anything.
- Our own synthetic input looks like the user. Events posted through the session tap
  (the foreground `⌘V` and shortcuts) reset the HID idle counters; per-process events
  (`postToPid`) do not (measured on 27.0.1). So pointer, button and scroll idle times
  are checked for the whole lease, and keyboard idle times only until the operation
  starts. During the operation, keys reach the leased target, whose intervention monitor
  (native/Intervention.swift) already catches hardware and external-process input.
- User input during the lease. Pointer/scroll input anywhere, or any input routed to the
  target, aborts the operation at its next checkpoint. The operation's own cleanup
  releases held keys and buttons; the lease then restores the foreground and fails with
  `user_input_during_lease` or the monitor's `user_interaction_active`. Never replayed.
- The user changes the foreground during the lease (clicks another app). Do not fight
  them: skip reactivating the previous app and report `app: "skipped_foreground_changed"`.
- Activation is refused or slow (cooperative activation on macOS 14+). Wait a bounded time
  for the target to be frontmost; otherwise restore and fail `lease_activation_failed`.
  Nothing was sent.
- Restoration incomplete. Report each item separately: previous app frontmost, its
  focused window, its focused element, pointer, Space. Re-focus the window (AXRaise +
  AXMain) and element (AXFocused) only when reactivation did not already restore them.
  A missing item is reported as such, never as restored.
- Pointer. Warp it back only if it moved during the lease and the user did not move it
  (user movement aborts the lease and wins). Never warp when unchanged.
- Space. Read the active Space through a private, read-only SkyLight call resolved with
  `dlsym`; when unavailable, report `space: "unavailable"` instead of guessing.
- Concurrency. Hold the cross-process action lock from snapshot to restore, so no other
  client acts while the target is in front. The idle wait itself does not hold the lock.
- Target already frontmost or no previous app. Run the operation without a lease and say
  so (`activated: false`).
- Errors inside the operation still restore the foreground and keep the original error
  code; the message gains a restoration summary.
- Secrets. Report roles and identity of focused elements, never their values.
- Cross-app drag and drop: the existing drag primitive stays inside one app's observed
  windows; the lease only supplies the foreground precondition.

### Foreground policy (native/ForegroundPolicy.swift)

- An agent takes the user's focus. Every path that activates an app or acts in the user's
  foreground (`desktop_activate_app`/`app.activate()`, formatted paste and session-level
  shortcuts to the app in front, foreground leases) asks the policy first and otherwise
  fails `foreground_blocked_by_policy` before anything is activated, pasted or sent.
- Policy values: `never` (default, also for a missing or unknown stored value),
  `when_idle` (only after 30 s without input, configurable 5–3600 s via
  `ForegroundPolicyIdleSeconds`; the foreground is restored afterwards: a lease at once,
  `desktop_activate_app` at turn end if the activated app is still in front and nobody
  is typing), `always`.
- An agent raises the policy. No native method writes it; MCP callers only read it in
  `desktop_permissions.foregroundPolicy`. The value is read from the worker's persistent
  defaults domain only, so `-ForegroundPolicy` launch arguments (NSArgumentDomain) are
  ignored. The user changes it from the menu-bar item ("Apps in front"). A process running
  as the user can still run `defaults write`; that is outside an MCP caller's reach but not
  a security boundary.
- Idle measurement errs toward refusing: the smaller of IOHIDSystem's `HIDIdleTime` and the
  HID event-state counters, so other processes' synthetic session input counts as activity.
- The user switches to `never` during a lease: the next lease checkpoint ends it and the
  foreground is restored.
- Not covered: the user's own onboarding window (`PermissionSetup.show`, opened when the
  user launches the app or picks "Permissions and setup…") still comes to the front, and
  `desktop_start_app` launches without requesting activation but cannot stop an app that
  activates itself.

### Session video

- Missing Screen Recording grant: `screen_recording_permission_required`. The periodic
  macOS confirmation: `screen_recording_consent_required` (shared with Capture.swift).
  Never write an empty file and call it a recording.
- Wrong window: record only one window that belongs to the requested app; ambiguous apps
  with several windows need an explicit `windowId`.
- Unbounded output: duration (default 5 min, cap 30 min) and size (default 512 MiB, cap
  4 GiB) are checked every 250 ms; the recording stops with `max_duration`/`max_bytes`.
  Size may exceed the limit by at most one check interval of data.
- Truncated files mistaken for results: frames are written to `.<name>.partial.mp4` and
  renamed to `<name>.mp4` only after the writer finished. A failed finish keeps the
  partial name and reports `failed`.
- Lifecycle: stop and finalize on `desktop_record stop`, `turn_ended`, client disconnect,
  operator Stop/Pause, per-app Stop of the recorded app, the stream ending (window closed,
  app quit, user stopped sharing), application termination, and SIGTERM. A SIGKILL or
  crash cannot finalize; the partial file stays and is never renamed.
- Engines: `SCRecordingOutput` exists only on macOS 15+; `AVAssetWriter` on stream sample
  buffers is the 14.x fallback. `engine: "asset_writer"` forces the fallback on newer
  systems so it is exercised; `engine: "recording_output"` on 14.x fails
  `recording_engine_unavailable`.
- Idle frames: ScreenCaptureKit sends no image when the window does not change. The
  writer extends the last frame to the stop time instead of producing a short file.
- Output location: an absolute directory chosen by the caller (default
  `artifacts/recordings/` under the MCP server's working directory). Existing files are
  never overwritten; file names are generated.
- Limits: at most 2 active recordings per session and 4 per worker
  (`recording_limit_reached`). Stopping an unknown or finished id is
  `recording_not_found`/reports the finished state.

### Universal build

- Default build unchanged (native arch only). `DESKTOP_USE_UNIVERSAL=1` compiles worker
  and clipboard bridge for `arm64` and `x86_64` against `macos14.2` and `lipo`s them
  before signing; a missing slice fails the build.
- The x86_64 slice can only run under Rosetta here; when Rosetta is not installed the
  smoke run is reported as blocked, not passed. Intel hardware E2E is not available.
