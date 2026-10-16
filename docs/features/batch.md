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
   (`stale_observation`), exactly like a single action.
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
15. Client disconnect cancels the batch (`cancelled`) the same way. MCP request
    cancellation does not interrupt a running native batch (bounded by its declared
    waits); Stop or disconnect do.
16. The batch never activates the app, moves the real pointer, or changes the user's
    foreground app or Space: steps use the same background routes as the single tools,
    and the focus guard covers the whole batch.

### Captures

17. A `capture` step returns the paired observation and image using the existing
    coherence validation (`observe_with_screenshot`). A changing UI, truncation, missing
    Screen Recording or a pending consent stops the batch with that code; the read is
    retried once after 150 ms on `observation_changed` (a read is not a replay of input).
18. A capture's observation is valid for one following action only if no mutating step
    ran after it (the last capture, or `finalCapture`). Earlier captures are returned for
    inspection with `observationValid: false`.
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
23. Apps differ in the notifications they post (AppKit posts none for enabled changes);
    the diff of the two reads decides, notifications only pace the settle. Notifications
    that announced a change the reads cannot show (reverted, or outside the bounded read)
    give `unknown`, not `no_visible_change`.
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
