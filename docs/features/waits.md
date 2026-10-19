# Event-driven waits (`macos_wait`, `app.waitFor`, `cua.waitFor`)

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

## API

MCP tool `macos_wait` (read-only):

```json
{
  "app": "dev.example.App",
  "mode": "any",
  "timeoutMs": 10000,
  "recheckMs": 1000,
  "observe": true,
  "conditions": [
    { "kind": "element", "state": "appears", "match": { "role": "AXButton", "title": "Done" } },
    { "kind": "window", "event": "created", "type": "sheet" },
    { "kind": "file", "path": "/Users/me/Downloads/report.pdf", "state": "stable", "stableMs": 1000 }
  ]
}
```

| kind | fields | semantics |
| --- | --- | --- |
| `element` | `state`: `appears` `disappears` `enabled` `focused` `valueChanged`; `match` {`role`, `subrole`, `title`, `identifier`, `value`, `description`, `exact`}; `fromValue` | level states hold while true (also at the start); `valueChanged` latches when the first match differs from its starting value or `fromValue`. Role/subrole compare exactly, other fields by substring unless `exact`. |
| `window` | `event`: `created` `closed`; `type`: `any` `window` `sheet` `dialog`; `title`, `exact` | relative to the start (for the first `created` wait after `macos_start_app` of that app with no action between: relative to the app's start, failure mode 15a); latches. `dialog` = subrole `AXDialog`/`AXSystemDialog`, `sheet` = role `AXSheet`. |
| `focusChanged` | optional `match` | the app's focused element differs from the start (and matches); latches. |
| `app` | `event`: `launched` (needs `bundleId`), `terminated` (`bundleId` or the target), `notResponding` (target; `thresholdMs` 250–10000, default 2000) | `launched`/`notResponding` latch; `terminated` holds while no process remains. |
| `visualSettle` | `quietMs` 100–10000 (default 500), `windowId` | no changed frame for `quietMs`; needs Screen Recording. |
| `file` | `path` (absolute), `state`: `exists` `stable`, `stableMs` 100–60000 (default 1000) | `stable`: exists and size/mtime/inode unchanged for `stableMs`, observed by the wait. |

`mode: "all"` needs every condition at one evaluation; edge (latched) conditions
stay satisfied once seen. A match returns `matchedConditions`, `elapsedMs`,
`matchedAtEpochMs`, `trigger`, per-condition `detail`, event counters, the
resources it used, and (with `app` and `observe`) a fresh `observation`.
`macos_feedback` reports live counts under `waits` (`active`,
`axObservers`, `axRegistrations`, `workspaceObservers`, `screenStreams`,
`fileSources`) plus lifetime `totals`.

JavaScript: `await app.waitFor(conditionOrList, {mode, timeoutMs, recheckMs, observe,
emit})` adopts the returned observation for the next action;
`await cua.waitFor(conditions, {app?, ...})` covers app-less waits. A `js` cell
defaults to a 30 s timeout: pass a larger `timeout_ms` for long waits.

## Design

- Native: `native/Waits.swift`. The daemon (and the stdio development transport)
  runs each `wait` line on a thread of its own and keeps reading the connection,
  so the same client's other requests (handled in order, as before) and other
  clients are answered while it waits, and two waits never nest. Replies go out
  whole through the connection's `ReplyWriter` lock (native/Daemon.swift). The
  reader alone sees end of file: `Waits.endConnection` cancels the connection's
  waits and returns once their threads finished, then the socket closes.
  `wait_cancel` is answered inline. Setup and teardown hop to the main run loop;
  evaluation and blocking happen on the wait's thread with an `NSCondition`.
- Event sources: one `AXObserver` per wait on the app element (focus, window,
  sheet, created/destroyed, value, title, layout, row count, selected children)
  plus destruction notifications on windows a `closed` condition watches,
  delivered on the main run loop in common modes; `NSWorkspace` launch/terminate
  notifications; one `SCStream` for `visualSettle` (plus a quarter-resolution
  capture every 100 ms while another window overlaps the target); `DispatchSource` vnode
  watchers on the file and its parent directory. Frames wake the waiter only on start and rendering transitions:
  the settle deadline is computed.
- Safety net: re-evaluation every `recheckMs`; the unresponsive probe runs every
  500 ms (or `recheckMs` if lower) on the wait thread.
- Accessibility traversal on the wait thread is breadth-first (windows and sheets
  first), bounded to 4000 nodes, depth 40 and 1.5 s, one
  `AXUIElementCopyMultipleAttributeValues` call per element plus a value read
  only when a condition needs values and the field is not secure.
- Stop integration: the Worker's existing Feedback stop handlers call
  `Waits.cancel` (Pause/Stop all → `operator_paused`, per-app Stop →
  `app_stopped_by_user`). The wait calls `feedback.begin/finish` once at start
  so its target appears in the menu and stopped/paused targets are refused.
- TypeScript: `src/waits.ts` registers `macos_wait`, adds `waitFor` to the
  `cua` API, and `WaitAwareWorker` tracks in-flight wait IDs; MCP request
  cancellation and `turn_ended` send `wait_cancel` on a side connection (an ID
  that has not arrived yet is refused when it does). `NativeWorker`
  (src/native.ts) sends a `wait` without queueing it behind the session's other
  requests, matches replies by `id`, runs connection startups one at a time, and
  when one request's timeout or cancellation ends the connection rejects the
  others in flight with `worker_disconnected`. The development stdio transport
  still cancels by closing its connection. The native request timer includes
  `timeoutMs`.

## Verification

Repeat (under the shared suite lock): `bun run build && bun e2e/waits.ts`.
Flags: `--skip-visual`, `--only=<case text>`; `MACOS_COMPUTER_USE_E2E_FOREGROUND=1`
adds the companion-frontmost case and the status-menu Stop/Pause cases, which
otherwise are recorded as skipped. The suite stages the worker with
`stageTestWorker`, runs a private daemon on its own socket, never activates an
app by default, and fails if the frontmost app changed.

Passing run: `artifacts/waits-1792156344168/result.json`, repeated after merging main
(system UI, AX actions, OCR, blockers) in `artifacts/waits-1792156743737/result.json` with the same
counts; timeouts now also return structured `error.details` (signed build staged by
`stageTestWorker`, background-only, macOS 27.0.1, Apple M3 Max, two displays):
26 passed, 0 failed, 2 skipped (status-menu Stop/Pause, foreground-gated). The
user's frontmost app was unchanged and every case ended with zero live wait
resources. Latency from the fixture's change to the native match (the MCP
client sees about 70 ms more):

