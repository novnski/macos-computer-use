# Batches, action effects and expectations

`macos_batch` runs an ordered list of actions against one app in one call. Every native
action result (single tools and batch steps) reports the effect it observed, and actions
accept an optional `expect`. Direct-tool clients pay one model turn per call; a batch
replaces N turns and the effect report replaces most "did anything happen?" observations.
Claude's `app_batch` and OpenAI's `computer_call.actions[]` exist for the same reason
(recommendations 3 and 7 of the competitive report).

## Failure modes, written before implementation

"Refuse" means a documented error code with nothing sent to the app.

### One observation authorizes one batch

1. Observations are consumed by one mutation. A batch is one mutation: the observation
   that authorizes it is consumed when the batch starts, whether or not a step runs.
   A stale, foreign, expired or already consumed observation refuses the whole batch
   (`stale_observation`), exactly like a single action. A batch refused during validation
   (item 5) never started, so, like a single action refused before dispatch, its
   observation stays valid.
2. Each later step is still checked against what the agent saw. Before every element step
   the element is read again (role, title, frame): it must still exist, keep its role and
   title, and its frame must be within 1 pt of the observed frame. Otherwise the batch stops
   with `stale_target` (`reason`: `vanished`, `changed` or `moved`). Values may change:
   earlier steps of the same batch type into fields.
3. Coordinates must lie inside an observed window of the app (`outside_app_window`, checked
   for every step before anything runs). Before each coordinate step, the window that
   contained the point must still have its observed frame and still be the app's front-most
   window at that point; a moved, resized, closed or newly covering window stops the batch
   with `stale_target` (`reason`: `window_moved`, `window_closed` or `window_covered`).
   With `windowId`, every coordinate must lie in that window.
4. Element IDs come from the authorizing observation only. An ID the observation does not
   contain refuses the whole batch before anything runs (`unknown_element`). Text IDs
   (OCR) resolve to coordinates when the batch starts, from the same observation.
5. Every step is validated before the first one runs (type, arguments, targets inside
   observed windows, expectation shape, step count 1–50, at most 5 captures, total declared
   waiting at most 120 s). One invalid step refuses the whole batch (`invalid_step` with
   its index); nothing is sent.
6. The internal per-step authorization is created by the batch for one step, used once
   and never returned. After each mutating step every observation of the app is
   invalidated, including a capture taken earlier in the same batch.
7. `app` must be the observed app: a different process refuses (`app_mismatch`).

### Order, stopping and replay

8. Steps run in order under one cross-process action lock, held for the whole batch; a
   concurrent action from another client or process is refused with `action_busy` and
   cannot interleave.
9. The first error or refusal stops the batch. Every later step is reported
   `not_executed`, with the stopping step's error and index. A failed step is never
   retried and no later step runs after an uncertain outcome.
10. An unmet or timed-out expectation stops the batch (`expectation_unmet`,
    `expectation_timeout`): the step itself ran (`dispatched`), its effect is reported,
    and later steps are `not_executed`. A `no_visible_change` effect does not stop a batch.
11. Foreground leases are refused inside a batch (`invalid_step`): a lease waits for the
    user to be idle without holding the action lock, which a batch cannot do. Run that step
    as a single tool.
12. A worker timeout or disconnect while a batch runs leaves every step after the last
    reported one with an unknown outcome. The server reports `worker_timeout` and never
    replays; observe before deciding.
