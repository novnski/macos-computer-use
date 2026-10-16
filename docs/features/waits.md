# Event-driven waits (`desktop_wait`, `app.waitFor`, `cua.waitFor`)

## Failure modes (written before implementation)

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
16. Windows on another Space are omitted by `kAXWindows`; main/focused windows
    are still included. A window moved to another Space can look closed
    (documented limit, not hidden).
17. `visualSettle` requires at least one rendered frame. A minimized/hidden window
    whose stream reports only blank/suspended frames never settles (timeout with
    that detail) and a stream that delivers nothing within 3 s fails
    `visual_settle_unavailable`.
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
    dispatch sources. `desktop_feedback` reports live counts under `waits`;
    E2E asserts they return to zero.
23. AX observer and workspace observer removal happens on the main run loop, so
    no callback can run concurrently with teardown.
24. Two sessions waiting at the same time must not block each other or other
    clients: waits never spin a nested main run loop.

### Results and fresh state

25. A match returns which conditions held, elapsed time and the trigger. With a
    target app and `observe` (default true), it returns a fresh observation
    produced by the same native observe as `desktop_observe`, valid for one
    action under the normal 60 s rule.
26. If external input interrupted the target during the wait, the result waits
    (within the deadline) for the 750 ms quiet period before reading, so the
    returned observation can acknowledge the interruption. If the deadline does
    not allow it, the observation reports `requiresRequery` and actions stay
    refused, exactly like `desktop_observe`.
27. If the condition matched but the observation fails, the wait still reports
    the match with `observation: null` and `observationError`; the caller must
    observe before acting. A terminated or unresponsive target is not observed.
28. No condition held by the deadline: `wait_timeout`, with each condition's
    last status in the message. Waits never mutate the app and never replay input.

## Design

- Native: `native/Waits.swift`. The daemon hands `wait`/`wait_cancel` lines to
  `Waits.response` on the client's own serve thread instead of the main run loop.
  Setup and teardown hop to the main run loop; evaluation and blocking happen on
  the serve thread with an `NSCondition`.
- Event sources: one `AXObserver` per wait on the app element (focus, window,
  sheet, created/destroyed, value, title, layout, row count, selected children)
  delivered on the main run loop in common modes; `NSWorkspace` launch/terminate
  notifications; an `SCStream` for `visualSettle` (frame status `.idle` versus
  `.complete` with non-empty dirty rects); `DispatchSource` vnode watchers on the
  file and its parent directory; a read source on the client socket for EOF.
- Safety net: re-evaluation every `recheckMs`; the unresponsive probe runs every
  500 ms (or `recheckMs` if lower) on the wait thread.
- TypeScript: `src/waits.ts` registers `desktop_wait`, adds `waitFor` to the
  `cua` API, tracks in-flight wait IDs and cancels them on MCP request
  cancellation and `turn_ended`.
