# Event-driven waits: Failure modes (written before implementation)

Part of [Event-driven waits](waits.md).

Each item names the required behavior. "Explicit" means a documented error code,
never a silent success.

### Inputs

1. Missing/empty/oversized condition list, unknown `kind`/`state`/`event`, a
   condition that needs a target app without one, or a match with no fields:
   refuse with `invalid_condition` before installing anything.
2. Timeout outside 0–120000 ms, recheck outside 250–5000 ms, quiet/stable/threshold
   outside their ranges: `invalid_condition`. Default timeout is 10 s.
3. A relative, NUL-containing or over-long file path: `invalid_condition`. The
   file is only `stat`ed and watched with `O_EVTONLY`; its contents are never read.
4. `valueChanged` with no matching element at start and no `fromValue`, or
   `window closed` with no matching window at start: `invalid_condition`
   (there is nothing to compare against), not a wait that can never end.
5. The target app is not running (or ambiguous): `app_not_running`/`ambiguous_app`
   from the same resolver as every other tool; never a similarly named app.

### Permissions and operator state

6. Accessibility missing for AX/window/focus/not-responding conditions:
   `accessibility_permission_required`.
7. Screen Recording missing or the ScreenCaptureKit consent prompt pending for
   `visualSettle`: `screen_recording_permission_required` /
   `screen_recording_consent_required`; never report a settle without frames.
8. Operator Pause or Stop all, before or during a wait: `operator_paused`.
   Per-app Stop of the wait's target: `app_stopped_by_user`. Both stop the wait
   immediately (Feedback stop handlers), plus a recheck-interval safety net.

### Event delivery and correctness

9. Apps differ in which AX notifications they post (AppKit posts no
   enabled-changed notification at all). Every wait re-evaluates at a bounded
   low frequency (`recheckMs`, default 1000 ms) in addition to notifications, and
   reports which trigger matched (`initial`, `ax:<notification>`, `workspace`,
   `frame`, `file`, `recheck`, `probe`).
10. A traversal truncated by the node/time budget must not count as
    `disappears`; truncation makes an absence inconclusive and the wait continues.
11. A notification burst must not cause busy evaluation: wakeups coalesce into a
    dirty flag per source group; frames never wake the waiter except on stream
    state changes (the settle deadline is computed, not polled).
12. AX reads during a wait run off the worker's main thread, with a per-element
    1 s messaging timeout, so a hung target cannot stall other clients.
13. A change that is reverted between two evaluations can be missed by level
    conditions; edge conditions (`valueChanged`, `focusChanged`, `created`,
    `closed`, `launched`, `notResponding`) latch once observed.
14. Secure text fields: values are never read; they read as `[REDACTED]` and
    cannot satisfy a value match or `valueChanged`.
15. The macOS screen-sharing indicator window that a capture attaches to an app
    is not app content and must not satisfy `window created`.
15a. (Follow-up) `window created` right after `macos_start_app` must count the windows the
   launch opened, even when they opened before the wait began: OSWorld fbb548ca started GIMP,
   waited for a window, and waited out 60 s because GIMP's two windows were already open at the
   wait's start. The first window-created wait of that app after its start, with no action in
   between and within 2 minutes, compares with the app's windows at the start (none after a
   fresh launch) and says `detail.since: "start_app"`; later waits compare with their own start.
16. Windows on another Space are omitted by `kAXWindows`; main/focused windows
    are still included. A window moved to another Space can look closed
    (documented limit, not hidden).
17. `visualSettle` requires at least one rendered frame. A minimized/hidden window
    whose stream reports only blank/suspended frames never settles (timeout with
    that detail) and a stream that delivers nothing within 3 s fails
    `visual_settle_unavailable`. While another app's window overlaps the
    target, the window server composites only what is visible, and the stream
    can repeat the window's last pixels until something visible on screen
    changes (macOS 27: a background window under the user's browser settled
    2 s into a 2 s animation on an otherwise still screen). Then an on-demand
    capture every 100 ms renders the window itself and its pixels are compared
    too (`overlapped`, `captures`, `captureChanges` in the detail); a fully
    visible window takes no captures.
18. `notResponding` is a single AX request exceeding `thresholdMs` while the
    process is alive. A terminated process is `terminated`, not unresponsive.
    No final observation is taken of an unresponsive app.
19. `file stable` requires the file to exist and its size and modification
    time to be unchanged for `stableMs`; deletion or replacement (atomic rename)
    re-arms the watcher on the new inode.
20. `app launched` counts only processes whose PID was not running at the start,
    and only after `isFinishedLaunching`.

### Cancellation and cleanup

