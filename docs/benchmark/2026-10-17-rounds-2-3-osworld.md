# Benchmark 2026-10-17 bug log: rounds 2–3 and OSWorld

### Found in round 3 (main 38fee2c)

55. **Calendar and Reminders scripts are denied without a prompt (-1743).** The Scripts helper
    (`dev.novnski.macos-computer-use.scripts`, background-only) declares only
    `NSAppleEventsUsageDescription`, so macOS denies its Calendar and Reminders access silently;
    all three Calendar tasks and the Reminders task failed. Status: fixed on branch
    `claude/benchmark-fixes-r3-e9ee94` (item 63). The source images now also hold the helper's Calendars, Reminders, Contacts,
    Photos, media and folder grants and Automation of the scripted apps, written offline like
    the SSH grants (from round 4).
56. **The model skips a step the task names and does not read back its result.** It worked out an
    average by hand although the task said to use the Calculator, and it created a Notes title by
    script without opening the note (Notes rewrote the HTML). Status: the eval prompt says it
    plainly from round 4; SKILL.md has the lines (item 74).

### OSWorld port (2026-10-18)

57. **The OSWorld port never ran.** MacArena's third suite (221 tasks) sets up and grades with
    upstream Python (`SetupController`, getters, metrics), which the runner could not run, so
    rounds 1 to 3 covered only MacArena and the macOSWorld port. Fixed on branch
    `claude/elastic-goodall-b3546c`: `run --suite osworld-port` runs upstream's own setup and
    `DesktopEnv.evaluate` on the host and replays their requests for upstream's guest server
    over the episode's SSH into that server's own code (docs/features/evaluation.md, "OSWorld
    port"). 220 of 221 tasks run. In guests with no agent, 41 tasks covering Chrome, GIMP,
    LibreOffice, OS and multi-app combinations ran every setup and grader. Three real episodes
    (Chrome, OS, Calc) were graded by the upstream grader: 2 passed, and the Calc task hit the
    step limit.
58. **An OSWorld-port grader passes with no agent.** `chrome/7b6c7e24` asks to delete Amazon's
    tracking data. Its getter reads Chrome's default profile while the task's Chrome runs with
    `--user-data-dir=~/user-data-dir`, so it never sees the cookies and an untouched guest
    scores 1. Status: skipped (`eval/osworld/unsupported.json`), not counted as a free pass.
59. **Chrome in the OSWorld image updates itself during an episode.** GoogleUpdater runs when
    Chrome starts; one no-agent episode's Chrome went from 139 to 155 when it was relaunched.
    Episodes can therefore meet different Chrome versions. Status: fixed in `7df15fa`:
    `prepare-base` removes Google's updater from the bases, so Chrome stays at the image's
    139.0.7258.155 from round 4.

### Found in round 3 (main 38fee2c), continued

Product issues from round 3's transcripts (runs A `macarena-run-2026-10-17T22-45-12-572Z`, B
`…22-45-31-299Z`, C `macarena-run-2026-10-18T00-06-42-532Z`). All fixed on branch
`claude/benchmark-fixes-r3-e9ee94`, not yet verified by the orchestrator's gate; details and E2E
checks are in docs/features/tool-loop.md, section 12, unless noted.

60. **A refusal that sent nothing used up its observation** (`stale_observation`, 14 calls in 11
    failed tasks; 92ee67c9 `shortcut_requires_foreground`, 2c38b942 `replace_unsupported`,
    efd1a2f9). A refusal whose message says nothing was sent (typed, pressed) now leaves the
    observation valid. Suite: batch ("a refusal that sent nothing keeps its observation").
61. **Stale IDs were explained wrongly or not at all** (258922d0 and efd1a2f9: a captureId's
    successful click called "failed (error)"; 305d182d: a captureId replaced by another action's
    next observation; 881123b1: a batch capture step's ID; 1dac89be: a display captureId). Every
    retired ID now says what used or replaced it and which ID to use; a batch leaves a replaced
    capture step's ID out of its result. Suite: batch ("stale IDs name what replaced them", the
    9-step batch).