| condition | trigger | native ms |
| --- | --- | --- |
| element valueChanged / disappears | `AXValueChanged` / `AXUIElementDestroyed` | 7 / 8 |
| focusChanged / element focused | `AXFocusedUIElementChanged` | 25 / 22 |
| window created / closed | AX notifications | 30 / 21 |
| sheet created / closed | AX notifications | 20 / 23 |
| element appears / enabled | recheck (AppKit posts no notification) | 288 / 308 |
| app launched / terminated (from the fixture's request) | workspace | 157 / 126 |
| file exists / stable (after last write + stableMs) | vnode / timer | 0 / 4 |
| notResponding (threshold 800 ms) | probe | 1200 |
| visualSettle (after animation end + quietMs) | settle timer | 5 |
| background target valueChanged | `AXValueChanged` | 6 |

The run also covers invalid input refusals, an already-true condition, the
returned observation driving a click and then being consumed, `mode` all/any,
an explicit 800 ms timeout, settle refusing while animating, `app.waitFor` and
`cua.waitFor` through `js`, `turn_ended` cancelling a wait (reply 28 ms after the
call), MCP request cancellation, and client disconnect (resources released
within about 1 s, mostly MCP server shutdown). Visual settle saw 76 frames,
all `complete` with non-empty dirty rects, of which 59 changed pixels.

Earlier evidence: `artifacts/waits-1792154663544` (before the fixes) verified
per-app Stop through the real status menu ending a wait with
`app_stopped_by_user`; it is not rerun while the user is working. Pause via the
menu is unverified. That run and a diagnostic exposed three bugs, all fixed:
`turn_ended` waited for browser cleanup before cancelling; a cancel issued while
the wait was still queued behind worker startup was lost (now retried until the
worker answers, and a not-yet-arrived ID is refused on arrival); and visual settle
trusted dirty rects (item 29). The standard native suite passed alongside:
`artifacts/e2e-2026-10-16T13-14-04-190Z/result.json`.

### Same-client requests during a wait (2026-10-17, branch input-fixes)

`bun e2e/waits.ts` on the integration build plus these changes (macOS 27.0.1, Apple M3 Max,
background only): 28 passed, 0 failed, 2 skipped (status-menu Stop/Pause, foreground-gated),
`artifacts/waits-1792190950817/result.json`. A `macos_click` sent by the same client 200 ms into
a `valueChanged` wait (3 s timeout):

| | click reply after sending | wait | wait matched the click |
| --- | --- | --- | --- |
| before (`artifacts/waits-1792188063161`) | 3296–3329 ms | `wait_timeout` at ~3.5 s | no |
| after (`artifacts/waits-1792190950817`) | 474–486 ms | matched at 676–687 ms | yes, `ax:AXValueChanged` ~110 ms after the press |

The eval-bench probe agrees: click reply 3534–3535 ms from the wait's start and the wait missed it
before (`artifacts/bench-before-input-fixes-2026-10-16T22-01-25-399Z`), 691–692 ms with the wait
matching after (`artifacts/bench-after-input-fixes-2026-10-16T22-56-06-335Z`). With a wait pending,
a batch of the same client ran at once (1558 ms for its 1.5 s wait step), another client's click
during that batch was refused with `action_busy`, and the same client's next request waited for
the batch (answered after 1151 ms), not for the wait. `turn_ended`, MCP cancellation and client
disconnect still end a wait and release its resources; `bun run e2e:cancellation` passed with and
without `--native` (`artifacts/cancellation-1792190998673`, `artifacts/cancellation-1792191004046`),
and the gateway suite passed with and without `--native` (42 and 44 records,
`artifacts/gateway-1792191265262`, `artifacts/gateway-1792191295063`).

## Limits

- AppKit posts no notification for an added subview or a changed enabled state;
  such conditions match on the next recheck (`recheckMs`, 250–5000 ms).
- `notResponding` needs one probe to exceed `thresholdMs`; detection takes up to
  threshold + 500 ms. No private hang API is used.
- A wait without a target app does not register a menu row, so the status item
  can be hidden while it runs; Pause/Stop all still cancel it.
- `shutdown_if_idle` refuses while any client has a wait in progress.
- Through the Executor gateway, calls of one gateway session stay serialized by the
  gateway itself (its documented rule), so there a wait still delays that session's
  next call; the native connection behind it no longer does.
