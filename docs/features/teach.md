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