62. **`macos_activate_app` left the app behind and said `dispatched`** (1d90419a graded not
    frontmost; 4fb31f99, 12c3de99, a1b99040). It now waits for a launch, falls back to
    Accessibility's frontmost attribute and the window server, answers `status: "frontmost"`
    only once the app stayed in front, else `activation_unconfirmed`; the focus guard keeps the
    agent's chosen app (focus-guard.md, item 15). Suite: agent-desk guard, foreground mode only
    (it takes the user's focus).
63. **Scripts helper usage descriptions** (item 55; automation_permission_required in 9 tasks).
    The helper declares Calendars (with full access), Reminders (with full access), Contacts,
    Photos and Apple Music usage descriptions; a -1743 from those apps after the Automation check
    passed answers `privacy_permission_required` with the permission to grant
    (structured-actions.md, item 32). Suite: structured-actions (the plist keys; the mapping needs
    one of those apps refusing, checked in guests only).
64. **The target check refused Finder's `application file`** (5457a409, 71479950). `application`
    followed by file(s), process(es), support or responses is not an application reference
    (structured-actions.md, item 34). Suite: structured-actions.
65. **`path to` was refused** (dcd13aac). Read-only Standard Additions (`path to`, `current date`,
    `random number`, `time to GMT`, `offset`, `ASCII character`/`number`, `round`) are answered
    by the runner, also inside a tell block (structured-actions.md, item 33). Suite:
    structured-actions.
66. **A script timeout left "The Scripts helper ended without a reply"** (b54a5de1; 670cda14).
    Cause: the helper's timer and the script could reply at once, and the loser exited before the
    reply was written. Fixed with a lock held for the write; a missing reply at the timeout is
    `script_timeout`; a timeout with `entire contents` names Node's fs, as the skill does
    (structured-actions.md, item 35). Finder itself stays busy after such a script; that is
    Finder. Suite: structured-actions.
67. **AXPress -25204 after a press that worked** (8887a199 batch failed; 2131d094 -25205; 9e632e2e
    -25200). A late press is dispatched but unconfirmed: a next observation when the app answers
    again (the dialog it opened listed), a batch `status: "unconfirmed"` that stops and keeps its
    final capture; -25205 is treated like -25200. Suite: batch ("a press that opens a dialog and
    answers late", fixture button "Dialog press").
68. **A capture racing a panel failed** (3a7c8361). A paired read retries whenever an attempt
    fits the budget and waits up to 3 s for a sheet, panel or window to settle. Suite: coherence
    (a fixture sheet filling in for 3.5 s).
69. **Qt dialogs could not be dismissed** (Anaconda 0/4: a08d4ef6, c377a2d0, d2b53cf2; item 46).
    From the transcripts: background Escape did close the sign-in dialog twice (the result said
    no change), and the dialog's window and a combo box's pop-up could not be captured
    (`wrong_window`): the window list held layer 0 only. Windows at the modal-panel and pop-up
    levels that Accessibility lists now count as the app's; `blocked_by_modal` names the
    dialog's window and, in a Qt app, says to look there after Escape. Suite: blockers (an AppKit
    alert run modally, foreground mode); no Qt app runs on the host, so round 4 shows the Qt
    case. Automatic foreground delivery was not added: Escape already reaches the dialog.
70. **The Dock could not be driven** (1dac89be, 5a6b33d6). Apps without Accessibility windows are
    observed through their own children, so Dock items are elements with AXPress and AXShowMenu;
    coordinate and screenshot refusals over the Dock say it has no window and point at its
    elements (system-ui.md). Pressing a Dock item needs the user's foreground policy (review of
    56dc0c8). Suite: system-ui (read-only observe and refusals; nothing pressed). Open: an item of
    a Dock item's menu (AXShowMenu, then Open or New Window) can still bring an app to the front
    under the `never` policy; only the Dock item press itself is gated.
71. **Slider values could not be set** (2c70d1c2, eac769c0). A slider takes a number; when AXValue
    is not settable it steps with AXIncrement/AXDecrement and reports the value read back
    (native-actions.md, section 10). Suite: batch (a fixture slider whose value is not settable).
72. **A captureId with screen points** (57d79cb5, 7bcb0652). The refusal gives the image size,
    pixels per point, the window's frame and the pixel a screen point names. Suite: batch.
73. **Unknown tool names** (`macos_key` 6372fce1, `macos_key_placeholder` bf14258a). Unchanged:
    the MCP SDK answers before any of our handlers, and a hint would need replacing its
    `tools/call` handler or patching a private table (tool-loop.md, 12i).
