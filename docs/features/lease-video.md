# Foreground lease, session video and universal build

## Failure modes, written before implementation

### Foreground lease

- Leasing without being asked. The lease runs only when the caller passes
  `foreground: "lease"`. Any other value is refused as `invalid_input`; without the option
  nothing changes (background routes and `*_requires_foreground` errors stay as before).
- The user is working. Wait until every HID input type has been quiet for the idle
  threshold (default 2 s). If that does not happen within the bounded timeout, fail
  `user_interaction_active` without activating anything (the Rust worker's single code for
  a busy user; the legacy `user_not_idle` is retired). A Stop, pause, disconnect or expired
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
  Nothing was sent. Frontmost means NSWorkspace and the system-wide focused application
  agree: `activate` could move NSWorkspace while the keys still went to the user's app
  (smoke-1 on 6f91869; tool-loop.md, section 12c). The lease tries `activate`, `AXFrontmost`,
  the window server and LaunchServices' open in that order within 2.5 s
  (`lease.activationMethods`), and gives the user's app back the same way.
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
  foreground (`macos_activate_app`/`app.activate()`, formatted paste and session-level
  shortcuts to the app in front, foreground leases) asks the policy first and otherwise
  fails `foreground_blocked_by_policy` before anything is activated, pasted or sent.
- Covered paths: `macos_activate_app`, foreground leases, session-level keys (formatted
  paste and shortcuts to the app in front) and opening status-item menus.
- Policy values: `never` (default, also for a missing or unknown stored value),
  `when_idle` (only after 30 s without input, configurable 5–3600 s via
  `ForegroundPolicyIdleSeconds`; the foreground is restored afterwards: a lease at once,
  `macos_activate_app` at turn end if the activated app is still in front and nobody
  is typing), `always`.
- An agent raises the policy. No native method writes it; MCP callers only read it in
  `macos_permissions.foregroundPolicy`. The value is read from the worker's persistent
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
  `macos_start_app` launches without requesting activation but cannot stop an app that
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
- Lifecycle: stop and finalize on `macos_record stop`, `turn_ended`, client disconnect,
  operator Stop/Pause, per-app Stop of the recorded app, the stream ending (window closed,
  app quit, user stopped sharing), application termination, and SIGTERM. A SIGKILL or
  crash cannot finalize; the partial file stays and is never renamed.
- Engines: `SCRecordingOutput` exists only on macOS 15+; `AVAssetWriter` on stream sample
  buffers is the 14.x fallback. `engine: "asset_writer"` forces the fallback on newer
  systems so it is exercised; `engine: "recording_output"` on 14.x fails
  `recording_engine_unavailable`.
- Idle frames: ScreenCaptureKit sends no image when the window does not change. The
  writer extends the last frame to the stop time instead of producing a short file.
- Constant frame rate (asset writer): frames are copied and stamped on a 1/fps grid, and a
  skipped slot repeats the previous frame (`frames.repeated`). ScreenCaptureKit's irregular
  frame times made the software H.264 encoder of macOS 14 and 15 VMs fail whole recordings
  (AVFoundation -11800 / -16341) about half the time, also with gaps on the grid; with every
  slot filled it never failed in 16 standalone runs.
- One stream per recorded window: while a window is recorded, window captures (screenshots,
  paired observations, OCR) use the recording's next frame, or its latest once an idle frame
  shows the window unchanged, and no separate indicator stream is started for it.