12a. A press the app answers late (AXPress -25204: busy, often with a dialog the press opened,
    as Script Editor's Run raising `display dialog`; round 3, 8887a199) is dispatched but
    unconfirmed, not a failure: the step is `dispatched` with `result.lateAction`, later steps
    are `not_executed`, `finalCapture` still runs, and the batch answers `status: "unconfirmed"`
    with `stoppedAt` (not a tool error). Its message says to look at the final capture (or
    observe) before going on (docs/features/tool-loop.md, section 12d).

### Interruption

13. External input to the target (the intervention monitor) at any time during the batch,
    including during a `wait` step, an effect settle or an expectation, stops the batch at
    the next check with `user_interaction_active` or
    `user_intervention_requires_observation`; an in-flight step reports the same error
    and its outcome is uncertain. Automatic reads inside the batch never acknowledge an
    interruption.
14. Stop using the app, Stop all or Pause from the menu bar ends the batch at the next
    check (every 10 ms during waits) with `app_stopped_by_user` or `operator_paused`;
    an in-flight expectation wait is cancelled; later steps are `not_executed`.
    Stop can be delivered while the intervention monitor drains the run loop, after the
    first feedback check. If it tears down that monitor, report the user's Stop/Pause reason
    instead of incorrectly telling them to restore Accessibility permission.
15. Client disconnect cancels the batch (`cancelled`) the same way.
15a. (After main's cancellation audit, 4acd59c) MCP request cancellation follows the queued
    work rule: a batch cancelled while queued behind another request of the same server is
    never sent (`request_cancelled`, nothing ran). A batch cancelled while running closes this
    server's native connection, which the worker treats as a disconnect: the batch stops at its
    next check (every 10 ms during waits and settles) and the step in progress has an unknown
    outcome. Requests queued behind it on that connection are discarded, never dispatched
    later; the next request opens a new connection. Every wrapper around the native worker
    (consent, waits) forwards the signal. Through the Executor gateway, a requesting client
    that disconnects cancels the session's running call the same way.
15b. The Executor gateway's deadline includes the batch's own budget (declared waits, holds,
    expectations, a settle cap and margin per step, captures), so a valid long batch is not cut
    off by the gateway's default native deadline.
16. The batch never activates the app, moves the real pointer, or changes the user's
    foreground app or Space: steps use the same background routes as the single tools,
    and the focus guard covers the whole batch.

### Result shape

15c. Clients read tool results differently: Claude Code builds the model input from
    `content`; Codex uses only `structuredContent` when it is present, dropping `content`
    including images. A batch whose captures were invisible would defeat captures, so
    `macos_batch` returns no `structuredContent` and declares no output schema (like
    `macos_screenshot`): `content` holds the complete result as JSON text followed by the
    capture images, and reads the same in every client and with structured content disabled.

### Schema and reply size (found by eval-bench on the integration trunk)

15d. Codex dropped the whole MCP server ("tools aren't available") because the batch input
    schema was 29,178 bytes: a discriminated union repeating each tool's fields, and `expect`
    embedding every `macos_wait` condition. `expect` also added about 4 KB to each of the ten
    action tools. The batch step is now one flat object (`type` plus shared optional fields)
    and `expect.wait` is a plain object; the worker enforces which fields each step type
    accepts (`invalid_step` names the stray field) and validates the wait condition
    (`invalid_expectation`), so nothing is accepted silently. Budget: the batch input schema
    under 3 KB, `expect`/`settleMs`/`effect` under 1 KB per action tool.
15e. Effect reports made action replies 3–5 times larger. The default effect is
    `{kind, summary}` with a one-line summary (at most 160 characters); the change lists, read
    times and notification counts (`details`) are returned only with `effect: "full"` or when
    the action has an `expect`.

15f. (Speed gate, 2026-10-17: every action was 180–195 ms slower than 7f4529b; the budget is
    +10 ms p50 / +25 ms p95.) The default effect is a light check with no settle and no window
    reads: before and after the action it reads only the target (the element, the element at the
    point, or keyboard focus for keys), the focused element and the app's window list, and it
    collects the accessibility notifications already delivered when the action returns, without
    waiting. The whole-window diff, the adaptive settle and `details` run only with
    `effect: "full"` or an `expect`. Light results: `changed` (the target, focus or window count
    changed, a scroll or drag route read back movement, or the app reported a change that names
    the element), `no_visible_change` scoped to what was read ("no change to the target, focus or
    windows"), `unknown` for targets that expose nothing. Risk: a change the app makes after the
    action returns (async work, animations) is not seen; such callers use `expect` with
    `timeoutMs` or `effect: "full"`. Batch steps run back to back without a settle; a `wait` step
    or `expect` paces UI that changes asynchronously. (Found by the central run on trunk ddd7821:
    a background `left` arrow moved the caret after the action returned, so the light check
    reported `no_visible_change` where the full diff sees `3:0` → `2:0`; the success path now asks
    for `effect: "full"` on that step.)
15h. (Speed gate on d0ed80c: type +13.8 ms and press_key +13.6 ms p50 against a +10 ms budget)
    The light check keeps one AX observer per app per session, registered on the first action
    against that app, instead of creating an observer and registering its notifications on every
    action. Before each action the pending notifications are drained and discarded, so only those
    delivered while the action ran count. The observer is removed when the session's turn ends,
    the session is disposed, the user stops the app or all computer use from the menu bar, or the
    process (or its bundle) at that pid changes. Risks: notifications a busy app posts between
    actions are delivered to the worker and dropped (bounded: at most 64 kept per action, counts
    only); a hung app makes the first registration wait for the 0.5 s messaging timeout per
    notification, once per session instead of per action. The light path also checks that the
    process is alive with `kill(pid, 0)` instead of a Launch Services lookup.
15i. (Central runs on aa0efff and a30407f) With batch steps back to back and no settle, a late
    `AXValueChanged` from `set_value` on the name field reached the next step's light check (the
    No-op click), which reported `changed`; a 15 ms quiet wait did not reliably absorb it. The light
    check now attributes by element instead of timing: it reads the focused element's state before
    the action as well as the target's, compares both after it, and ignores notifications about
    those two elements (their re-read decides). Notifications about other elements still count,
    since there is no before-state for them; a late one about an unrelated element can still be
    reported as a change.
15g. (Found after merging trunk b9f36c2) `WorkflowWorker.request` overrode the request without
    the cancellation signal, so a cancelled batch kept running or started later again. The batch
    handler now also scopes its signal (`cancellationScope`), so every native request made for
    the call carries it even through a subclass that forgets to forward it.

### Captures

17. A `capture` step returns the paired observation and image using the existing
    coherence validation (`observe_with_screenshot`). A changing UI, truncation, missing
    Screen Recording or a pending consent stops the batch with that code; the read is
    retried once after 150 ms on `observation_changed` (a read is not a replay of input).
18. A capture's observation is valid for one following action only if no mutating step
    ran after it (the last capture, or `finalCapture`). Earlier captures are returned for
    inspection with `observationValid: false` and without their `observationId` (round 3,
    881123b1 clicked with a capture step's ID that `finalCapture` had replaced); the batch's
    own `observationId` is the one to use. Reusing a replaced capture's ID, or the batch's
    authorizing ID, says so and names the batch's ID (docs/features/tool-loop.md, 12b).
19. `finalCapture` runs when every step ran, and also after a stop that left the app
    readable (`stale_target`, an expectation failure, a refused step). It never runs after
    Stop, Pause, external input, cancellation or a terminated app.

### Effects

20. Effects are observations, not proof of intent: `changed` means the bounded read saw a
    difference after the action, possibly caused by something else (an app timer, the
    user); `no_visible_change` means the accessibility-visible state did not change
    (pixels are not compared); `unknown` means the reads could not decide.
21. Bounded reads only: at most 1200 elements, depth 30 and 250 ms per read, with a 0.5 s
    AX messaging timeout. A truncated or failed read cannot claim `no_visible_change`.
    If a difference is visible in what was read, the effect is `changed` with `partial`.
22. Settle after dispatch: wait until no accessibility notification arrived for 120 ms
    (at least 80 ms after dispatch), capped by `settleMs` (default 1000, 0–5000). A cap
    reached while notifications still arrive is reported (`settled: false`).
22a. (Revised after eval-bench measured replies 160–190 ms slower; since item 15f this applies
    only to `effect: "full"` and `expect`) The settle is adaptive: it
    returns once no notification arrived for 40 ms, at least 30 ms after dispatch, and keeps
    waiting while notifications continue (up to `settleMs`). The fixed 80 ms minimum and 120 ms
    quiet window were spent on every action that changed nothing. Risk: an app that takes longer
    than that to process posted input reads as unchanged. Mitigations: posted pointer and key
    input already spends at least 50–60 ms inside the action (button hold, synthetic
    activation), AX actions change state synchronously, and `expect` with `timeoutMs` or a
    larger `settleMs` waits longer when the caller knows the app is slow. The reads skip the
    separate value request for container roles that carry no value, and each read still
    stays within its 250 ms budget.
23. Apps differ in the notifications they post (AppKit posts none for enabled changes);
    the diff of the two reads decides, notifications only pace the settle. Notifications
    that announced a change the reads cannot show (reverted, or outside the bounded read)
    give `unknown`, not `no_visible_change`.
    (Found by E2E) Two refinements: a notification about an element that both complete reads
    contain is accounted for by the diff (a scroll bar or field still settling from an earlier
    step posted `AXValueChanged` during the next step's settle); only notifications about
    elements outside both reads give `unknown`. Background input's synthetic key-focus event
    makes AppKit post focused-element and main/focused-window changes that revert; those
    only pace the settle, since the reads compare focus themselves.
23a. (Found by E2E) Apps create and recycle anonymous layout containers while drawing (the
    text view's layout groups after a scroll were destroyed and recreated by an unrelated
    click). `AXGroup`, `AXUnknown`, `AXLayoutArea` and `AXSplitGroup` elements without title,
    description, identifier or value are not counted as appearing or disappearing
    (`anonymousContainerChurn` in the details); their contentful descendants still are.
24. Input on content that exposes no accessibility state (a custom-drawn canvas, keys
    sent to a view without accessible text) with no visible difference gives `unknown`,
    never `no_visible_change`.
25. Secure field values are never read; a change of a secure value is invisible to effects.
26. The target app terminating is `changed` ("the app terminated").
27. External input during the settle is flagged (`externalInput: true`): the change may
    come from the user.
28. Effect reads never send input, capture pixels, create or consume observations,
    acknowledge interruptions or change element IDs. Their AX observer is removed on
    every exit path.
29. Failed actions carry no effect: their outcome is uncertain; observe.

### Expectations

30. `expect` names exactly one of: an observed element (`elementId` with `value`, `title`
    or `state` `exists`/`gone`), a window that appears (`window` with optional `title`,
    `type`), or any `macos_wait` condition (`wait`). Anything else refuses before input
    (`invalid_expectation`).
31. Baselines are taken before the action: windows that already existed do not satisfy
    "appears", and `macos_wait` edge conditions (`valueChanged`, `created`, `closed`,
    `focusChanged`, `launched`) latch from before dispatch. Level conditions are judged
    only after the action.
32. Results: `met` (held within `timeoutMs` after the settle), `unmet` (checked once after
    the settle with `timeoutMs: 0`, the default, and did not hold), `timeout` (waited
    `timeoutMs`, up to 10000, and it never held). Never a retry of the action.
33. A secure element's value cannot be expected (`invalid_expectation`).
34. An expectation wait is cancelled by Stop, Pause or disconnect; the step then reports
    `expectationSkipped` with the reason and the batch stops. Its `macos_wait` resources
    are released on every exit path (`macos_feedback` `waits`).
35. In a single tool an unmet expectation is a successful dispatch with
    `expectation: unmet`; it is not an error.

### Native-action preprocessing in steps (follow-up, written before implementation)

After the native-actions merge, single tools run `prepareNativeAction` (native/NativeActions.swift)
before `act`; batch steps went straight to `actWithEffect`, and the step schema lacked the new
arguments.

36. Every action step runs the same preprocessing as its single tool, when the step runs
    (after earlier steps), with the step's one-use authorization.
37. `target: "focused"` (click, type_text, press_key) acts on the element focused when the
    step runs and names it in the step result (`focusedTarget`, `resolvedFocus`); no focused
    element stops the batch with `no_focused_element` before the step starts (`failed`); a
    focused secure field is refused by the action itself (`secure_field`), before anything is
    sent. The focused element is not checked
    against the observation (as in the single tools); an internal "focused" target lives only
    in the step's authorization.
38. `target` counts as the step's one target: combined with `elementId`, `textId` or
    coordinates it refuses the whole batch (`invalid_step`) before anything runs.
39. `move` steps (hover) run the hover refusal: an AppKit app in the background fails with
    `hover_requires_foreground` before anything is sent, with `details.help`; the batch stops.
    Leases stay refused in steps.
40. Typing options (`mode`, `overwrite`, `disableSubstitutions`, `textRoute`) and drag
    `points` take the single tools' values; invalid ones refuse the whole batch before the
    first step. Every drag point must lie inside an observed window, and before the step each
    point's window must still be at its observed frame (`stale_target`).
41. A substitution suspension in a step is restored before the next step starts.

## API

MCP tool `macos_batch`:

```json
{
  "app": "dev.example.App",
  "observationId": "…from macos_observe…",
  "windowId": 1234,
  "settleMs": 1000,
  "steps": [
    { "type": "click", "elementId": "12", "expect": { "elementId": "7", "value": "Count: 1" } },
    { "type": "set_value", "elementId": "15", "text": "Ada" },
    { "type": "type_text", "text": " Lovelace" },
    { "type": "press_key", "key": "enter", "expect": { "window": { "type": "sheet" }, "timeoutMs": 2000 } },
    { "type": "wait", "ms": 200 },
    { "type": "capture" },
    { "type": "scroll", "x": 400, "y": 300, "direction": "down", "amount": 300 },
    { "type": "drag", "x": 100, "y": 200, "to_x": 300, "to_y": 200 }
  ],
  "finalCapture": true
}
```

Action steps take the single tools' arguments (`macos_click`, `macos_set_value`,
`macos_type_text`, `macos_press_key`, `macos_scroll`, `macos_drag`, and `move` for
`macos_move`, including `delivery`, `textId`, `pointerRoute`, `backgroundModifier`,
`target: "focused"`, the typing options `mode`, `overwrite`, `disableSubstitutions` and
`textRoute`, and drag `points`) plus `expect`, `settleMs` and `effect`, and run the same
pre-act checks (items 36-41); foreground leases are refused. `capture` takes `windowId`,
`limit` and `depth`. The published step schema is one flat object (`type` plus every field
optional) to stay small (item 15d); the worker refuses a field the step's type does not take,
and out-of-range values, with `invalid_step` before anything runs. Batch-level `delivery`,
`settleMs` and `effect` are defaults for steps that omit them.

The result lists every step with `status` (`dispatched`, `waited`, `captured`, `failed`,
`failed_uncertain` for an action that failed after it began and may have sent something; a
refusal that sent nothing is `failed`, `not_executed`), its
`effect`, `expectation` and `elapsedMs`. The tool answers in `content` only: the first item is
the whole result as JSON (`{ok, data}`, or `{ok: false, error, data}` with `isError` when the
batch stopped: the stopping step's `error`, `stoppedAt`, `notExecuted` and the full step list),
followed by one image per capture in order; each capture's `screenshot.contentIndex` names its
image. There is no `structuredContent` (item 15c). `observationId` is set only when a capture follows the last action
(`requiresObservation: false`). Steps never return a next observation of their own; single
action tools do ([tool loop](tool-loop.md), section 1).

Every native action result (`macos_click`, `macos_set_value`, `macos_type_text`,
`macos_press_key`, `macos_secondary_action`, `macos_select_text`, `macos_scroll`,
`macos_drag`, `macos_scroll_to`, `macos_menu` invoke, and `cua` actions) carries an effect.
By default it comes from the light check (item 15f): the target, focus and window count read
before and after the action, plus notifications already delivered, with no settle. With
`effect: "full"` or an `expect`, the action settles and the whole window is diffed. Either way
the default reply is compact, `{"kind": "changed", "summary": "Value of AXStaticText \"Count: 1\"
changed: \"Count: 0\" → \"Count: 1\"."}` (summary at most 160 characters, one line). With
`effect: "full"`, or when the action has an `expect`, it also carries `details`:

```json
"effect": {
  "kind": "changed",
  "summary": "Value of AXStaticText \"Count: 1\" changed: \"Count: 0\" → \"Count: 1\".",
  "details": { "settleMs": 132, "settled": true, "readMs": [6, 5], "nodes": [31, 31],
    "notifications": { "AXValueChanged": 1 }, "complete": true,
    "changes": { "values": [{ "elementId": "7", "role": "AXStaticText", "from": "Count: 0", "to": "Count: 1" }] } }
}
```

`changes` can list `windowsOpened`, `windowsClosed`, `windowsRetitled`, `windowsMoved`,
`focus`, `frontmostChanged`, `values`, `titles`, `states` (enabled, selected, text
selection), `added`/`removed` (counts with examples, complete reads only) and `moved`.

`expect` (single tools and action steps) is one of:

| form | holds when |
| --- | --- |
| `{elementId, value?, title?, state?: "exists" \| "gone", exact?}` | the observed element has that value/title (exact by default) or exists/is gone |
| `{window: {title?, type?: any \| window \| sheet \| dialog, exact?}}` | a window or sheet that did not exist before the action matches |
| `{wait: <macos_wait condition>}` | the condition holds after the action; edge conditions count from before it |

plus `timeoutMs` (0–10000, default 0). The result is `expectation: {result: met | unmet |
timeout, elapsedMs, timeoutMs, detail}`, or `expectationSkipped` when Stop, Pause or a
disconnect ended it.

## Design

- Native: `native/Batch.swift` (`batch`), `native/Effects.swift` (reads, settle, diff and
  `actWithEffect`, which now wraps every `act`), `native/Expectations.swift`. Each action step
  passes `prepareNativeAction` (native/NativeActions.swift) on its one-use authorization before
  `actWithEffect`, like the single tools. Dispatch in
  `Worker.swift` is two lines; `Target` gained the observed frame.
- One authorization per step: before each action step the batch re-reads the element
  (role, title, frame, still attached) or the windows under each coordinate (front-to-back
  window-server order, accessibility-backed windows only), then creates a one-use internal
  snapshot with the authorizing observation's intervention token and passes it to the
  unchanged `act`. Everything `act` checks (blockers, secure fields, foreground policy,
  pointer routes, intervention, Stop) still applies to every step.
- The batch runs inside the worker's normal request frame (menu-bar row, focus guard) and
  holds the cross-process action lock from validation to the last capture.
- Effects: one `AXObserver` on the application element (value, title, focus, window,
  created/destroyed, selection, menus, rows, plus layout and geometry for pacing); reads use
  `AXUIElementCopyMultipleAttributeValues` breadth-first from the app's windows, with values
  read separately and never for secure fields. Elements are matched by identity
  (`CFEqual`); frames are compared relative to their window, so moving a window is one
  change. The intervention generation before and after tells external input apart.
- Expectations with `wait` run a real `macos_wait` `Waiter` on its own thread. It reads its
  baselines before dispatch and holds every match until `arm()` after the settle (a small
  hook in `Waits.swift`), so edge conditions see the action's change and level conditions
  are judged only after it.
- TypeScript: `src/batch.ts` registers `macos_batch`, exports `expect`/`settleMs`
  (`actionOptions`) for the single tools, moves capture PNGs into image content, and sizes
  the native request timer from every declared wait, hold and expectation.

### Per-phase timings (diagnostics)

With `MACOS_COMPUTER_USE_TIMINGS=1` on the server (for the bench:
`bun e2e/bench.ts --env MACOS_COMPUTER_USE_TIMINGS=1`), every tool result carries
`_meta.timings`: `serverMs`; each wrapper's own time (`shapingMs` for result shaping and the tool
profile, `consentAndLabelsMs`, `progressMs`); `handlerMs`; and per native request its `roundTripMs`
and, for actions, the worker's phases (`prepare` for mark/text targets and native-action checks,
`lease`, `validate`, `effectBefore`, `dispatch`, `settle` for the full effect only, `effectAfter`,
`leaseRestore`, `workerTotal`). The round trip minus `workerTotal` is transport, request handling,
the focus guard and the activity layer. Timings go to `_meta` only, never to content or
`structuredContent`, so the measured payloads are unchanged. Off by default: no timing layer is
installed, requests carry no flag and each worker mark is a nil check. `e2e/bench.ts` records them
per sample, adds p50/p95 per phase to each scenario and a "Phase timings" table to `summary.md`.

### No `app.batch` in the `cua` API

A `js` cell already runs any number of actions in one model turn, with loops, conditions
and reads between steps that a declarative batch cannot express. `cua` actions re-read the
app before each step and refuse a changed element, which is the batch's stale-target rule.
What a native batch adds (one action lock across steps, no observe between steps) saves
tens of milliseconds per step inside a cell that already avoids the model round trip, and
would duplicate the step schema in the JS API and its documentation. So `app.batch` is not
added; `cua` actions get effects through the same `act` path.

## Verification

Repeat (under the shared suite lock): `bun run build && bun e2e/batch.ts` (`bun run e2e:batch`).
The suite stages the signed worker with `stageTestWorker`, runs a private daemon on its own
socket and drives its own fixture (`e2e/BatchFixture.swift`, bundle
`dev.novnski.macos-computer-use.fixture.batch`), which records every delivered input with its
time. It never activates an app; every case checks that the user's frontmost app and the
hardware pointer are unchanged (a user's own pointer movement is reported, not failed) and
that the fixture never became active.

Passing run: `artifacts/batch-1792180591226/result.json` (macOS 27.0.1, Apple M3 Max, two
displays, background only): 11 passed, 0 failed, 1 skipped.

| case | evidence |
| --- | --- |
| success path | 9 steps (click with expect, type_text with expect, press_key, wait, capture, scroll, drag, set_value, click) completed; effects `changed` ×7 and `no_visible_change` for the No-op button; the fixture received each; the authorizing and mid-batch observations were refused afterwards (`stale_observation`) and the final capture's observation drove one more click |
| invalid step | unknown element, coordinates outside the windows, a lease (refused by the strict step schema) and a bad expectation each refused the whole batch; nothing reached the fixture; the observation still authorized one action |
| first failure | `press_key cmd+j` refused (`shortcut_requires_foreground`); the two later steps `not_executed`; the fixture saw only the first click; `finalCapture` still ran |
| stale targets | removed element `stale_target`/`vanished`, shifted element `moved` (145→225 pt), coordinates after the window grew `window_moved`; the stale target was never pressed |
| mid-batch capture | the magenta target found in the mid-batch PNG (180×68 px at scale 2) mapped to (269.75, 225.75) pt, agreed with the capture's own element frame within 3 pt, and a click there landed at (44.75, 17.25) in the 90×34 pt target |
| effect kinds | Increment `changed` ("Count: 4" → "Count: 5"), No-op `no_visible_change`, a click on the custom-drawn canvas `unknown` (the point exposes only the window) while the fixture recorded the click |
| expectations | element value `met` (0 ms after the settle), window `unmet` with `timeoutMs: 0` (the panel opens 600 ms later), `wait` window created `met` after 426 ms, `wait` element appears `timeout` at 610 ms for 600, a level condition true only before the action `unmet`, `state: gone` `met`; a batch stopped on `expectation_unmet` with the next step `not_executed`; every expectation wait released its resources |
| external input | another process's key event during a 3 s `wait` step stopped the batch after 985 ms with `user_interaction_active`; later steps and `finalCapture` skipped; a read after the quiet period acknowledged it |
| Stop from the menu | skipped: opening the status menu is a foreground step (`MACOS_COMPUTER_USE_E2E_FOREGROUND=1`) |

Repeated after the last native change: `artifacts/batch-1792182089383/result.json`, same
counts. Every `act` now settles and reads its effect, so the suites that drive actions were
rerun on the same build: `bun run e2e` passed (44 steps,
`artifacts/e2e-2026-10-16T20-24-32-254Z`), `bun e2e/waits.ts` 26 passed with the arming
hook (`artifacts/waits-1792182130775`), `bun e2e/ax-actions.ts` 60 passed
(`artifacts/ax-actions-2026-10-16T20-22-52-438Z`), and `bun e2e/intervention.ts` passed
(`artifacts/intervention-1792183297899`) from a local copy with a short socket path: its
`build/i-<pid>.sock` exceeds the 104-byte Unix socket limit in this worktree's path.

After merging main (4acd59c) and applying its cancellation and deadline rules (items 15a–15c):
`artifacts/batch-1792183699812/result.json`, 13 passed, 0 failed, 1 skipped, adding "MCP
cancellation stops a running batch" (the step after a cancelled 4 s wait never ran; the next
request opened a new connection) and "a batch cancelled while queued never starts" (queued
behind a `macos_wait`; nothing reached the fixture and its observation stayed valid). Also on
that build: `bun run e2e:cancellation` passed (`artifacts/cancellation-1792183750524`),
`bun e2e/waits.ts` 26 passed (`artifacts/waits-1792184114707`), the gateway suite passed (42
records, `artifacts/gateway-1792183832897`) from a copy with a short gateway directory (its
`build/gw-<pid>/ipc.sock` is too long to bind in this worktree), and `bun run e2e` passed
(`artifacts/e2e-2026-10-16T20-54-57-041Z`). The first `bun run e2e` after the merge failed at a
held-key secure-field step with `user_interaction_active` (external input reached the fixture
1 ms before the check); the rerun passed unchanged.

On the integration branch (c71039d: token cost and result shaping, consent, native actions,
the scroll-direction hotfix and others), two cancellation cases failed
(`artifacts/batch-1792187329079` in the integration worktree): `ConsentAwareWorker.request`
dropped the cancellation signal, so a cancelled batch kept running or started later. With the
signal forwarded, and the gateway daemon cancelling a running call when its client disconnects:
`artifacts/batch-1792188804959/result.json`, 14 passed, 0 failed, 1 skipped, including a new
case that cancels a running batch through `dist/gateway.js`. Built without the gateway change,
that case failed (`artifacts/batch-1792189314076`: the step after the cancelled wait ran). On
the same build `bun run e2e:cancellation` (`artifacts/cancellation-1792188866730`),
`bun e2e/waits.ts` 26 passed (`artifacts/waits-1792188872231`), the gateway suite 42 records
(`artifacts/gateway-1792188913749`) and `bun run e2e`
(`artifacts/e2e-2026-10-16T22-15-43-155Z`) passed. Effects now read the hotfix's scroll
`direction` (`none` gives `no_visible_change`; `opposite` is named in the summary) instead of
the removed `moved`.

Schema and reply size (items 15d, 15e, 22a), measured with `bun e2e/bench.ts --only schema`
(no worker): the `macos_batch` input schema went from 29,178 to 2,623 bytes, `macos_set_value`
from 4,695 to 1,462, and the whole `tools/list` from 151,156 to 92,093 bytes
(`artifacts/bench-schema-final-2026-10-17T00-10-07-184Z`). The reply-size and latency effect
of compact effects and the adaptive settle, the suites and a real Codex run were not run in this
session: from 2026-10-17 only the orchestrator runs suites on this Mac. The pre-change build is
kept for that comparison (`bun e2e/bench.ts --repeat 5 --checkout <snapshot>`).

Wall time for the same 6 steps (2 clicks of Increment, 2 of No-op, type_text, press_key):

| settle | 6 single actions, each after an observe (12 MCP calls) | observe + one batch (2 MCP calls) | native batch |
| --- | --- | --- | --- |
| default (cap 1000 ms) | 3097 ms | 2893 ms | 2790 ms |
| `settleMs: 0` | 2343 ms | 2139 ms | 2036 ms |

On one Mac the batch saves only the observe calls (about 7–10 %): each step's time is the
action itself (the cursor glides about 100 ms and presses 80 ms, then synthetic activation
and the settle). The saving that matters is model turns: a direct-tool client makes 12 tool
calls, each a model turn of seconds, where the batch needs 2. The effect costs about 130 ms
per action at the default settle (two reads of about 20 ms for this 26-element window plus
the quiet period); `settleMs: 0` reads at once.

### Batch-step preprocessing and cancellation (2026-10-17, branch input-fixes)

`bun e2e/batch.ts`: 14 passed, 0 failed, 1 skipped (Stop from the menu, foreground-gated),
`artifacts/batch-1792191010734/result.json`. "steps run the single tools' native-action checks":
three `target: "focused"` steps (type, key, click) named the focused AXTextField and the field
read "Grace"; with nothing focused the batch stopped at the focused step (`no_focused_element`,
statuses dispatched, failed, not_executed) and nothing was typed; a `move` step was refused with
`hover_requires_foreground` before anything was sent; a 3-point drag path reached the canvas at
its first and last points and through the middle one; an element plus `target`, a drag point
outside the windows and points plus coordinates each refused the whole batch.

Found on integration/build-out: "MCP cancellation stops a running batch" failed there too (the
third step ran 4.2 s after the cancel), because `ConsentAwareWorker.request` dropped the
cancellation signal. With the signal passed through, both cancellation cases pass. "a batch
cancelled while queued never starts" now holds the connection with a batch on a second fixture
instance: a wait no longer blocks it, and a session keeps one observation per app.

## Limits

- Effects see accessibility only: pixels are never compared. Canvas-like content reports
  `unknown`; a change only visible in pixels on an accessible control can be reported as
  `no_visible_change`.
- Large windows exceed the 1200-element / 250 ms read: only identity-matched changes count
  (`partial`), and an empty diff is `unknown`.
- A batch is a fixed list. It cannot branch on what a step showed; use the `js` tool for logic.
- Effects, expectations and batches were verified against the AppKit fixture only, not in
  Chromium or Electron apps, and only with background delivery.
- Stop and Pause from the menu during a batch are implemented through the same checks as
  single actions and waits but were not run (foreground-only step, see above).
