# Activity timeline, per-session cursors, presence and keep-awake

Recommendations 9 and 10, the presence items of section 4 and keep-awake from section 7 of
[the competitive report](../competitive/README.md):

- Every mutating MCP tool and `cua` action takes an optional `summary`, a short user-facing line
  such as "Sends the drafted reply to Alex", like Claude's `action_summary`.
- The worker keeps a local, metadata-only timeline of actions. The menu-bar item opens a
  Timeline window, and the read-only `macos_activity` tool returns the calling session's own
  entries.
- Each session draws its own agent cursor, with its own color and a label naming the client.
  Several cursors can be on screen at once, and each idles with a "thinking" motion between
  actions.
- Optional, off by default: a one-time notice per task names the client, the app and how to stop
  it, and a completion notice follows at the end. Both appear in the worker's own
  non-activating HUD panel. The user decided the menu-bar icon already shows activity.
- While a task is active, the worker holds a power assertion that prevents idle system sleep.
- None of this delays an action: the action thread only reads a few values and enqueues work
  that runs after the reply (see "Action-path cost").

## Failure modes, written before implementation

### Timeline content and privacy

1. **Secret content on disk.** Typed text, `set_value` text, pasted text, key names (keys pressed
   one by one can spell a password), clipboard contents, field values, element titles, error
   messages that echo input (`select_text` "not found: …") and effect summaries that quote
   element labels must never reach the store. Entries are built from an allowlist of metadata
   fields. Errors keep their code, never their message, and effects keep only their kind.
2. **Secrets in the caller's summary.** The summary is text the agent writes for the user, and
   the worker cannot recognise a secret in it. The worker bounds it to 200 characters and strips
   control characters. The schema description tells agents never to include typed text or
   secrets.
3. **Screenshots by default.** No image is stored unless the user turns on thumbnails from the
   menu. A thumbnail is a low-resolution JPEG (at most 320 px on its long edge) of the exact target
   window only.
4. **Readable by other users.** The directory is created 0700 and every file 0600 with explicit
   modes, whatever the umask. Looser existing modes are tightened when opened. A symbolic link at
   the store path is refused (`O_NOFOLLOW`). The timeline is then disabled and the reason is
   reported. Actions continue.
5. **Unwritable store** (disk full, permissions, link refusal). Recording must never fail or
   delay an action. The error is kept once in `macos_feedback.activity.storageError`, and writes
   are not retried in a loop.
6. **Torn or corrupt lines** (a crash mid-append, a manual edit). Unparseable lines are skipped
   and counted. The next rewrite drops them.
7. **Unbounded growth.** Entries are bounded by count (default 5,000) and by age (default 30
   days). The file is rewritten once it holds 10% more entries than the limit, or once its oldest
   entry has expired. Reads never return more than the limit. A thumbnail is deleted with its
   entry, and orphaned thumbnails are removed at load.
8. **Two workers on one store** (the installed worker and a development build). Appends and
   rewrites hold an exclusive `flock`. A reader reloads when the file's inode, size or modification
   time changed since its last read.
9. **Test runs in the user's history.** A worker started with `--activity-dir <path>` stores its
   timeline there. The flag is honored only on a private transport (stdio, or a daemon socket that
   is not the default `control.sock`), so the user's worker cannot be redirected. `e2e/test-worker.ts`
   sets the directory for every suite that imports it.
10. **Agents rewriting history.** No worker method lets a client clear, edit, export or append to
    the timeline outside recording its own calls. `macos_activity` is read-only and
    session-scoped. Clearing and export happen only in the Timeline window.
11. **Other sessions' entries.** `macos_activity` returns only entries whose session equals the
    calling connection's session. Entries from another client, and entries this client wrote
    over an earlier connection, are never returned through it.
12. **The worker as a target.** An agent observing the worker's own Timeline window through
    Accessibility would read every session's history. Resolving the worker's own process as a target
    is refused.

### Recording semantics

13. **What counts as an action.** Every non-passive method is recorded except reads: observe,
    screenshots, OCR, blockers, menu listings, layouts, waits and `get`/`status`/`list` operations.
    Methods that other branches add later are recorded by default, like the menu-bar indicator.
