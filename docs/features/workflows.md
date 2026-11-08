# Compiled workflows: record, review, replay

The Rust migration probe currently executes reviewed native steps supplied
inline; see [Rust native workflows](rust-native-workflows.md). Recording,
compilation, storage and self-healing below describe the TypeScript contract.

Recommendation 13 of the [competitive report](../competitive/README.md): record a successful
run or a human demonstration, compile it into a readable `cua` workflow file, and replay it
without a model, with fresh target resolution, waits and expectation checks, handing back to
the agent at the first divergence.

## Failure modes, written before implementation

"Explicit" means a documented error code or report status, never a silent success.

### Recording a session

1. Recording is started twice, or `stop()` is called with nothing recording:
   `workflow_recording_active` / `workflow_not_recording`. A name that is empty, longer
   than 64 characters, or contains anything but `a-z 0-9 . _ -` (path separators, `..`,
   NUL) is refused with `invalid_workflow_name` before anything is written.
2. Only actions that the worker reports as dispatched become steps. A refused or failed
   action (stale observation, secure field, blocked by a modal, policy) is not a step;
   its code is kept in the recording's notes so the reviewer sees the gap.
3. An action with an uncertain outcome (`worker_timeout`, `worker_disconnected`,
   `server_closed`) is recorded as `uncertain` in the notes and never as a step: the
   compiled workflow must not contain an action nobody saw complete.
4. Targets are described semantically before the action runs (the action consumes the
   observation and may change the element): app bundle ID, window title, then role,
   subrole, title, accessible name, identifier and the ancestor path from the window.
   Raw element ids and observation ids never appear in the compiled file.
5. Coordinate actions: the element under the point is described instead when it has a
   role and an accessible name or identifier. Only when nothing semantic is there (a
   canvas) is the point kept, relative to the named window and marked `fragile`.
6. OCR text targets (`textId`) are recorded as the recognized text of that line, read
   from the `read_text` result the recorder saw; an unknown text id keeps the step
   out (`text_target_unknown` in the notes) rather than storing coordinates.
7. Typed values (`type_text`, `set_value`, `paste`) become named parameters. Names come
   from the target's identifier or accessible name, are sanitized to JavaScript
   identifiers, and collide-free (`name`, `name2`). The recorded value is kept as the
   parameter's `default` only when `keepValues` is true (the default); with
   `keepValues: false` replay requires the parameter.
8. Secure fields: values are never read, never passed to the recorder's storage and never
   written to the file. The worker already refuses writing them, so a session cannot
   record one; a demonstration that touches one records a `secret` parameter without a
   value, and replay stops there with `needs_user` (it never types a secret).
9. Expectations come from the difference between the observation before an action and
   the next observation of the same app (the agent must observe after acting): an
   element that appeared, a value that changed, a window that opened or closed. A
   step with no observed difference compiles with `expect: null` and is reported as
   unverified at replay; it is never given an invented expectation.
10. Expectation and target strings that contain a parameter's recorded value are turned
    into templates (`"Saved: {{name}}"`), so replaying with another value expects the
    new value and not the recorded one.
11. Observations taken before recording started can still be acted on; the target is
    described from the worker's snapshot of that observation, which knows its app.
12. A long session: steps are capped at 500 and notes at 200; beyond that recording
    stops accepting steps with `workflow_too_long` in the notes and `stop()` reports it.
13. The MCP connection closes or `js_reset` runs while recording: the recording lives in
    the server process and is discarded with it; nothing partial is written.
14. Browser (Playwright) calls are not native calls and are not recorded; the notes say
    so once if a browser call was seen during the recording.

### Storage

15. Workflows live in `~/Library/Application Support/macos-computer-use/workflows/`
    (`MACOS_COMPUTER_USE_WORKFLOW_DIR` overrides it, for tests). The directory is created
    0700; files are written 0600 through a temporary file and an atomic rename.
16. A symlink at the directory or file path, a file owned by another user, or a
    directory writable by others is refused (`workflow_storage_unsafe`); nothing follows
    the link.
17. Saving over an existing workflow needs `overwrite: true`
    (`workflow_exists` otherwise). Deleting a missing one is `workflow_not_found`.
18. The file is JavaScript a person can read, but replay never executes it: the
    `export default` object is parsed as JSON. A file edited into something that is not
    JSON there, an unknown `format`, a step with an unknown `do`, a target with no
    usable field or a parameter reference to an undeclared parameter is refused with
    `workflow_invalid` and the path of the bad field, before any step runs.