- Output location: an absolute directory chosen by the caller (default
  `artifacts/recordings/` under the MCP server's working directory). Existing files are
  never overwritten; file names are generated.
- Limits: at most 2 active recordings per session and 4 per worker
  (`recording_limit_reached`). Stopping an unknown or finished id is
  `recording_not_found`/reports the finished state.

### Universal build

- Default build unchanged (native arch only). `MACOS_COMPUTER_USE_UNIVERSAL=1` compiles worker
  and clipboard bridge for `arm64` and `x86_64` against `macos14.2` and `lipo`s them
  before signing; a missing slice fails the build.
- The x86_64 slice can only run under Rosetta here; when Rosetta is not installed the
  smoke run is reported as blocked, not passed. Intel hardware E2E is not available.

## Interfaces

- Lease: `foreground: "lease"` (+ optional `leaseIdleMs` 250–60000, default 2000, and
  `leaseTimeoutMs` 0–30000, default 15000) on `macos_click`, `macos_type_text`,
  `macos_press_key`, `macos_scroll`, `macos_drag`, and in `cua` on `click`, `drag`,
  `scroll`, `typeText`, `pressKey` and `paste` options. The action result gains `lease`:
  `activated`, `previous` (pid, bundle ID, window/element role and identifier only),
  `restored` (`app`, `window`, `element`, `pointer`, `space`), pointer and Space before and
  after, and `timings` (`idleWaitMs`, `activationMs`, `operationMs`, `restoreMs`,
  `foregroundMs` = activation to restore, `totalMs`). `await app.getLastLease()` returns the
  latest report (in the js tool an app is a service handle, so a property set later is not
  readable there).
  Errors keep their code and append the restoration summary. Suites assert on codes, never on
  message wording. In the Rust worker, `restored.window` is `same`, `refocused`, `unconfirmed`,
  `missing` or `skipped_foreground_changed`. `restored.element` is `same`, `refocused`,
  `unconfirmed` or `missing`. `restored.pointer` is `unchanged`, `restored`, `user_moved`,
  `unconfirmed` or `unavailable`. After input reaches the target and aborts the operation,
  the user's app is still given back; only a user who put another app in front keeps it.
  `delivery: "foreground"` on an app in the background runs the same lease when the policy
  allows it (result `deliveryUpgrade: "foreground_lease"`) and is refused under `never`
  ([tool loop](tool-loop.md), section 6).
- Policy: `macos_permissions.foregroundPolicy` = `{mode, idleSeconds, inputIdleSeconds,
  hidIdleTimeAvailable, changeableBy}`; menu-bar "Apps in front" submenu.
- Video: `macos_record {action: start|stop|status, app, windowId?, recordingId?,
  directory?, maxDurationMs?, maxBytes?, fps?, engine?: auto|recording_output|asset_writer}`
  and `app.record(action, options)`. Status lists this session's recordings (state,
  path, bytes, frames, stopReason) and `capabilities` (engines available on this Mac).
- Universal: `MACOS_COMPUTER_USE_UNIVERSAL=1 bun run build`; `macos-computer-use-worker --version` prints
  build ID, architecture and whether it runs translated.

## Verification (macOS 27.0.1, Apple M3 Max, two displays)

- `bun e2e/lease-video.ts` under the suite lock, background only (no
  `MACOS_COMPUTER_USE_E2E_FOREGROUND`): 30 passed, 0 failed, 3 skipped
  (`artifacts/lease-video-2026-10-16T13-13-38-905Z/result.json`). Covers the policy refusals
  (direct lease, `macos_activate_app`, cua lease and `app.activate()`; nothing activated,
  user's frontmost app unchanged), both recording engines (5.0 s, 75 decoded frames, 60+
  changed frames), `maxDurationMs`, `turn_ended` with the default directory, SIGTERM of the
  isolated daemon finalizing the file, and a fresh daemon. Skipped: lease steps A–F and the
  menu-bar per-app/operator Stop of a recording (they take focus or open the menu bar).
- Lease steps ran earlier in foreground mode, before the policy and two fixes existed
  (`artifacts/lease-video-2026-10-16T12-45-58-636Z`, `…T12-54-09-830Z`): restore of app,
  window, focused field and selection; ⌘K without a menu item delivered and a fixture
  pointer warp restored; external-process input abort (`user_interaction_active`) and HID
  pointer abort (`user_input_during_lease`) with held Shift released; `user_not_idle`;
  per-app and operator Stop finalizing recordings. Formatted paste was not confirmed (the
  fixture lacked an Edit menu, since added) and the final code was not re-run in front.
- `bun e2e/universal.ts` under the lock: 16 passed, 1 blocked
  (`artifacts/universal-2026-10-16T13-10-55-159Z/result.json`): both slices in worker and
  clipboard bridge, `minos 14.2`, same signing identity on every slice, signed staged test
  worker, native `--version`, default build stays arm64-only with the same designated
  requirement. Blocked: Rosetta is not installed, so the x86_64 slice was not executed.
- Fixed finding: the second 280×168 untitled window was not caused by recording. macOS
  27.0.1 adds an untitled `AXDialog` hosting a "Siri Waveform Orb" button (identifier
  `siri`) to AppKit apps some time after launch (probe: it existed before, during and
  after a recording). `Worker.isSharingIndicator` now skips it like the sharing indicator,
  so single-window apps resolve without `windowId`, observations no longer list it, and
  blockers do not report another app's orb dialog as a modal. The E2E checks one window
  after each recording and starts later recordings without `windowId`.

## Interplay with merged features

- FocusGuard: a lease allows its target (10 s) and the app it gives the foreground back
  to, and `when_idle` turn-end restoration allows the previous app, so the guard does not
  revert activations the policy permitted. `recording` is a read operation for the guard:
  switching to a recorded app is never treated as agent-caused.
- Blockers: a lease runs `enforceBlockers` before activating (protected or modal-blocked
  targets are refused with nothing brought to the front); the wrapped act checks again.
- OCR text targets resolve to coordinates before the lease starts.
- Status-item menus: `macos_menu_extras` open/select through the default `open_menu`
  route start menu tracking, which takes the user's input, so they require the foreground
  policy; the `attached_menu` route does not.