14. **The outcome changes the result.** Recording happens after the outcome is known and cannot
    throw into the action path or change its reply.
15. **Lost identity.** An action consumes its observation, so the app (name, bundle ID, pid) is
    resolved before dispatch.
16. **Unknown outcome.** A worker crash mid-action leaves no entry. A timeout seen only by the MCP
    server is not visible to the worker: the worker records the outcome its own call reached.
17. **Client name.** The MCP server sends the client's `clientInfo` name (bounded to 80
    characters) with each request. Without it, the timeline uses "MCP client". The name is what the
    client claims. It is not authenticated.
18. **A batch.** One request is one entry. After the batch branch merges, a batch records as
    operation `batch`.
19. **Browser actions.** Playwright and tab actions travel through the browser extension, not the
    worker. Only tab claims (`browser_activity`) are recorded, so per-action browser history is
    not covered.

### Timeline window

20. **Focus.** The window opens from the user's menu click and then activates the worker. Only the
    E2E test path opens it behind other windows, without activation (test transport only).
21. **Large history.** A view-based table keeps 5,000 rows responsive, and filters run in memory.
22. **Stale view.** New entries appear while the window is open. Reloads are coalesced.
23. **Clear by mistake.** Clear history asks for confirmation. It deletes the entries and every
    thumbnail, and rewrites the file empty.
24. **Failed export.** The JSON goes to a location the user chooses, written with mode 0600. An
    error appears in the window.

### Per-session cursors

25. **Shared cursor.** Each session gets its own panel, ordered only above its own target window.
    Ending one session's turn hides only that session's cursor.
26. **A window the user cannot see.** Unchanged rule: no cursor for a target window that is not on
    screen (another Space, hidden, minimized).
27. **A covered target.** A timer runs while any cursor is shown. It reads the window list
    (metadata only, no capture) and checks whether a normal-level window of another process sits
    above the target window at the cursor point. If so, the cursor fades out, and it fades back in
    when the target is uncovered.
28. **Indistinct colors.** Active sessions get distinct palette colors. A dark outline keeps any
    color readable. The first session's color may come from the wallpaper, read only from system
    wallpaper paths, so no Files and Folders prompt can appear. Otherwise it is the user's accent
    color.
29. **The label.** The client name is truncated to 24 characters and drawn inside the panel. The
    panel ignores the mouse and never becomes key or main.
30. **Endless animation.** The thinking motion runs only while the session's task is active and its
    cursor is shown. It stops when the cursor hides, so no timer runs without a visible cursor. A
    cursor idle for 30 seconds fades out until the next action.
31. **Reduce Motion.** No path animation (the cursor jumps), no idle motion and no fades.
    Thinking is shown with a static ring. The setting is read on each move and on its change
    notification. E2E simulates it with a launch flag honored only on a private test transport,
    because system settings are not changed.
32. **Stop, pause and Space changes.** All of them hide every cursor, as before.

### Presence notices

33. **Repetition.** A notice appears once per task and app: the first frame of a task on an app
    with a pid. Later frames in the same task stay quiet, and a new task notifies again.
34. **Taking focus.** The HUD is a non-activating, click-through panel that never becomes key or
    main and stays out of window cycling. It appears on the target window's screen, or else on the
    main screen. At most three notices stack, and the oldest is dropped first.
35. **Permission prompts.** Notification Center is not used, so no notification permission is
    requested.
36. **Wrong stop hint.** The notice names a global shortcut only when one is registered. Until the
    abort hotkey branch merges, it says to stop from the menu bar.
37. **Completion.** The notice appears at turn end, and on client disconnect, only when the
    session announced something. It does not appear after Stop, which the user started.
38. **Assistive technology.** VoiceOver announces each notice's text.

### Keep-awake

39. **Asleep mid-task.** `PreventUserIdleSystemSleep` is held while at least one session has an
    active task and computer use is not paused.
40. **Awake forever.** The assertion is released at the last task's end, on Stop, on Pause and
    after 15 minutes without a request in flight or an active wait. The next action takes it
    again. If the worker crashes, powerd drops the assertions of the dead process.
