# Event-driven waits (`macos_wait`, `app.waitFor`, `cua.waitFor`)

## Failure modes (written before implementation)

Moved to its own file, because this file has a size limit:

- [Full section](waits-failure-modes.md)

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
`startedAtEpochMs`, `matchedAtEpochMs`, `trigger` (`initial` when already true at the start,
`ax:<notification>`, `workspace`, or `poll` for the Rust engine's bounded re-reads), per-condition
rows (`kind`, `holds`, `detail`, `matchedAtMs`, `trigger`), event counters, the
resources it used, and (with `app` and `observe`) a fresh `observation` (skipped with
`observationSkipped` `app_not_running` or `app_not_responding`). Notifications are drained before
each read, so the match detail and that observation show the change that matched. A timeout is `wait_timeout` with
the same rows in `details`. Refusals are `invalid_condition` and name the field. `app launched`
counts only a process that was not running at the start. `turn_ended` ends the session's live
waits with `wait_cancelled`; Pause and Stop end them with `operator_paused` or
`app_stopped_by_user`. Progress notifications carry `total` = `timeoutMs` in seconds.
`macos_feedback` reports live counts under `waits` (`active`, `sessionActive` for the calling
session, `axObservers`, `axRegistrations`, `workspaceObservers`, `screenStreams`,
`fileSources`) plus lifetime `totals` (`started`, `matched`, `timedOut`, `cancelled`, `failed`)
for this worker process. The Rust engine polls file conditions, so `fileSources`
counts the file conditions live waits are polling. A wait counts as `cancelled` when the request is
cancelled or the operator pauses or stops it. `totals` is updated before `active` drops. Internal
waits for action expectations and saved workflows count too.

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
- Rust engine: every request has its own engine connection, so a session's reads are answered
  while its batch runs; actions of every session stay exclusive through the per-user action
  lock (`action_busy`). An observation of an app retires other sessions' observations of it.
- Through the Executor gateway, calls of one gateway session stay serialized by the
  gateway itself (its documented rule), so there a wait still delays that session's
  next call; the native connection behind it no longer does.