74. **SKILL.md** (item 56): do each named step in the app itself (899e5b70), open and read back
    what a script created (12c3de99, a1b99040, e4b774ef), `isFrontmost: false` means not in
    front, no `entire contents` walks, and the new codes (`privacy_permission_required`,
    `activation_unconfirmed`, batch `unconfirmed`).

### Found in the lab smoke rounds (smoke-0 on a8d9e98/d51089d, smoke-1 on 6f91869)

75. **A kill-switch VPN blocked every guest** (infrastructure). NordLayer's `includeAllNetworks`
    drops vmnet's bridge; rounds waited up to four hours. Fixed: lab VMs on gvproxy's userspace
    network (docs/features/evaluation.md, "Lab VMs").
76. **Two labs shared one MAC** (infrastructure, smoke-1). Tart reassigned the second VM's MAC,
    its guest missed gvproxy's static lease and SSH never connected. Fixed in `608494f`: a MAC per
    VM and a gvproxy config whose lease is the VM's own MAC.
77. **The soft reset missed apps in Utilities folders** (infrastructure, smoke-0, efd1a2f9): a
    Screenshot toolbar and alert from the previous task. Fixed in `c423592`.
78. **The labs lacked the Scripts helper's grants** (infrastructure, smoke-1, eac769c0, 92ee67c9:
    `automation_prompt_pending` for System Events). The labs were cloned from bases made before
    item 55's offline grants; `ops/grant-scripts-helper.sh` wrote them into the stopped lab disks
    and their golden copies.
79. **`macos_activate_app` only half-activates** (product, smoke-1, 1d90419a; likely 4fb31f99 and
    8887a199). It answers `status: "frontmost"`, and `lsappinfo` and NSWorkspace agree, but System
    Events' frontmost process (what graders read) stays the previous app. Open, parked
    (claude/activation-front; docs/features/tool-loop.md, 12c). What the OSWorld lab (macOS
    15.6.1) showed:
    - Trigger: the front app quits (the task setup kills it) or the session has just logged in.
      GetFrontProcess, CPSGetFrontProcess, `_SLPSGetFrontProcess` and NSWorkspace then name
      loginwindow (pid 155) on an unlocked screen, and System Events has no frontmost process
      (-1719). An activation the worker makes from there leaves System Events on Finder, and later
      worker activations stay stuck. From a state where an app is really active (`open -a
      Finder` over SSH first, or an app already running in the background), `activate` and a
      spawned `open -a` both move System Events.
    - Reads correct in the stuck state: NSWorkspace, `lsappinfo front`, the Process Manager and
      SkyLight front process, the system-wide focused application, the frontmost on-screen
      window, the activated app's own AXFrontmost (NSApp.isActive), and the keyboard: ⌘W sent as
      session-tap key events closed System Information's window while System Events said Finder.
      Users are not affected; graders that read System Events are.
    - Not moved by: `activate`, setting AXFrontmost, `_SLPSSetFrontProcessWithOptions` with the
      app's window, NSWorkspace.openApplication, `/usr/bin/open -a` spawned by the worker, one
      real HID click on the app's title bar, restarting System Events, and System Events' own
      `set frontmost of process … to true`. Activating Finder through the worker first did not
      clear it; `open -a Finder` over SSH cleared it once (E11) but not in two later tries by the
      orchestrator, nor did `tell application "Finder" to activate`.
    - Fixed alongside: confirmation by the app's own AXFrontmost (window server, then focused app
      as fallbacks), the AX global-timeout leak (system-wide element, since 32a30a6), LaunchServices'
      open last (no reopen event for windowless apps), and loginwindow, the screen saver and
      security UI are never brought forward (the lab locked during the experiments).
80. **Item 53 is still open** (product, 92ee67c9): typing into the Login Items "+" file chooser is
    refused as `security_dialog_protected`. Sent to the fixer.
81. **Automator 0/3 and Anaconda 0/2 in smoke-1** (product and model): tool friction in the
    transcripts (blocked_by_modal, wrong_window, replace_unsupported) and the Qt sign-in dialog.
    Sent to the fixer.
82. **Notes made by script fail graders** (skill, a1b99040, e4b774ef): graders expect the HTML
    Notes writes for typed text. Sent to the fixer as a SKILL.md change.