19. Cache updates after a replay are written only if the file is unchanged since it was
    loaded (same content hash); otherwise the cache is not saved and the report says so.

### Replay

20. A required parameter without a value: `parameter_missing` before the first step. An
    unknown parameter name: `parameter_unknown`. Values must be strings.
21. Every step resolves its target freshly from a new observation. Order: the step's
    cache (only if it still validates), then identifier, role with accessible name,
    ancestor path, and visible OCR text (clicks only). Each strategy must produce
    exactly one element of the recorded role in a window with the recorded title.
22. Several matches for a strategy are not a choice: the next strategy is tried, and if
    the last one is also ambiguous the replay stops with `target_ambiguous` and the
    candidates it saw. Nothing is clicked "probably".
23. The window title differs (a document name changed): only if the app has exactly one
    window is it used, and the report marks `windowFallback`. Otherwise
    `window_not_found`.
24. A target that is not present yet is waited for with the existing event-driven waits
    (`element appears` on its identifier or role and name), bounded by the step timeout.
    A timeout falls through to the remaining strategies, then `target_not_found` with
    the closest candidates of the same role.
25. Cache validation: the cached element must have the same role, subrole, identifier
    and accessible name, sit at the cached index path in a window with the cached
    title, and its frame size must match within 2 points. OCR caches must find the same
    text in the cached region. Anything else invalidates the cache, the chain runs and
    the report says `cache: "stale"`.
26. `type_text` and `paste` act on the focused element: the replay checks that the
    focused element resolves to the recorded target first, and stops with
    `focus_mismatch` instead of typing into another field.
27. Refusals that guarantee nothing was sent (`stale_observation`, `element_changed`,
    `unknown_element`) re-resolve the target once. Any other action error stops the
    replay with `action_failed` and the worker's code.
28. An uncertain outcome (`worker_timeout`, `worker_disconnected`, `server_closed`,
    an intervention after dispatch, a cancelled cell) stops with status `uncertain`.
    That step is never retried and no later step runs.
29. The user using the app during replay (`user_interaction_active`,
    `user_intervention_requires_observation`) stops with status `interrupted`: the user
    has taken over.
30. After acting, the expectation is checked with the existing waits (all conditions,
    exact matches, step timeout default 5 s). A timeout stops with `expectation_failed`
    and reports what was expected and what the app shows now (same-role elements and
    their values). A step without an expectation is reported `verified: false`.
31. Modal UI (`blocked_by_modal`, `security_dialog_protected`), Stop and Pause
    (`operator_paused`, `app_stopped_by_user`) and the foreground policy
    (`foreground_blocked_by_policy`) stop the replay with that code; nothing is retried.
32. A replay while this server is recording is refused (`workflow_recording_active`):
    it would record its own steps.
33. A `js` cell timeout or reset ends the replay at the next native call (the service
    refuses calls from an ended cell). An MCP request cancellation of `macos_workflow`
    stops before the next step. Either way the report, if any, says `cancelled`.
34. Every stop produces the same structured report: workflow, status, step index and
    summary, expected, observed, code, message, completed steps with how each target
    was resolved, and a one-line hand-off for the agent.

### Recording a human demonstration

35. The demonstration observes one app chosen by the caller, through AX notifications
    (focus, value, selected children and rows, menu item selection, window creation)
    and a process-scoped event tap that sees only mouse button events in that app. It
    never subscribes to key events, so keystrokes are never seen. The tap is a
    `defaultTap` created with the existing Accessibility grant; `listenOnly` (which
    would need Input Monitoring) is not used. If either cannot be created:
    `demonstration_unavailable`, nothing partial runs.
36. The event tap returns every event unchanged and keeps only the event type, the
    point and the element under it. Events from this worker's own process are ignored.
37. Value changes are coalesced per element: typing a word is one `set_value` step with
    the final value, read through AX after the user leaves the field or stops. Secure
    fields produce a `secret` parameter with no value. Their value is never read, so a
    notification is the only evidence of an edit and one entry can raise several. Adjacent
    secret edits of the same target compile to one step, and the result reports how many
    were merged in `mergedSecretEdits`. Another step between them keeps both.
