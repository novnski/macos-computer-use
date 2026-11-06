# Tool loop: Failure modes, written before implementation, part 2 of 4

Part of [Tool loop](tool-loop.md).

d. **Tokens.** The screenshot's text does not grow: `captureId` was already there.

### 11. Smaller fixes from the failure digests

a. **Observing an app before starting it** (`app_not_running`, 8 episodes): when the name is an
   installed app, the error says so and names `macos_start_app`.
b. **Safari was `app_not_found` by name** on macOS 15.6.1: it lives in the App cryptex
   (`/System/Volumes/Preboot/Cryptexes/App/System/Applications`), which is now searched;
   bundles are deduplicated by real path, since `/Applications/Safari.app` links there on
   newer systems.
c. **Messages and descriptions named tools the default profile does not publish**, and the model
   called `macos_activate_app` twice ("Tool not found"). Refusals and the core tools'
   descriptions now name a published route (`macos_observe includeBlockers`, `delivery:
   "foreground"`, background delivery, `cua.getLayout()`, `macos_observe text "ocr"`); a hidden
   tool is named only next to its `cua` method. `skills/macos-computer-use/SKILL.md`, which the
   next MacArena round gives the agent, pairs every hidden tool with its `cua` method.
d. **A trailing newline did not submit.** `macos_type_text "example.com\n"` into Safari's
   address field inserted the newline as text. In a one-line field (`AXTextField`,
   `AXComboBox`), a trailing newline is now Return, posted after the text (`submitted:
   "return"`); text areas keep it as text.
e. **Finder file tasks ran out of steps** (macOSWorld 1020ae86, 505021cd: delete the French
   article; make a folder and move two files). The agent opened every file in TextEdit to read
   it, cmd-clicked with the diagnostic `backgroundModifier` because `key` was undocumented, and
   tried to drag files in the background. `macos_click`'s `key` now says it holds modifiers
   (cmd adds to a selection), and the skill gives a one-script Finder recipe (`cua.runScript`:
   make a folder, move, delete to the Trash, the front window's folder URL) plus reading files
   with Node's `fs` in `js`. Finder windows report no `AXDocument`, so the folder comes from
   Finder's own scripting.
f. **Opening a file took most of a task.** QuickTime and VLC episodes (macOSWorld e2a6a1ac,
   bb36c34e) spent their steps in the Open panel: background double-clicks on folders, Go to
   Folder, searching. `macos_start_app {app, open: [paths]}` now opens files or folders in the
   app as Finder would (LaunchServices, not activated, the running instance if there is one),
   and answers `opened`. Failure modes: a relative or missing path opens nothing
   (`invalid_input`, `file_not_found`); an app that does not answer within 15 s is
   `open_timeout`, outcome unknown. Sliders such as a progress bar need no change: a drag whose
   mouse events a slider ignores already sets the slider's value at the end point.
g. **`macos_start_app "Finder"` was `app_not_found`** (macOSWorld 70512134): Finder lives in
   `/System/Library/CoreServices`, outside the folders searched. A running app with that name
   now resolves too, never protected system UI. Not E2E-checked: starting a running Finder can
   open a window on the user's screen.
h. **The screenshot toolbar was reported as a permission prompt** (1ea85063, QuickTime's New
   Screen Recording): every `com.apple.screencaptureui` window counted as `system_permission`.
   Its windows without permission wording now report `system_capture_toolbar` (in blockers and
   refusals). They stay protected, because Record and Capture take the whole screen; the
   refusal says it is the toolbar and to ask the user to choose an option or press Escape.
   Consent prompts and the sharing picker keep `system_permission` when their text asks for
   access. Not E2E-checked: it needs the real toolbar on screen.
i. **Line breaks lost a rich editor's paragraph styles** (macOSWorld 12c3de99, a1b99040: a new
   note's first line was not Notes' Title, so the grader found no `<h1>`). Both routes sent the
   break as text: Accessibility insertion, and the keys route's Unicode key strings. In an AppKit
   text area, text with line breaks is now typed like a person types it: each line as key events,
   each break as the Return key (route `keys_lines`), unless `disableSubstitutions` asks for
   Accessibility insertion. One-line fields keep the trailing-newline rule (d). Not verified in
   Notes: this Mac's Notes holds the user's notes; the orchestrator reproduces it in a guest.
j. **AXPress answered -25204 although it worked** (4 macOSWorld episodes, `accessibility_error`).
   The effect check reads the target with a 0.5 s timeout, and Accessibility keeps the timeout on
   the element reference, so a press the app took longer to handle (a dialog opening) timed out.
   The action now gets 3 s. A press still unanswered then is reported as dispatched with its
   effect and "may or may not have happened" (`lateAction`), without a next observation; batch
   steps still stop on it.
