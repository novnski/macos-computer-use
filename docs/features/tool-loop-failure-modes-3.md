# Tool loop: Failure modes, written before implementation, part 3 of 4

Part of [Tool loop](tool-loop.md).

ab. **A file chooser in System Settings was refused as a permission decision** (round 2,
   92ee67c9: Login Items' "+" open panel answered `security_dialog_protected`). Every System
   Settings sheet was protected. A sheet that is an open or save panel (window identifier exactly
   "open-panel" or "save-panel", or a view hosted by the open-and-save panel service, read within
   60 elements; no other "-panel", review of 1eea602) is
   now ordinary UI; app blockers report `filePanel: true`. Risk: a file chooser that adds an app
   to a Privacy & Security list. macOS asks for the user's password or Touch ID before such a
   change, and that prompt (SecurityAgent) stays protected.
   Smoke-1 on 6f91869 (92ee67c9 again): the chooser passed, but ⌘⇧G opened its Go to Folder
   sheet, which counted as a System Settings sheet, so typing the path and Escape were refused.
   A sheet attached to a chooser (its AX parent), or drawn inside a chooser's frame, is part of
   the chooser too only when it has the Go to Folder sheet's shape, an allow-list (review of
   1eea602: a wording deny-list let a restart notice, a password prompt, other languages and
   image-only prompts through): exactly one text input and no secure one, and the list of
   folders; the whole sheet read (a summary cut by its budget fails); every view of another
   process the open and save panel service's. Measured on macOS 27 (blockers on main ec34d9a):
   the sheet has the field, one folder list, one untitled control and no titled button, no
   default or cancel button, and no panel-service view even though its chooser has one; it is
   attached to the chooser (its AX parent). So either an attached sheet with no titled button and
   at most one untitled control (untitled and pop-up buttons count), or an older sheet's Go and
   Cancel (a default and a cancel button among at most three) when the
   panel service draws it, since a code entry with OK and Cancel has that shape too (review of
   fc721cf). Its folder list and any other content view are read too, within the same budget,
   for the signals that fail it: a secure field, any button, permission text or another
   process's view (that text is file names, read only for the veto and never reported; review
   of e0e7257). Permission wording still vetoes it (review of d59fbd7); everything else stays
   protected. The
   chooser itself is identified by its panel-service content, not geometry, and the test runs on
   all of the app's sheets first, because the Go to Folder sheet can be listed before the
   chooser. System Settings sheets above another app get
   the same exception. blockers covers it with an open panel shown as a sheet in a fixture that
   counts as System Settings for one client (`MACOS_COMPUTER_USE_EXTRA_SETTINGS_BUNDLE_IDS`,
   which can only add protection): the chooser and its Go to Folder sheet are file panels and
   take typing; a permission-worded sheet, a restart notice without permission words (Later /
   Quit & Reopen), a sheet with a secure field and a plain code entry with OK and Cancel as its
   default and cancel buttons, each drawn inside the chooser (on the
   fixture's second window, moved over the main one), stay protected and their buttons are
   refused; a sheet attached to the open panel itself with a native field above a scroll area
   that holds a secure field and Allow / Deny stays protected; and the fixture's ordinary sheet stays `security_dialog_protected`.
ac. **`js` coordinates were refused after changes that move nothing** (round 2, Automator
   2c38b942: `app.activate()` then a click from the screenshot answered "The app state changed
   since the screenshot"). Until the app gets input through `cua` after a screenshot, its
   coordinates now need only the same layout (windows with their frames, each element's role and
   frame), so activation, focus and text that updates by itself pass. After input the whole
   state must match as before, so a second click from the same image after the first changed a
   value is still refused.
ad. **A paired read failed while the UI was still settling** (round 2, System Settings
   385645e8: a sidebar click, 1.5 s, then `getScreenshot()` answered `observation_changed` twice;
   Automator 89d5a9b2). The read now waits for accessibility to be quiet for 250 ms (at most
   1 s) and reads again, three attempts at most and only with more than 2.5 s of its 8 s budget
   left; input from anyone else never retries, and every check still applies. `captureAttempts`
   says how many it took. The `js` results of 385645e8 were flagged correctly: `cua.getApp`
   printed the state, then `getScreenshot()` threw. A UI that never stops changing still
   refuses, now after up to about 3 s.
ae. **A batch stopped on a field that only changed width** (round 2, Chrome beec16eb: the address
   field went from 739 to 642 pt wide, same corner: `stale_target` "moved"). A target with the
   same role and title whose top-left corner stayed within 1 pt is now accepted; a step clicks
   its current center. A target whose corner moved still stops the batch.
af. **`open` refused a web page for a browser and a Settings link** (round 2, beec16eb and
   92ee67c9). `macos_start_app`'s `open` now passes http and https URLs to an app registered to
   open them (a browser), as typing them into its address bar, and `x-apple.systempreferences:`
   links to System Settings only. Other URLs, and these in other apps, are refused as `open[i]`.
ag. **Two smaller ones.** A script whose Apple event macOS refused after the up-front check passed
   (round 2, Calendar 1de17bab: "Not authorized to send Apple events", -1743) failed as
   `script_error`; the Scripts helper now answers `automation_permission_required` with the same
   remedy, from the refused send or from the script error's number. A menu path segment matching
   two items with one title (Keynote's "New…" and its Option alternate, 3b6fddf4) takes the one
   without Option, else the only enabled one, instead of `ambiguous_menu_item`. The skill now says
   to copy text from its source rather than retype it (a8d64db5) and to check a task's output
   once before saying it is done (2c38b942).
ah. **`cua.runScript` on an app that was not running failed** (round 2, `js:app_not_running` in 7
   tasks: Calendar, Reminders, Contacts, System Events). `cua.getApp` already started such an
   app; `runScript` now does the same: on `app_not_running` it starts the app in the background
   once (`start_app`) and runs the script, which reached nothing the first time. App names that
   the folder search misses ("System Events" lives in /System/Library/CoreServices) resolve
   through Launch Services' name lookup, never to protected system UI.
ai. **A refused AXPress said only "observe again"** (round 2, Contacts 9e632e2e: AXPress on two
   fields answered -25200). The refusal now says the app refused it (so it most likely did not
   happen) and names the element's center for a coordinate click after observing again.

### 12. Round 3 (main 38fee2c; docs/BENCHMARK-2026-10-17.md, items 60 to 74)

a. **A refusal that sent nothing used up its observation** (`stale_observation` was the top
   error: 14 calls in 11 failed tasks). `act()` removes the observation before it dispatches, so
   a refusal raised on the way (92ee67c9: `press_key` `shortcut_requires_foreground`, "Nothing
   was sent"; 2c38b942: `type_text` `replace_unsupported`, "Nothing was typed") left the model
   with a spent ID. A refusal raised before any input was dispatched now puts the observation
   back. Such refusals are marked where they are raised (`refuse(…)`, `Failure.sentNothing`), not
   recognized from their text: the review of 56dc0c8 found two messages saying nothing was sent
   after input that could still apply (an Accessibility insert the app accepted without showing
   it, a slider value set that did not read back), which now say it may still apply and use up
   the observation. Not restored either: a newer observation of the app made meanwhile, and any
   action that failed after it began (never replay after an uncertain result).
b. **A stale ID's refusal said the wrong thing or nothing.** A captureId used twice (258922d0,
   efd1a2f9) answered "That action failed (error)" although the first click had succeeded; a
   captureId sent after another action's successor replaced it (305d182d), a batch capture step's
   ID (881123b1) and a display screenshot's captureId (1dac89be) got the generic "expired,
   consumed, or belongs to another session". Every way an ID stops working is now remembered
   (10 minutes, 256 IDs): used by an action (with its successor, its error, or why it returned
   none: a captureId authorizes one action; a late press), used by a batch (with the batch's
   observationId), replaced by a newer observation of the app (with its ID), a batch capture
   replaced by a later one, a display capture (never an observation), dropped by
   `macos_activate_app`, expired. A batch leaves a replaced capture step's `observationId` out of
   its result (the step keeps `observationValid: false`), so only the batch's own ID is there to
   use. An ID never seen says so and where IDs come from.
c. **`macos_activate_app` did not bring the app forward and said `dispatched`** (1d90419a: System
   Information started and activated in one turn, graded not frontmost; Notes and Preview
   `isFrontmost: false`). `NSRunningApplication.activate` returns at once; macOS 14+ may ignore
   it for a background caller, an app still launching drops it, and `isFrontmost` was read
   before anything happened. It now waits for the launch to finish (5 s), activates, then sets
   Accessibility's `AXFrontmost`, then asks the window server (`FrontProcess`, the focus guard's
   own last resort), and requires the app to stay in front 300 ms: `status: "frontmost"`,
   `isFrontmost: true`, `activation {method, ms}`. Otherwise `activation_unconfirmed` names the
   app in front (the app may still come forward, so it says to check before one more try). The
   focus guard keeps a confirmed activation's app for that session: its own activations are not
   reverted for 10 minutes, until any other app comes to the front, the session ends or the agent
   activates another; an unconfirmed activation grants only the usual 3 s (focus-guard.md, item
   15). Pending reverts of the app's launch-time self-activation are dropped from the result
   (4fb31f99 read them as a failed activation).
   Cost: up to about 2.8 s on a refused activation; a confirmed one waits 300 ms longer than
   before.

   Smoke-1 on 6f91869 (OSWorld lab, Safari in front): `activate` answered `frontmost` in about
   400 ms, but NSWorkspace and `lsappinfo front` named System Information while System Events,
   which graders read (`window 1 of the frontmost process`), still named Safari (1d90419a,
   likely 4fb31f99 and 8887a199). The confirmation read NSWorkspace alone. In front now means
   NSWorkspace names the app and the app answers Accessibility's `AXFrontmost` (its
   `NSApp.isActive`) with true; the window server's front process (`_SLPSGetFrontProcess`, as
   yabai reads it), then the system-wide focused application, stand in when that read fails,
   and with no answer at all NSWorkspace decides (`native/FrontApp.swift`). Every activation
   (macos_activate_app within 4.5 s, the foreground lease and giving an app back) tries
   `activate`, `AXFrontmost` and the window server (now given the app's front window), each
   confirmed that way, and LaunchServices' open with `activates` last: it also sends a running
   app the reopen event, and a windowless TextEdit, Preview or iWork app then shows an Open
   panel, a new document or the template chooser. The login window, the screen saver and
   security UI are never brought forward, also not by the focus guard's revert: the lab locked
   during these experiments, and loginwindow is the front app while the screen is locked.
   `activation_unconfirmed` reports each view (`details.frontmost`). The same check guards
   foreground keys, the focus guard's revert and `when_idle`'s turn-end restore.

   What the OSWorld lab (macOS 15.6.1) showed on f0253e5 with this build: after `activate`,
   NSWorkspace, `lsappinfo front`, `GetFrontProcess`, `CPSGetFrontProcess`,
   `_SLPSGetFrontProcess`, the system-wide focused application, the frontmost on-screen window
   and System Information's own `AXFrontmost` all named System Information, and System Events
   still said Finder, also after restarting System Events, after `open -a` spawned by the worker,
   and after System Events' own `set frontmost of process "System Information" to true`. From a
   real Finder-in-front state, `open -a` run over SSH did move System Events; from the half state
   it did not. So no read available to the worker shows what System Events reports there, and
   the grader-visible state is not yet fixed on macOS 15.

   The focus query sets a 0.5 s timeout on the system-wide element, which is the worker's
   default for every later AX call without its own, so it restores the default after the query,
   as the coordinate check's hit test now does too (it had left 0.5 s since 32a30a6). No suite
   shows the difference: observe sets a 1 s timeout on the app element, which governs that
   app's elements over the default (a value set the fixture answered after 1.5 s failed with
   -25204 with and without the fix), so the default reaches only apps the session never
   observed. agent-desk guard brings a current-SDK fixture to the front with `open -a` (standing
   in for Safari), checks that it became active, then checks that the activated app reports
   itself active (`NSApp.isActive`) besides `lsappinfo`. The macOS 27 test VM does not
   reproduce the half state: on 6f91869 plain `activate` made the activator active there too.
d. **A press the app answered late was a failure in a batch and gave no next observation**
   (8887a199: Script Editor's Run raised `display dialog`, AXPress answered -25204 after the
   script ran; the batch failed). A late press is now dispatched but unconfirmed everywhere: a
   single action returns a next observation when the app answers the window read after it (the
   dialog it opened is in `elements`), none while the app is still busy (the fixture's 7 s Slow
   press); a batch records the step as dispatched with `lateAction`, runs no later step, keeps
   its final capture, and answers `status: "unconfirmed"` (not an error). -25205 after AXPress
   (Shortcuts 2131d094) gets the -25200 treatment of 11ai: most likely nothing happened. A single
   click then clicks the element's center with the pointer itself (`pressFallback`; Disk Utility,
   smoke-2 878dd2c5), only where that click lands on the element: a non-empty frame whose centre
   is on a display and inside the element's window, an element that is not disabled, and a hit
   test at the centre that finds the element or one of its descendants, not another element over
   it (review of 354cadd). Otherwise, and in an app that clicks at the real pointer (LibreOffice),
   the error stays, with the center for a coordinate click.
