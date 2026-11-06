# Tool loop: Failure modes, written before implementation, part 4 of 4

Part of [Tool loop](tool-loop.md).

e. **A capture racing a sheet or panel failed** (3a7c8361: Notes Edit > Attach File…, then
   `getScreenshot()` answered `observation_changed`; an open panel lists files for seconds). A
   paired read now retries while 1.5 times its last attempt still fits the 8 s budget after the
   wait (it needed 2.5 s left), so a slow tree ends as `observation_changed`, not as a read cut by
   the budget. When a window opened or closed, a window was created, or a sheet's own elements
   differ between the two reads (a sheet or open panel still opening or filling in), it makes up
   to 8 attempts, each after 0.4 s of quiet (up to 3 s) and at least 0.5 s, started within 5 s of
   the read, instead of 3 attempts after 0.25 s of quiet (up to 1 s): a sheet's rows can change
   without any notification (found by the coherence suite's sheet), so quiet alone is not proof.
   A stable sheet and other churn (a title, recycled rows elsewhere) keep the short form. The
   comparison runs only for a read that differs and only when a sheet is in it, so a read that
   does not change pays nothing for it (about 8-27 ms otherwise; review of 56dc0c8). A UI that
   never settles still refuses, after about 5.5 s at most while a sheet keeps changing.
f. **Qt dialogs could not be captured or clicked** (Anaconda 0/4: a08d4ef6, c377a2d0, d2b53cf2).
   From the transcripts: Escape in the background did close the sign-in dialog in two episodes
   (the result said no visible change: Qt reports little), and the tasks then ran out of steps;
   `macos_screenshot {windowId: 50}` of the dialog answered `wrong_window`, and a combo box's
   pop-up list was missing from captures. The window list held only layer-0 windows; Qt puts
   app-modal dialogs at the modal-panel level and pop-ups at the pop-up-menu level, as AppKit
   puts alerts run modally. Windows at those two levels now count as the app's when
   Accessibility lists them as windows (so menus, tooltips and overlays do not): they can be
   captured, observed and clicked inside. `blocked_by_modal` names the dialog's window for
   `macos_screenshot`, and in a Qt app says to look there after Escape. Not automated with Qt:
   the blockers suite checks an AppKit alert run modally (same level), in foreground mode only,
   since a modal session can activate the fixture.
g. **The Dock could not be driven** (1dac89be, 5a6b33d6: remove apps from the Dock). Its
   observation was empty (observe walks windows; the Dock has none), a coordinate click over it
   said a window "moved, resized or opened", and its screenshot `window_not_found`. An app with
   no Accessibility windows is now observed through its own children, menu bar left out, so Dock
   items are elements (`AXDockItem` with AXPress and AXShowMenu); a coordinate refusal over UI
   of the observed app with no window says so and points at its elements, and its screenshot
   says it is system UI and names the display capture. The read-only `macos_dock` tool is
   unchanged; actions on Dock elements go through the ordinary action tools and checks. Pressing a
   Dock item (a left click or AXPress) opens or brings an app to the front, so it needs the user's
   foreground policy like `macos_activate_app` (`foreground_blocked_by_policy` under `never`).
   When allowed, the item's running app is let through by the focus guard and recorded for the
   `when_idle` restore, as an explicit activation is. Its menu (right-click, AXShowMenu) takes no
   focus and is not gated (review of 56dc0c8).
h. **Sliders took text** (2c70d1c2, eac769c0: System Settings' Output volume, `setValue(168,
   "0.5")` → -25200). `set_value` on an `AXSlider` takes a number (checked against its range):
   set as a number when AXValue is settable, else stepped with AXIncrement/AXDecrement (200
   steps at most, keeping the closer of the last two values after crossing), and reports
   `slider {route: value|increment, requested, value, steps}` with the value read back.
   native-actions.md, "Sliders".
i. **Smaller ones.** A captureId with points outside the image (57d79cb5, 7bcb0652) now gives the
   image size, pixels per point, the window's screen frame and, for a point inside the window,
   the pixel it names. The unknown tool names `macos_key` and `macos_key_placeholder` (6372fce1,
   bf14258a) stay the SDK's "Tool … not found": `McpServer` answers before any handler of ours,
   and replacing its `tools/call` handler or patching its private tool table to add a hint would
   break on SDK updates. The skill now says to do each named step in the app, to read back what a
   script created, and that `isFrontmost: false` means the app is not in front (item 74).

### 13. Smoke-1 (main 6f91869; OSWorld and MacArena labs)

a. **A file chooser's Go to Folder sheet in System Settings was refused** (92ee67c9): see 11ab.
b. **A sheet's window could not be captured by its ID** (Automator 258922d0: the blockers report
   named the save sheet's window 234, and `macos_screenshot {windowId: 234}` answered
   `wrong_window`, listing only window 233). A sheet, panel or pop-up has its own window ID but is
   no Accessibility window of the app. An on-screen window the app owns is now capturable by its
   ID; blockers captures its save sheet by the ID the blocker report gives.
c. **Screenshot pixels were clicked as screen points** (Anaconda a08d4ef6: after Escape closed the
   sign-in dialog, `macos_click {x: 112, y: 195}` from the screenshot landed on Finder and was
   refused). The dialog itself was listed (item 69's modal-level windows, `app_dialog` with
   Connect to a Repository, Sign In, Sign Up) and Escape, which the refusal already suggests,
   closed it. A point refused outside the app now says which screen point it is as pixels of the
   session's last screenshot of that app, when that is inside an observed window
   (native-actions).
d. **Automator and Notes** (258922d0, 2c38b942, 881123b1 ran out of steps on the long UI path;
   a1b99040, e4b774ef created notes by script, whose HTML differs from typed text). The skill
   gives the short Automator path for a shell-command workflow and steers Notes creation and
   edits to the window: type the title line, Return, the body, then read it back. 2c38b942's
   `replace_unsupported` was a focused element that was not the script text (the next call
   clicked into it and succeeded); 881123b1's ENOENT was the model's own file read.

### 14. Menu commands and shortcuts without an observation (round 4; written before implementation)

The model passed `observationId: "x"` to `macos_menu` invoke and `macos_press_key` in every round
(round 4: 7b655b3b, ddba99e4 twice, 95575366); each cost a refused call and an observe. A menu
path is explicit and the menu checks it (it exists, it is enabled), and an app's shortcut targets
the app, not an element. With an explicit `app`, both now run without an observation ID (a
placeholder that is no ID counts as none). What the observation guarded, and how it is kept:

1. **A stale menu after a window change.** The command acts on the app's current key window and
   selection, which the agent may not have seen. The worker takes a fresh, bounded observation of
   the app first and runs every check an observed action runs (the user's app rules, which apply to
   the app it names before anything is read; blockers and protected UI, Pause and Stop, the
   foreground policy); the result returns the next observation ID with its
   elements, and its effect says which window changed.
2. **A shortcut into the wrong focused field.** A plain key (Return, Delete, a letter) goes to
   whatever has focus, and Return can press a dialog's default Delete button. Without an
   observation, only a chord that the app's menu bar maps to an enabled item runs, and it runs
   as that menu command, the item the chord matched (an Option alternate shares its primary's
   title; review of e51d009), read again just before the press (still that title and that chord,
   or `menu_changed` and nothing is pressed, never a title lookup; review of f801bc2), pressed
   through Accessibility, never as key events: a focused field or
   web page takes key equivalents before the menu (cmd+backspace in Finder's rename field;
   review of f6158fc), so `durationMs` and foreground delivery do not apply. The result names
   the command (`shortcut.pressedAs`). A chord of more than one keystroke ("cmd+k cmd+t") fits no
   key equivalent, so Electron writes it into the item's title in brackets ("Color Theme [⌘K ⌘T]"
   in VS Code): that chord counts as the item's shortcut, and a menu path names the item without
   it (BENCHMARK item 105). Any other key needs a look at the app that the model saw (BENCHMARK
   item 103; review of 354cadd): an observation, a screenshot's captureId, or an action's next or
   paired observation it was given, never an implicit read (an observation-free command's, also
   one refused before sending). It is refused before sending (`observation_required`) when there
   is none, when the app changed since in ways no result showed (a script ran in it, documents
   were opened in it, something from another app was dropped on it), or when the app's focused
   window is not one that look showed (it opened, moved or changed size); the refusal says to
   look again or to pass that look's observationId to send the key on it as it is. Otherwise the
   look is used as it is while no action followed it (`usedObservation` names it), and after an
   action with a known outcome (item 3) the key runs on a fresh implicit observation (item 4 still
   refuses it after outside input).
3. **A replay after an uncertain result.** Every action uses up its observation, so the agent
   must look again after a result it cannot trust; without one, nothing would stop a second
   "Delete" after a first one failed. An observation-free call is refused on an app whose last
   action ended without a next observation (it failed after sending something, a batch stopped
   or went unconfirmed after a dispatched step, a script's outcome is unknown, a window
   arrangement changed it, or it returned no next observation and showed no confirmed change),
   and on every app after a shortcut ran or may have run (a shortcut can
   change any app; review of e51d009), until this session observes the app again; each session
   has its own worker state, so another session's observation does not count. An action whose
   effect was read from the app after it (`effect.kind` changed) has a known outcome and leaves
   no gate, and the refusal names the gate's cause instead of calling a click that worked a
   failure (smoke-2 258922d0). Looking for a menu item sends the app nothing: a path that names no
   item, an ambiguous, protected, disabled or submenu item, or an unreadable menu bar is refused
   before anything is pressed and leaves the gate as it was (BENCHMARK item 104).
4. **External input in between.** The implicit observation never acknowledges the user's own
   input, so a pending intervention still refuses with `user_intervention_requires_observation`.
   It reads Accessibility only: no window capture stream and no recording indicator.
5. Element- and coordinate-targeted actions and typing still need an observation: their targets
   come from what the agent saw. Batch steps keep the batch's observation.

Trade-off: the agent can run a command on a window it has not looked at; the menu (or its key
equivalent) decides what that means, as it does for a person at the keyboard, and the result
shows what changed. Cost: one bounded observation per observation-free call.

### 15. An action's own screenshot (round 4; written before implementation)

18 of round 4's first 35 step-limit failures spent three or more steps on "act, then screenshot
or observe" (88 steps; e9b2a963 Keynote, 99666500 Pages). `macos_click`, `macos_type_text`,
`macos_press_key`, `macos_scroll`, `macos_drag` and `macos_menu` invoke now take
`includeScreenshot: true`: after the action and its effect check, the result carries the window
image paired with the next observation, as `macos_observe {includeScreenshot}` and a batch's
`finalCapture` already do. Off by default, so only a caller who asks pays for the image.

1. **An image taken before the UI settled.** The capture runs after the effect check's settle
   (`settleMs`, `expect`), and it is the same paired read as `macos_observe`: the tree is read
   around the capture and a change between them retries or fails (`observation_changed`), so
   the image and the observation describe one state.
2. **A capture racing the next action.** The capture is part of the action's reply, so the
   session's next action cannot start before it; it runs after a foreground lease ended, on the
   window as the user's app left it in front (a window capture shows a covered window).
3. **Protected UI in the image.** The capture applies every rule a screenshot applies: protected
   windows are never captured (`security_dialog_protected`), secure fields and excluded apps are
   redacted, and Screen Recording consent is respected.
4. **A capture that fails must not turn the action into an error.** The action was dispatched;
   an error would invite a replay. A failed capture leaves the action's own result and next
   observation, and says why under `screenshot.error`. An action that brings back no next
   observation of its own (a `captureId` click, a late answer) still gets the capture: the paired
   read is the look the agent would take next, so it also lifts the observation-free gate
   (section 14, item 3). An action that fails gets none.
5. **One ID, one meaning.** The paired observation replaces the action's next observation, with
   its own element list, so every listed element is usable with its ID. The action's new
   elements come first: a sheet or dialog it opened is last in tree order, after the window's
   rows, and the list shows 40 (`elementsShown`/`elementsTotal` and "observe for the rest" when
   it is cut). Element IDs are as from `macos_observe`, x/y in screen points (the image line
   says how pixels map), not a `captureId`'s pixel space. The image's own `captureId` works as a
   `macos_screenshot` captureId: an observation of that window for one action in the image's
   pixels (smoke-2 3c1ab04a). The two tokens are one look: an action that sends input with either
   (or with any observation of the app) uses up every observation of the app from before it
   (review of 354cadd). An element destroyed while the paired read reads it (Obsidian
   replaced the button the click pressed; smoke-2 5649b5ef) is left out, and the read pairs once
   its two tree reads agree; only a window that is gone fails it. A capture that failed after its read began replaced the action's
   next observation too: the result then has no observationId (`requiresObservation`) and asks
   for an observe, never a dead ID (review of 4496d9b).
6. **Tokens.** One downscaled image per call that asks (the default image limits); batch steps and
   `finalCapture` are unchanged; the speed gate's budgets apply only to calls without it.

