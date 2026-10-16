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
- A one-time notice per task names the client, the app and how to stop it. A completion notice
  follows at the end. Both appear in the worker's own non-activating HUD panel.
- While a task is active, the worker holds a power assertion that prevents idle system sleep.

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