k. **The `js` coordinate refusals named no call.** They now say to take a fresh screenshot with
   `await app.getScreenshot()`, or to target an element index.
l. **Unchanged controls changed their index in `js`** (macOSWorld 957ae859, System Settings):
   SwiftUI rebuilds its accessibility nodes on each read, so `getApp()` followed by
   `click(113)` was refused with "Element changed after the preceding action" though nothing had
   changed. A `cua` action now follows the index when exactly one element of the fresh read is the
   same control (role, title, description, value and frame within 1 pt); otherwise it refuses as
   before. Not E2E-checked: the fixtures keep stable nodes.
m. **Points outside the observation said only that** (5a6b33d6, clicks on the Dock from another
   app's observation). `outside_app_window` now names the app under that point and says to
   observe it, or says that the app's own window moved, resized or opened since. The owner comes
   from Accessibility's hit test, which follows where input goes; window bounds do not (the Dock
   owns large transparent windows, so a bounds test named it for points far from its tiles).
   Ordinary windows (layer 0) are the fallback; the worker's own overlay never counts.
n. **The core profile could not leave an app in front** (macOSWorld batch 09: 4 tasks done right
   and graded 0 because the grader reads the frontmost window; batches 07-08: System Settings
   ignored background clicks). `macos_activate_app` joins the core profile. It stays refused
   unless the user's foreground policy allows it (default `never`), so the default behavior does
   not change. `tools/list`: core 44,555 B (cap 45,000), full 94,902 B (cap 95,000).
o. **Background input that changed nothing said only that.** For a click, key, scroll, secondary
   action or typing into an app in the background whose effect is `no_visible_change` or
   `unknown`, the message now says that some views ignore background input while their window
   is inactive, and names `delivery: "foreground"` and `macos_activate_app`. Only when the
   user's policy allows the foreground, so default runs (and the perf gate) see no change.
p. **A paired image that could not be validated cost the whole observation** (ce71ae98: an
   empty AX error list, the same observe without the image worked a moment later).
   `macos_observe {includeScreenshot: true}` that fails with `observation_changed` or
   `observation_incomplete` now returns a plain observation with `screenshotSkipped` {code,
   message} and a text line saying there is no image. `cua.getScreenshot()` still throws, since
   it promises an image.
q. **A UI that never stops changing failed every paired read** (round 2, Xcode 3c1ab04a: five
   `getScreenshot()` calls in a row answered `observation_changed`, "Something keeps changing").
   A paired read whose two reads differ only in the values of status text and indicators
   (`AXStaticText`, progress, busy, level, value and relevance indicators), whose notifications
   were all value changes of such elements, and with the same windows, elements, titles and
   frames and no user input, is now accepted: `coherence.mode` is `validated_layout` and
   `coherence.volatile` lists the elements whose value changed, so the image may show their
   earlier text. Any structural change (a window, an element, a title, a frame) still refuses.
   `cua`'s screenshot-staleness check before coordinate input stays strict.