21. Client disconnect mid-wait (socket EOF), `js` cell timeout or reset (they
    close the native connection), MCP request cancellation and `turn_ended`
    (server sends `wait_cancel` for its in-flight wait IDs on a side connection)
    must end the wait promptly. A disconnected wait has no reply to send.
22. Every exit path (match, timeout, error, cancel, disconnect, Stop) removes
    AX observers, workspace observers, ScreenCaptureKit streams, file and socket
    dispatch sources. `macos_feedback` reports live counts under `waits`;
    E2E asserts they return to zero.
23. AX observer and workspace observer removal happens on the main run loop, so
    no callback can run concurrently with teardown.
24. Two sessions waiting at the same time must not block each other or other
    clients: waits never spin a nested main run loop.

### Results and fresh state

25. A match returns which conditions held, elapsed time and the trigger. With a
    target app and `observe` (default true), it returns a fresh observation
    produced by the same native observe as `macos_observe`, valid for one
    action under the normal 60 s rule.
26. If external input interrupted the target during the wait, the result waits
    (within the deadline) for the 750 ms quiet period before reading, so the
    returned observation can acknowledge the interruption. If the deadline does
    not allow it, the observation reports `requiresRequery` and actions stay
    refused, exactly like `macos_observe`.
27. If the condition matched but the observation fails, the wait still reports
    the match with `observation: null` and `observationError`; the caller must
    observe before acting. A terminated or unresponsive target is not observed.
28. No condition held by the deadline: `wait_timeout`, with each condition's
    last status in the message. Waits never mutate the app and never replay input.

29. (Found by E2E) ScreenCaptureKit on macOS 27 marked every frame of a static
    background window `complete` with dirty rects. Settle therefore compares an
    in-memory hash of each quarter-resolution frame (never stored or returned);
    dirty rects decide only when a frame carries no image. A caret blinking in a
    key window is a real change, so such a window does not settle.

### Requests from the same client during a wait (written before implementation)

Measured before (`docs/features/evaluation.md`): a `macos_click` the same MCP client sent
200 ms into a pending `macos_wait` was answered only after the wait ended (3.43 s for a 3 s
timeout), because the wait held the session's one native connection on both sides: the
server queued every request behind it and the worker read the next line only after it.

30. A request from the same session while its wait is pending is dispatched and answered
    without waiting for the wait, and the wait can match the effect of that request. The wait
    stays on the session's own connection (a second connection would be another worker
    session, with its own observations, consent and intervention owner, so its returned
    observation could not authorize the session's next action).
31. Only `wait` runs concurrently. Every other request keeps today's order: one at a time per
    connection, queued in the client and handled in order by the worker. Two actions of one
    session never run at once, and an action of another client while one is running is still
    refused with `action_busy` (waits never take the action lock).
32. Replies can arrive out of order on one connection. The client matches each reply by its
    `id`; an unknown id is a protocol error that ends the connection, never delivered to
    another request.
33. Replies are written whole: one write lock per connection, so a wait's reply never
    interleaves with the bytes of another reply.
34. Disconnect is detected by the connection's reader alone. With requests still being read,
    a peek on the socket can see the next request's bytes or nothing (`EAGAIN`), neither of
    which is end of file; the wait's own socket watcher must not run on such a connection.
    On EOF the reader cancels the connection's waits (no reply), waits for their threads to
    finish, and only then closes the socket and disposes the session, so no wait thread can
    use a descriptor that has been closed or reused by another client.
35. A timeout, cancellation or close that ends the connection rejects every request in flight
    on it, the wait included, with an explicit error (the one that caused it keeps its own
    code; a wait ended this way reports `worker_disconnected` or `wait_cancelled`, never a
    match). Requests of an older connection generation never resolve with a newer
    connection's replies, and a connection is not closed gracefully while a wait is pending.
36. Two first requests at once (a wait and a click) share one worker startup and one
    connection.
37. The returned observation is the session's. Like any `macos_observe`, it replaces the
    session's earlier observation of that app (a session holds one per app), so an action that
    had not yet started with the older one is refused (`stale_observation`). An action that ran
    during the wait and finished after the wait's final read invalidates the returned one like
    any other observation of the app; the caller observes again.
38. MCP cancellation and `turn_ended` (`wait_cancel` on a side connection), Stop, Pause,
    per-app Stop, gateway deadlines and `shutdown_if_idle` refusing during a wait keep working
    unchanged. The development stdio transport gets the same concurrency (waits on their own
    thread, whole-line writes to stdout); end of stdin cancels the session's waits.
39. Concurrent waits stay bounded by the worker-wide limit of 64; one thread per wait.