41. **Display sleep.** It is never prevented by default. `keep_awake {display: true}` is honored
    only while the user's menu policy allows it, otherwise it fails with
    `display_awake_not_allowed`. Display sleep prevention is released with the system assertion.
42. **Privacy in `pmset`.** Any local user can read the assertion name, so it is generic
    ("macOS Computer Use: computer-use task active") and never names apps or summaries.
43. **Creation failure.** It is reported in `macos_feedback.keepAwake.error`, and actions proceed.

### Action-path cost (added 2026-10-17, after the user's decision)

44. **Milliseconds on every action.** Activity features must not delay input or the reply.
    - On the action thread: one draft of raw values for the timeline, one cached boolean check
      for notices, a few comparisons for keep-awake, and an enqueued cursor update.
    - After the reply, on a background queue: app naming, timestamp formatting, summary
      cleaning, file writes (batched within about 50 ms) and pruning.
45. **Notices cost nothing when off.** There is no panel, no timer and no per-task bookkeeping;
    `began` returns after reading the cached setting.
46. **Cursor animation blocking input.** Before this change, the glide (12 steps of 8 ms) and the
    80 ms click flash ran synchronously before input was sent. Both now run after the reply, so
    the cursor reaches the target just after the action. The thinking motion is a Core Animation
    layer animation drawn by the render server. Coverage and idle checks run on a background
    timer that exists only while a cursor is shown and reaches the main thread only on a change.
47. **Settings reads.** Settings are cached and checked against the file at most once a second, so
    a changed setting applies within a second.
48. **Lost writes.** A crash can lose the last unflushed batch (at most about 50 ms of entries).
    Earlier entries are already on disk.
49. **Measuring.** `--activity-off` (`MACOS_COMPUTER_USE_ACTIVITY=off`, private transports only)
    turns off the timeline, notices, keep-awake and cursor extras, so `e2e/bench.ts` can compare
    the same build with the features on and off.

## Behavior

### Summaries

`src/activity.ts` defines `summaryInput`, one schema fragment spread into every mutating tool:
`macos_click`, `macos_set_value`, `macos_type_text`, `macos_press_key`, `macos_secondary_action`,
`macos_select_text`, `macos_scroll`, `macos_drag`, `macos_scroll_to`, `macos_menu`,
`macos_start_app`, `macos_activate_app`, `macos_window`, `macos_menu_extras`, `macos_record`,
`macos_agent_desk`, `macos_move`, `macos_context_menu`, `macos_quit_app` and `macos_batch`. Branches
that add tools spread the same fragment. In `cua`, every app action takes `{summary}` in its
options: `click`, `drag`, `scroll`, `typeText`, `pressKey`, `paste`, `selectText`, `hover`,
`contextMenu` and `quit`, plus a new last options argument for `setValue`,
`performSecondaryAction`, `invokeMenu`, `scrollPage` and `activate`. Window methods take it in
their `{windowId}` target, and `record` takes it in its options.

A batch has one summary for the whole batch, not one per step. The user sees a batch as one
action ("Fills in the sign-up form"), and the timeline records one entry per request. The entry
adds `steps` and `stepsCompleted`. A stopped batch is recorded as `error` with its stop code, even
though the worker returns it as a result rather than a thrown failure.

### Timeline store

- Location: `~/Library/Application Support/macos-computer-use/activity/`, holding
  `timeline.jsonl`, `timeline.lock`, `settings.json`, `thumbnails/` and, in E2E only,
  `export.json`.
- `--activity-dir <path>` changes the location on a private transport only.
  `MACOS_COMPUTER_USE_ACTIVITY_DIR` makes the MCP server pass that flag, and
  `e2e/test-worker.ts` sets it for every suite.
- Entry fields: `id`, `time`, `t` (epoch ms), `session`, `client`, `app`, `bundleId`, `pid`,
  `method`, `operation`, `summary`, `outcome` (`ok` or `error`), `error` (code), `effect` (kind),
  `durationMs`, `thumbnail`, and for a batch `steps` and `stepsCompleted`. Nothing else is written.
- The worker records in `ActivityRecorder.run`, which wraps `worker.handle` in
  `WorkerMain.response`. The same layer answers `activity` (`list` and `status`) and
  `keep_awake`, so the method switch in `Worker.dispatch` is unchanged.