38. A value change on an element the user just clicked (a checkbox, a popup) belongs to
    that click; changes elsewhere within 1.5 s become the click's expectation.
39. The demonstration shows a non-activating panel ("Recording your steps in …") with
    Done and Cancel. It never takes focus. Cancel discards everything. The panel and the
    observers go away on Done, Cancel, timeout (default 10 minutes), Stop, Pause,
    turn end or client disconnect.
40. The app quits during the demonstration: it ends with `app_terminated` and the steps
    seen so far are returned unsaved for review.
41. A click whose element has no role or name (custom drawing) is kept as a window-
    relative point marked `fragile`, as in item 5.

## Contract

### API

| Call | What it does |
| --- | --- |
| `cua.workflows.record(name, {description?, keepValues?, overwrite?})` | Starts recording this MCP session's native actions: `js` cells and direct tools alike |
| `cua.workflows.stop({save?, overwrite?})` | Compiles and saves the recording; returns the path, steps, parameters, notes, unverified steps and the file text |
| `cua.workflows.cancel()` | Discards the recording |
| `cua.workflows.run(name, params?, {useCache?, stepTimeoutMs?, fromStep?, saveCache?, summary?})` | Replays without a model and returns the report |
| `cua.workflows.demonstrate(app, name, {timeoutMs?, keepValues?, overwrite?, save?})` | Records the user's own steps in one app until they press Done |
| `cua.workflows.list()`, `get(name)`, `remove(name)`, `status()` | Inventory |
| `macos_workflow {action: record \| stop \| cancel \| status \| list \| get \| run \| delete, …}` | The same for direct-tool clients |

The recorder lives in the MCP server process (`WorkflowWorker` in `src/workflows.ts`), around
the worker connection that both the `js` runtime and the direct tools use, so one recording sees
both. Replay runs where it was called: in the `js` service process (a cell timeout or reset ends
it at the next native call) or in the server for `macos_workflow` (request cancellation ends it
between steps). Neither ever executes the workflow file.

Every action a replay sends carries an activity-timeline `summary` (`docs/features/activity.md`):
the run's `summary`, if given, then the step's own line (the agent's recorded `summary` when it
gave one, else the generated step summary with `{{param}}` placeholders, never typed values).
`macos_workflow` and `macos_teach` take the shared `summary` field like every mutating tool. A
step's report row also carries the worker's `effect` kind for its action; verification stays the
step's expectation, and actions followed by an expectation skip the effect settle (`settleMs: 0`).
The recorder keeps a recorded action's `summary` as the step's `label`, and the typing safeguards
`mode`, `overwrite` and `disableSubstitutions` as its `options`. Actions outside the step kinds
(`macos_move`, context menus, quit) are listed in the notes as not recorded.

### Storage and format

`~/Library/Application Support/macos-computer-use/workflows/<name>.workflow.js`
(`MACOS_COMPUTER_USE_WORKFLOW_DIR` overrides the directory). Directory 0700, files 0600, written
atomically, never through a link. A file is a comment block a person reads (parameters, numbered
steps, each with its expectation, recording notes) followed by `export default {…}`, a JSON object
with `format: "macos-computer-use/workflow@1"`:

```js
// 4. Click button "Save" (#workflow.save) in "Workflow Fixture"
//    expect: static text has value "Saved: {{name}} from {{city}}"
export default {
  "params": { "name": { "description": "Text set in text field \"Name\" …", "default": "Ada Lovelace" } },
  "steps": [ { "id": 4, "do": "click", "app": "dev.novnski.…", "target": {
      "window": { "title": "Workflow Fixture" }, "role": "AXButton", "identifier": "workflow.save",
      "name": "Save", "nameSource": "title", "index": 0,
      "path": [ { "role": "AXGroup", "identifier": "workflow.root", "index": 0 }, … ], "text": "Save" },
    "expect": { "conditions": [ { "kind": "element", "state": "appears",
      "match": { "role": "AXStaticText", "value": "Saved: {{name}} from {{city}}", "exact": true } } ] },
    "cache": { "strategy": "identifier", "indexPath": [0, 1, 0], … } } ]
};
```

Step kinds: `click`, `set_value`, `type_text`, `paste`, `press_key`, `secondary_action`,
`select_text`, `scroll`, `scroll_to`, `menu`, `drag`, `wait`, `launch`, `activate`, `window`.
Strings may contain `{{param}}` templates. `expect.conditions` are the existing wait conditions;
`expect.target` (`{value?, title?}`) is checked on the element the step acted on, as it is found
at replay, so a relabeled control still verifies.