r. **Unattended runs could not script apps** (round 2, Finder 1020ae86): a script against an app
   it had not yet been allowed to control answered `automation_permission_required` ("ask the
   user"), with nobody there; round 1's runs had asked and the guest's helper answered. An
   operator default now exists: `defaults write <worker bundle ID> AutomationPrompt allow` makes
   runs that do not pass `allowAutomationPrompt` ask macOS. Unset, nothing asks unless the call
   says so. Read only from the worker's persistent defaults, like the foreground policy.
s. **A request that names no app went to the wrong app** (75ae61f4 set VS Code's indentation
   while Script Editor was in front; 86b5d27f wrote the AppleScript only in the reply). The skill
   now says the app in front is the context, and results go into the app, not only the reply.
t. **Qt apps ignored element clicks without a word** (round 2, Anaconda Navigator c377a2d0:
   two AXPress clicks on its tabs answered `no_visible_change`, the same point clicked with the
   pointer worked; the app was in front, so o.'s hint never applied). A worker that cannot
   tell Qt from AppKit gives no reason to try another route. Qt is now recognized from the
   app's own frameworks (`Contents/Frameworks/QtCore.framework`) or, for apps that load Qt from
   elsewhere (conda's python maps `lib/libQt5Core.5.dylib`), from the files the process maps
   (`proc_pidinfo` `PROC_PIDREGIONPATHINFO`, same-user processes, no permission; bounded to
   50 ms, remembered for the process, an app found not to be Qt checked again after 2 s). A
   no-effect AXPress in a Qt app names a coordinate click at the element's center (x, y); a
   no-effect pointer or key action says Qt reports few changes (a list's selection) and asks
   for a screenshot before a retry. Nothing is retried by the worker. Risks: scanning on every
   no-effect result (the speed gate); a stale answer after a pid is reused (the key includes
   the launch time); naming a point that is covered (the click is checked as any other).
   Rust keeps this as a hint only (`native_qt_apps.inc.rs`, `service_qt_route_hint.inc.rs`): it
   changes no outcome, authority or dispatch, and a result marked `replay: false` gets no hint,
   so the text can never invite a replay of an uncertain action. It asks for a fresh look before
   the coordinate click.
u. **A dialog with no Cancel left the agent guessing** (round 2, Anaconda Navigator's sign-in
   prompt: Connect to a Repository, Sign In, Sign Up). `blocked_by_modal` now adds, when no
   blocking dialog has an AX cancel button or a button that cancels or closes it (Cancel,
   Close, Not Now, Skip, Later, No Thanks, Dismiss, Done, OK…), that Escape dismisses most
   dialogs, and that the window's close button does when it has an enabled one. App blockers
   report `closeButton: true`, and with an observation `closeButtonElementId`.
v. **Two refusals did not name the field** (round 2, d2b53cf2). `macos_wait`'s
   `{kind: "app", event: "launched"}` without `bundleId` (the schema allows it) now says
   `conditions[0].bundleId is required with event launched`, with an example; the other
   condition refusals name their field too (`conditions[i].kind`, `.match`, `pass app`).
   `macos_start_app`'s `open` called a `file://` URL relative; it now opens `file://` URLs as
   their paths, and refuses other URLs and relative paths as `open[i]`.
w. **A regular app's menu bar was called absent** (round 2, Preview 6b2f9a53: `macos_menu list`
   right after `macos_start_app` opened a file in the background answered "exposes no menu bar
   … (agent and accessory apps have none)"; the same call worked after activation). For an app
   with the regular activation policy, a missing `AXMenuBar` is now read again for up to 2 s;
   then `menu_bar_unavailable` says the menu bar is not readable yet (still launching, when it
   is), that a regular app has one, and, when the policy allows it, that `macos_activate_app`
   makes its menus readable. Agent and accessory apps keep the old answer at once. The shortcut
   lookup behind `macos_press_key` does not wait.
x. **An observe that named no window was refused as if it had** (round 2, Obsidian 57d79cb5
   and 5649b5ef, Keynote 00b5dad9: `macos_observe {includeScreenshot: true}` right after
   `macos_start_app`, before the first window, answered `wrong_window` "The requested app
   window is unavailable"). Without `windowId`, a paired observe and `macos_screenshot` now wait
   up to 3 s for a window; the paired observe takes the focused, else the main, else the front
   window (as `macos_screenshot`). Still none: `window_not_found` ("… may still be launching"),
   and `macos_observe` returns the tree alone with `screenshotSkipped` (as in p.). A `windowId`
   that is gone stays `wrong_window`, now listing the app's windows.
y. **A script's `activate` failed the whole script** (round 2, Keynote 00b5dad9:
   `script_event_refused` "tried to bring Keynote to the front", under policy `always`). The
   Scripts helper now answers `activate` and `reopen` to the target as done without sending
   them: the script goes on, nothing comes forward, and the result carries
   `activationSkipped` {events, note} (the note names `macos_activate_app` when the policy
   allows it). Letting it through as a lease would have fought the focus guard, which reverts
   a target's own activation. docs/features/structured-actions.md, item 16.
z. **A menu path with one wrong character said only "not found"** (round 2, Preview 95575366:
   `["File", "Save…"]`; Preview's item is "Save"). A segment that differs from exactly one item
   only by a trailing ellipsis now matches it, and `menu_item_not_found` names the level and
   lists its items (up to 40).
aa. **Spent observation IDs were sent again** (round 2, Obsidian dc6870aa: `press_key` returned
   a new ID and the next call, in the same turn, reused the old one; Shortcuts 2131d094: a
   failed AXPress used the ID, then the same click was sent with it). The worker remembers which
   single action used an ID (10 minutes, 64 IDs), so `stale_observation` now says so and gives
   the ID that action returned ("Read that action's result first: the observationId it returned
   (…) is the current observation"), or that the action failed and returned none; an expired ID
   says it is older than 60 s. Action results put `observationId` first, after the data notice.
   The unknown tool `macos_key` (2131d094) is answered by the MCP SDK itself; it has no public
   hook for unknown names, and an alias would cost tools/list bytes, so it is unchanged.