- The worker refuses to resolve its own process as a target (`invalid_target`).

### Timeline window and options

The menu-bar item has **Activity Timeline…**; the options below moved to Settings > Activity
(docs/features/interface.md):

- **Show a Notice When a Task Starts** (off by default). The notice position is in
  `settings.json` under `notices.position`: `top-center`, `top-right`, `bottom-center` or
  `bottom-right`. The design session puts both in Settings.
- **Save Window Thumbnails** (off by default). Turning it off deletes the saved thumbnails.
- **Let Agents Keep the Display On** (off by default).

The window has session and app filters, a count, **Export JSON…** (a save panel; it exports the
shown rows) and **Clear History…** (asks for confirmation first). Its footer states the retention
and the directory. A test worker also accepts `activity` operations `open_window`,
`filter_window`, `window_state` and `close_window`. They open the window behind every other
window, without activation. Export then writes `export.json` in the test directory instead of
showing a save panel.

### Cursors

`native/AgentCursors.swift` keeps one panel per session:

- **Color.** The first session's color is derived from a system wallpaper, or else it is the
  accent color. Later sessions take palette colors, and each live cursor holds a distinct color.
- **Label.** A pill shows the client name, truncated to 24 characters.
- **Movement.** After the action's reply, a shown cursor glides to the new point in 0.14 s
  (`lastMove: "glide"`). A cursor that was hidden, or any cursor under Reduce Motion, jumps
  (`"jump"`). The click flash also runs after the reply.
- **Thinking.** Between actions, a breathing ring and a 1.5 pt bob, run as a layer animation by
  the render server (a static ring under Reduce Motion). The animation is removed whenever the
  cursor hides.
- **Coverage.** A background timer runs every 0.5 s, only while a cursor is shown. It checks
  coverage and whether the user raised the target above the cursor (then the cursor is ordered
  back), and it hides a cursor idle for 30 s. It reaches the main thread only when something
  changed.
- **State.** `macos_feedback.cursorVisible` and `cursorWindowId` now describe the calling
  session's cursor. `cursors` lists every cursor: session, label, color, panel window ID, target
  window, visible, alpha, covered, motion, last move and whether the monitor runs.

### Presence

`native/Presence.swift` runs the presence notices. They are off unless the user turns them on;
off, `macos_feedback.presence.enabled` is false and nothing is created.

- **Start notice.** "<client> is using <app> · Stop all computer use in the menu bar", shown for 4 s at the
  chosen position on the display with the pointer.
- **Finish notice.** "<client> finished using <apps>", shown for 2.5 s.
- **Stop hint.** `Presence.stopShortcut` is the hook for the abort-hotkey branch. After both
  branches merge, set it to return `AbortHotkey.shared.symbol` while the hotkey is registered, and
  the hint becomes "⌃⌥⌘. to stop".
- **State.** `macos_feedback.presence` reports the visible and recent notices, the stop hint and
  the announced apps per session.

### Keep-awake

`KeepAwake` holds `PreventUserIdleSystemSleep` named "macOS Computer Use: computer-use task
active" while any task is active and computer use is not paused.

- It is taken once per task: between task changes, `update` costs a few comparisons and never
  reads settings.
- The assertion is released when the last task ends, on Stop or Pause, and after 15 minutes
  without a request or an active wait. The idle limit is
  `MACOS_COMPUTER_USE_E2E_KEEP_AWAKE_IDLE_S` in E2E.
- `cua.keepDisplayAwake(true)` (worker `keep_awake {display: true}`) also holds
  `PreventUserIdleDisplaySleep` for the session's task, but only while the menu policy allows it.
  Otherwise it fails with `display_awake_not_allowed`.
- `macos_feedback.keepAwake` reports the state.

## Verification

Run `bun e2e/activity.ts` (`bun run e2e:activity`) after `bun run build`, under the shared E2E
lock. It is background only and uses only real processes:

- two MCP clients, "Activity Agent A" and "Activity Agent B", each running this checkout's server
- the staged test worker on a private daemon socket, with its own activity directory and a 6 s
  keep-awake idle limit