### Resolution order

1. **Cache** (unless `useCache: false`): the element at the cached index path in a window with the
   cached title, accepted only with the same role, subrole, identifier, accessible name and size
   (±2 pt). An OCR cache must find the same text within 8 pt of the cached position.
2. **Identifier** with the recorded role.
3. **Role and accessible name** (title, then AX description, labelling element, placeholder, and
   for static text its value).
4. **Ancestor path**: from the window, one same-role child per level, chosen by a unique
   identifier, else a unique name, else the recorded ordinal.
5. **OCR text** (clicks only): exactly one line, or one run of words, with the visible text.

Each strategy must yield exactly one element of the recorded role in the recorded window; a
strategy with several matches never chooses. If none resolves, the replay waits for the element
to appear (identifier or role and name, `stepTimeoutMs`, default 5 s) with the event-driven waits
and tries again before OCR. A text-only OCR target has no such selector and goes straight to OCR. After acting it waits for every expectation (`mode: all`, exact
matches, the same timeout). The cache is rewritten after a run only if the file is unchanged.

### Report

```json
{ "ok": false, "workflow": "form", "status": "diverged", "completedSteps": 3, "totalSteps": 6,
  "steps": [ { "id": 1, "summary": "Set text field …", "resolution": { "strategy": "identifier", "cache": "hit" }, "verified": true, "ms": 180 } ],
  "stoppedAt": { "id": 4, "index": 3, "summary": "Click button \"Save\" …", "do": "click", "target": { … } },
  "code": "expectation_failed", "message": "…", "expected": [ … ],
  "observed": { "windows": ["Workflow Fixture"], "elements": [ { "role": "AXStaticText", "value": "Error: disk full" } ] },
  "handoff": "Replay stopped at step 4 (…). Observe the app and continue from this step yourself.",
  "unverifiedSteps": [], "cacheUpdates": [ … ], "durationMs": 7400 }
```

Statuses: `completed`, `diverged` (`target_not_found`, `target_ambiguous`, `window_not_found`,
`focus_mismatch`, `expectation_failed`, `wait_timeout`, `action_failed` codes and worker refusals
such as `blocked_by_modal` or `foreground_blocked_by_policy`), `uncertain` (the step's outcome is
unknown: never repeat it), `interrupted` (the user acted on the app or paused computer use),
`needs_user` (a secret step), `cancelled`.

### MCP result shape

`macos_workflow` returns `{ok, data}` or `{ok: false, error: {code, message}}`. The text item in
`content` always carries the whole object as JSON, after a readable report for `run`, because
Claude Code gives the model only `content`; `structuredContent` repeats the object (Codex gives the
model only that when present) unless `MACOS_COMPUTER_USE_STRUCTURED_CONTENT=off`. The js runtime
returns the same objects from `cua.workflows.*` and emits the readable report.

### Demonstrations

`demonstrate()` shows a non-activating panel next to the app's window ("Show me in …", Done and
Cancel) and records, until Done: clicks (element under the pointer, read after the event passes),
field values (one step per field, read through AX when the user moves on or pauses 1.5 s),
selection changes, menu choices (`AXMenuItemSelected` with the full path) and windows. Changes
within 1.5 s after a click become its expectations; a change of the clicked element itself becomes
`expect.target`. It needs no permission beyond Accessibility. AppKit posts no notification for a
plain button press, which is why the mouse-button tap exists; apps that post fewer notifications
record fewer value steps, and a click on a custom-drawn control is kept as a fragile window point.

## Verification

`bun e2e/workflows.ts` (`bun run e2e:workflows`) against `e2e/WorkflowsFixture.swift`, a form
whose layout, labels and identifiers change on command (`relabel`, `reid`, `path`, `ocr`,
`fail`, `missing`, `duplicate`). The suite records through `cua` and through direct tools, checks
the file (0600/0700, no ids, no secret, parameters, templated expectations), replays with new
parameters, with cache hits, after each layout change by the expected strategy, and stops at an
injected expectation failure, a missing target and an ambiguous target. A separate process acts as
the user for the demonstration (AX values and posted clicks, not physical hardware). Results:
`artifacts/workflows-<time>/result.json`, `reports.json` and copies of each compiled workflow.
