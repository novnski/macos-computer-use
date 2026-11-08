# Teach mode (`macos_teach`, `cua.teach`)

Recommendation 14 of the [competitive report](../competitive/README.md), after Claude's
`teach_step` and `teach_batch`: show the user one step at a time in a tooltip anchored to the
real control, wait for the user's Next, then run that step's actions and return fresh state.

## Failure modes, written before implementation

1. No steps, more than 20 steps, an empty explanation, or text over 2000 characters:
   `invalid_teach_step` before anything is shown.
2. An anchor must be an element (a semantic target or a stable element id from an
   observation of this app) or a region of one of the target app's windows. An anchor
   that resolves to nothing, to several elements, or to a frame of zero size:
   `teach_anchor_not_found` / `teach_anchor_ambiguous`; nothing is shown for that step.
3. A region outside its window, or a window that is not the target app's:
   `teach_region_invalid`.
4. The anchor's window is minimized, on another Space or off every display: the step is
   still shown at the window's last frame only if that frame is on a display; otherwise
   `teach_anchor_offscreen`. The result reports whether the window is on screen.
5. The overlay must never take the user's focus: a non-activating panel that cannot
   become key or main, `hidesOnDeactivate` off, never `activate`. The frontmost app,
   the key window of the user's app and the pointer stay unchanged; the E2E checks the
   frontmost app before and after each press.
6. The tooltip must stay on the anchor's display: placed below, above, right or left of
   the anchor (first that fits), clamped inside that display's visible frame.
7. The highlight is click-through (it ignores mouse events), so the real control under
   it still works for a user who clicks it instead of Next.
8. Waiting for the user: the native call returns at once; the driver polls. Each poll
   renews a 5 s lease; a panel whose lease lapses (cell timeout, `js_reset`, killed
   server) closes itself and reports `abandoned`. Per-step user timeout defaults to
   10 minutes (`teach_timeout` after that, panel closed).
9. Exit closes the panel and returns which step was exited; actions of that step are
   not run. Teach mode ends; remaining steps are not shown.
10. Next runs the step's actions through the same resolution and expectation checks
    as workflow replay. A failed, uncertain or diverged action ends teach mode with
    that report; nothing is retried.
11. Actions that need the foreground (a foreground lease, foreground delivery) go
    through the normal action path and are refused with
    `foreground_blocked_by_policy` unless the user's policy allows them.
12. Stop all / Pause from the menu bar closes the panel at the next poll with
    `operator_paused`; turn end and client disconnect close it too.
13. A second teach overlay in the same session replaces nothing: it is refused with
    `teach_busy` while one is shown. Another session's overlay is independent.
14. Next and Exit are ordinary buttons with accessibility titles, so VoiceOver and
    external-process clicks reach them; their frames are reported so tests can press
    them without guessing.
15. After Next, the result carries a fresh observation summary of the app (and a
    screenshot when requested); stale element ids are never returned as current.

## Contract

`macos_teach {app, steps: [...], capture?, summary?}` and `cua.teach(app, steps, {capture?, summary?, emit?})` run 1–20
steps. In JavaScript a one-line summary and the fresh state text are also written to the cell output unless `emit: false`. Each step:

```js
{ explanation: "Press Save to store the form.",      // required, ≤ 2000 characters
  title: "Save", nextPreview: "Check the result",     // optional
  anchor: { target: { role: "AXButton", name: "Save", identifier?, window? } }
       // or { elementId: "12" } (stable id from a current observation)
       // or { region: { x, y, width, height }, window?: title | windowId } (window points)
       // omitted: the whole window, without a highlight
  actions: [ { do: "click", target: { role: "AXButton", identifier: "workflow.save" },
               expect?: { conditions: [...], target?: { value } } } ],
  timeoutMs: 600000 }                                 // per step, for the user's answer
```

Per step the worker shows a click-through highlight (the anchor frame plus 4 pt) and a tooltip
12 pt beside it (below, above, right or left, the first that fits the display). The panel class
cannot become key or main and is ordered front without activating the worker. The driver polls
the answer every 120 ms; each poll renews a 5 s lease. Next runs the step's actions through the
workflow replayer (fresh resolution, waits, expectations, no retries) and moves on; the last
step's button reads Done. Exit closes the overlay and ends teach mode.

The result: `status` (`completed`, `exited`, `timeout`, `abandoned`, `operator_paused`,
`action_failed`, `cancelled`), `completed`, `exitedAtStep`, per-step `pressed`, `answeredAfterMs`,
what was shown (`anchor`, `panel`, `highlight` and `buttons` frames in global top-left points,
`placement`, `windowOnScreen`) and the actions' replay report, then the app's fresh state
(`observationId` and a compact element list) and, with `capture`, a screenshot. `focus` reports
whether the frontmost app changed, the worker became active or the panel became key during any
poll; all three stay false.

The MCP result is `{ok, data}` with a one-line summary before the JSON in the `content` text item;
`structuredContent` repeats the object unless `MACOS_COMPUTER_USE_STRUCTURED_CONTENT=off`. A
captured screenshot is an image item in `content` only (noted under `data.screenshot`), so a client
that reads only `structuredContent` does not see it; the fresh state text is in both forms.

## Verification

`bun e2e/teach.ts` (`bun run e2e:teach`) against the workflows fixture. Next and Exit are clicks
posted to the worker's panel by a separate helper process that finds the buttons through AX
(OS-delivered external input, as in `e2e/intervention.ts`, not physical hardware). The suite
checks every anchor and highlight frame against the fixture's AX frames, the tooltip's 12 pt gap,
that the step actions ran, that the frontmost app never changed, the cua variant's fresh state,
`teach_busy`, invalid anchors, the per-step timeout, a lapsed lease after a `js` cell timeout and
`foreground_blocked_by_policy` (skipped unless the stored policy is `never`). Results:
`artifacts/teach-<time>/result.json` with the observed geometry.