- a two-window fixture (`dev.novnski.macos-computer-use.fixture.activity`)
- `pmset -g assertions`
- the on-screen window list (metadata only)
- an Accessibility helper for the Timeline window (`e2e/TimelineAX.swift`)
- a stdio worker with a simulated Reduce Motion setting

It checks:

- **Schemas.** `macos_activity` is read-only, and every mutating tool has `summary`.
- **Two sessions, two cursors.** Both are visible. Each panel is the worker's window, in front of
  its own fixture window in the window list. Colors differ, and the labels name the clients. The
  thinking state shows between actions, and a shown cursor glides to its next target after the
  action.
- **Presence (opted in).** Each session gets one start notice with the exact text. The notices are
  non-activating, click-through and on screen. There is no repeat within a task. The notices
  close on their own and leave the window list. A completion notice follows `turn_ended`, and a
  new task notifies again.
- **Coverage.** The fixture orders a window over the target: the cursor fades to alpha 0 and
  returns when the cover goes. In the first run, before the fixture brought its windows forward,
  the user's own windows covered the fixture. Both cursors then reported `covered: true` and
  alpha 0, which is the same rule applied to real windows.
- **Timeline.** Each entry has the expected fields, failures record codes only, and no entry
  contains a text, key or value field. `cua` summaries land in the same session.
  - A random canary is set (`macos_set_value`), typed (`macos_type_text`) and set again through `cua`. A second canary is the subject of a
    failing `select_text`. Neither appears in any byte of any file in the store or the export.
  - Expired seed entries, a torn line and an orphan thumbnail are pruned.
  - Modes are 0700 for directories and 0600 for files.
- **Scoping.** `macos_activity` returns only the caller's entries, never another session's or the
  seed session's.
- **Thumbnails.** With thumbnails on, a JPEG of at most 320 px with mode 0600 is saved, and
  `macos_activity` names it. Turning thumbnails off deletes them.
- **Keep-awake.**
  - `PreventUserIdleSystemSleep` from the worker pid is held during the task, with no display
    assertion.
  - The display request is refused without the policy and held with it.
  - The assertion survives one session's turn end while another session is active, and is gone
    after both end.
  - The idle limit releases it, and the next action takes it again.
  - After SIGKILL, powerd drops the dead worker's assertion.
  - Stop releases it. This check runs only in foreground runs, because it opens the status-item
    menu.
- **Timeline window.** It opens behind other windows without becoming key. The Accessibility count
  matches the store, also when filtered by session. Export writes the shown rows with mode 0600.
  Clear History, after its confirmation sheet, empties the file, the window and `macos_activity`.
  The frontmost app is unchanged, and agents have no clear operation.
- **Retention.** With `maxEntries` 20, 25 actions leave at most 22 lines on disk, and reads return
  steps 5 to 24.
- **Reduce Motion.** The cursor jumps and shows the static thinking ring.
- **Notices off by default.** A worker with default settings shows no notice and keeps no
  presence state. The main phase opts in through `settings.json`, which is the file the menu
  toggle writes.
- **Linked store.** A symbolic link at the store path is refused and reported, while the action
  still succeeds and nothing is written through the link.
- **Focus.** No test app takes the foreground.

Results go to `artifacts/activity-<time>/result.json`, with the redacted steps, the window list,
the cursors, the `pmset` evidence, a saved thumbnail and the store itself.

Not verified on this Mac:

- **Status-item menu actions.** The menu items (Activity Timeline…, Activity Options), Stop and
  Pause need the status-item menu, which receives the user's input while open. They run only with
  `MACOS_COMPUTER_USE_E2E_FOREGROUND=1`, and only Stop is automated there. The settings file the
  toggles write is exercised directly.
- **The save panel.** The user's Export uses a save panel; the test path writes `export.json`.
- **Wallpaper color.** This Mac's wallpaper is the grey downloaded "Pro Black", so the first
  cursor uses the accent color.
- **Not covered by E2E:**
  - the 30 s cursor idle hide
  - VoiceOver announcements
  - notice placement on several displays (one display was connected)
  - two workers sharing one store
  - the 15-minute production idle limit (E2E uses 6 s)
- **Consent and batch.** Interplay with the consent and batch branches is untested until they
  merge (see the hand-over notes).
