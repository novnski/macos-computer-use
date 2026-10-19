# Tool loop: fewer steps and fewer errors per task

The MacArena run of 2026-10-17 (docs/BENCHMARK-2026-10-17.md) lost most episodes to its 15-step
limit. Across 16 valid episodes, 62 of 248 tool calls (25 %) failed and 122 observe, screenshot
or find calls served 79 actions. This document covers the fixes that followed, in the order
they were made: what can go wrong, what the server does now and how each is checked.

## Failure modes, written before implementation

### 1. Fresh state after an action

An action consumes its observation. Until now a successful action answered with an effect
summary and `requiresObservation: true` but no new ID, so the model reused the old ID
(`stale_observation`) or spent a step on `macos_observe` just to get one. In the VS Code episode
four of fifteen steps were `macos_observe {limit: 2..5}` calls made only for an ID.

a. **The next action must not act on state nobody looked at.** A new ID is not a new
   permission to act blindly. The ID an action returns (a successor) authorizes one action like
   any observation, on elements the model saw in the previous observation or in the action's
   own result. Each such element is checked with fresh reads when it is used: role, title and
   value as for every observation, and also its frame. An element that moved (rows that a
   scroll recycled, a list that re-sorted) is refused with `element_changed`, as a batch step
   refuses it (`stale_target` reason `moved`).
b. **Windows may have moved, closed or opened.** The successor's windows are read after the
   action, so coordinates are checked against where the windows are now, not where they were.
c. **New UI has no IDs.** When the action opened a window or moved keyboard focus to a new
   element, those elements are read (bounded: 60 elements, 120 ms, depth 12) and returned with
   IDs in the result's `elements`, so the next step can target them without observing.
d. **An action that failed has an uncertain outcome.** No successor is issued for an error, a
   cancellation or a timeout: the model must observe (AGENTS.md: never replay after uncertain
   results).
e. **User input in between.** The successor keeps the intervention token of the observation
   it came from. Input from the user after that observation refuses the next action
   (`user_intervention_requires_observation`) until a real observation acknowledges it.
f. **Two live IDs for one app.** Creating a successor removes every other observation of the
   app, so at most one ID per app authorizes the next action.
g. **Batches.** Steps inside `macos_batch` do not create successors (the batch's own rule:
   only a capture after the last action authorizes a next action).
h. **Cost.** The perf gate allows +10 ms (p50) per action and no growth in tokens for the
   10-step task. In the common case (no new window, focus unchanged) a successor costs one
   window-list read; the result drops `requiresObservation` and shortens `message`, so it is
   not larger than before. Reads for new elements happen only when the effect check already saw
   a new window or a focus change.
i. **`js` cells.** `cua` observes before each action itself; it asks for no successor.

### 2. `js` cells

a. **A failed capture blocked every later action.** After `getScreenshot()` failed
   (`observation_incomplete`, `observation_changed`) every action threw "The last capture was
   not validated" until the cell read state again, including `pressKey("escape")`, which
   observes before it acts anyway. Only coordinates taken from an image depend on that image;
   element and key actions are checked against the observation each action reads first.
b. **`let app = …` in a second cell** threw "Identifier 'app' has already been declared":
   Node's REPL keeps top-level `let`, `const` and `class` bindings in one lexical scope. Cells
   are rewritten so top-level declarations become re-declarable (`var`, `var X = class X`).
   Risks: rewriting text inside strings, template literals, comments or regular expressions;
   rewriting declarations inside blocks or functions; a `class` expression followed by `(`
   on the next line turning into a call. The scanner tracks strings, templates, comments,
   regex literals and bracket depth, rewrites only at statement starts at depth 0, and ends a
   rewritten class with `;`.
c. **A failed cell returned the 11.8 KB API guide** (about 3,000 tokens) next to a one-line
   error, because the first entry point emits the guide before it fails. The guide is withheld
   from a failed cell (replaced by one line saying how to get it) and delivered with the next
   successful cell that calls an entry point (`cua.getApp`, `cua.getState`), where it normally
   comes. Failure mode: attached to any later cell, it landed in front of that cell's own output
   (the gateway suite parses a cell's JSON). The same goes for app states the failed cell read
   (an 11 KB tree before a one-line error; smoke-2 95575366): one line says they were left out.
   A failed cell also names the actions it sent before the error ("Before the error this cell
   sent: set value on [195]"), so they are not replayed. Element indices are the [n] numbers of
   the cell's state, the same as `macos_observe` elementIds, also as strings ("195"); anything
   else is refused before anything is sent and says so.
d. **A top-level `return` failed** (round 2, macOSWorld 505021cd: `return await cua.runScript(…)`
   answered "SyntaxError: Illegal return statement"). Node's REPL never allowed it, and b.'s
   rewrite made it the cell's first error. A `return` outside any function now ends the cell
   and gives it its value: the cell runs as `var __cellValue; __cell: { … } __cellValue`, and
   `return x` becomes `{ __cellValue = (x); break __cell; }`, which keeps `var` bindings in the
   shared scope (a wrapper function would not). Risks: rewriting a `return` inside a function,
   arrow, method or class body; cutting the returned expression short (a line ending inside
   it, a continuation on the next line) or running on into the next statement; `return` on its
   own line before a value (ASI makes that `undefined`); `return` inside `if`/`for`/`switch`/
   `try` blocks. The scanner tracks what opened each bracket (a function body or a plain block)
   and ends the expression at `;`, at the closing brace of its block, or at a line end the next
   line does not continue.
e. **One cell returned 549 KB of text** (round 2, macOSWorld 5d72e772: `Object.keys()` of the
   PNG bytes `getScreenshot()` returns, written out to decode pixels in the cell; the episode hit
   its cost cap in 6 steps). A cell's text is now capped at 24 KB (the API guide not counted,
   images are not text): the first 24 KB, then "[output truncated: N bytes of text, the first
   24,576 shown. Write a summary … or save it to a file and read the part you need.]". When the
   text looks like encoded data (a 4,000-character base64 run mixing cases and digits, or 1,000
   numbers in a row), the note adds that a screenshot reaches the model as an image and names
   `app.getPixel(x, y)`, which reads one pixel of the latest screenshot (the `[x, y]` space
   `click` takes) as `{r, g, b, a, hex}`, from that PNG or from a PNG captured at the same size.
   Risks: cutting a multi-byte character (the cut ends on a whole one), counting the guide
   (exempt), flagging long plain text as data (needs mixed case and digits), a slow scan of a
   huge output (only the first 20 KB of each item is sampled).

### 3. `macos_screenshot` with only `app`

`window_required` ("Select one exact windowId from macos_observe") came back 5 times, mostly
when a dialog or panel had opened. Without `windowId` the screenshot now takes the focused
window, else the main window, else the only on-screen window, and lists the app's other
windows in `otherWindows` (ID and title) so the model can ask for another one directly. Only an
app with several windows and none focused, main or alone on screen is still refused, and the
refusal lists the windows in the message and in `details.windows`.

### 4. App names

`macos_start_app {"app": "Visual Studio Code"}` worked (it matches installed bundles by file
name, `CFBundleDisplayName` and `CFBundleName`), but every other tool matched running apps only
by bundle ID, `localizedName` ("Code"), path or PID, so `macos_observe` and `cua.getApp` said
`app_not_running`. Running apps now resolve by the same names: an exact match on the primary
identity first; only when nothing matches, the bundle's file name, display name and bundle name
(case-insensitive). Failure modes: a name shared by two running apps stays `ambiguous_app`; the
fallback reads Info.plist only when the exact match found nothing, so ordinary lookups cost
nothing more.

### 5. `observation_incomplete`

The paired observation (`includeScreenshot`, `cua.getScreenshot`) was refused in most episodes
(8 times in one):

- **Generic AX failures (`-25200`)** on optional attributes (`AXValue`, `AXActions`,
  `AXSubrole`, `AXTitle`) of particular elements in Preview, TextEdit, Safari, Notes, Xcode and
  Finder. These elements fail the same read every time; they are not a change. They now count
  as the attribute being absent (as `AXDescription` already did) and are reported in
  `axReadFailures`. Transport errors (`-25204`, app busy), destroyed elements (`-25202`) and an
  API that is off stay fatal. The before/after comparison still refuses a read that changed.
- **Truncation by `limit` or `depth`.** The model passed small limits to save tokens
  (`limit: 5`, `depth: 3`), and any truncated tree was refused. A tree cut by limit or depth is
  cut at the same place both times, so it is now accepted when both reads match, with
  `truncated: true`. Failure mode: secure fields outside the truncated tree would not be
  redacted from the image, so a truncated paired read also scans the window for secure fields
  and fills both sets (more is filled, never less). A tree cut by the time budget is still
  refused: it cannot be compared.

### 6. `foreground_required`

All 12 refusals in the runs came from `delivery: "foreground"` on an app in the background,
while the user's foreground policy was `always`. The message told the model to call
`macos_activate_app`, which the default tool profile does not publish, so it retried through
`js` with `app.activate()`. Now `delivery: "foreground"` on a background app runs the action
inside a foreground lease when the policy allows it (activate, act, restore the user's app;
user input aborts it), and says so in the result (`deliveryUpgrade`). Under `never` it is
refused with `foreground_blocked_by_policy` and the exact alternative (`delivery:
"background"`). Inside a batch (no leases) the refusal names the single-tool route
(`foreground: "lease"`). Shortcut refusals in the background name the same parameter instead
of "activate the app".

### 7. `macos_batch` was never used

0 batch calls in 248. The tool descriptions said nothing about when a batch pays off. The action
tools' shared sentence now says that a predictable sequence (click a field, type, Return) is one
`macos_batch` call, and the skill guidance shows one. Failure mode: the default `tools/list`
must stay within 45 KB (`scripts/check-tool-budget.ts`) and `macos_click` within its 4 KB cap,
so wording elsewhere in the same tools is shortened by at least as much.

### 8. Screen Recording setup on macOS 15

- **The grant is not picked up until the worker restarts** (`CGPreflightScreenCaptureAccess()`
  keeps answering false in the running process). A fresh child process of the worker reads
  the stored grant correctly, so the worker asks one (`--screen-access-probe`, never prompts)
  while setup shows the Screen Recording step and when a capture is refused. When the child
  says allowed and the process does not, setup reopens the worker by itself if no computer use
  is active (the daemon keeps its socket, so MCP clients reconnect), and refusals say
  `screen_recording_restart_required` instead of asking the user to grant again. Failure modes:
  restarting during an action (refused while tasks, waits or script runs are active);
  restarting while a Screen Recording confirmation waits for the user (deferred like
  `shutdown_if_idle`); probing every second (once per 2 s, only while setup is visible or on a
  refusal).
- **"Turn On…" does not add the worker to the list.** `CGRequestScreenCaptureAccess()` alone left
  the list empty on 15.6.1. "Turn On…" now also asks ScreenCaptureKit for shareable content,
  which registers the app with the privacy list, before opening System Settings. The helper
  panel's drag-in remains the fallback. Not verified on macOS 15 from this Mac (this Mac must
  not show permission prompts); the orchestrator checks it in a guest.

### 9. A pending Automation prompt for the Scripts helper

The first script against an app makes macOS ask "“macOS Computer Use Scripts” wants access to
control “System Events”" (UserNotificationCenter; episode 92ee67c9). Unanswered, the script
waits until its timeout (`script_timeout`, outcome none) and every action whose point or target
is the prompt is refused with the generic `security_dialog_protected`, so the agent spent its
remaining steps. Failure modes:

a. **Reading the prompt.** Only window owners (CGWindowList) and static text of protected
   system UI are read, as `ScreenCaptureConsent.confirmationOnScreen()` does; nothing is
   pressed, captured or activated, and the prompt is never answered.
b. **Other languages.** The helper's name is not localized, so a window is matched by it; the
   app's name is the other quoted name in the same text (typographic, straight, «», „“ or 「」
   quotes). When none is found the code still applies, naming "an app".
c. **Another dialog is the real cause.** A refusal for a different protected window keeps
   `security_dialog_protected` and only mentions the prompt (`details.automationPrompt`).
d. **A present user.** A run with `allowAutomationPrompt: true` still waits for the answer until
   its timeout; only a run that reached nothing and ends with the prompt on screen becomes
   `automation_prompt_pending`.
e. **The panel line outlives the prompt.** The menu-bar panel's line is refreshed every 2 s
   while a prompt shows and removed when it is gone.

### 10. Clicking what a screenshot shows

In the first full run's failure digests the model passed `observationId: "x"` seven times to
click a point it saw in a screenshot, observed with `limit: 2…5` only to get an ID, and turned
pixels into screen points by hand ("(494,345)/0.6567 → (752,525) → screen (987,647)"). A window
screenshot is an observation of that window, so its `captureId` now authorizes one action whose
coordinates are that image's pixels. Failure modes:

a. **Mixed coordinate spaces.** Pixels apply only with a captureId; every other ID takes screen
   points. The action returns no next observation (its coordinates would be screen points), and
   says to capture again or observe.
b. **Stale pixels.** The capture covers one window at its frame then: points must lie inside the
   image, and the window must still be where it was (the usual window check). A later observation
   of the app replaces it; the user's input after the capture refuses it.
c. **Elements.** It has none: element, text and mark targets are refused as unknown, and
   `macos_batch` refuses it (`invalid_batch`).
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

## Behavior

### Action results (native/Successor.swift, native/Effects.swift)

A successful `macos_click`, `macos_type_text`, `macos_press_key`, `macos_scroll`, `macos_drag`,
`macos_menu {action: "invoke"}` and the other single action tools answer:

```json
{"ok": true, "data": {"effect": {"kind": "changed", "summary": "A window opened (AXWindow \"Batch Panel\")."},
  "observationId": "6F0…", "elements": ["[57] AXButton \"Close panel\" actions=AXPress @571,236 96x32"],
  "message": "Dispatched, not verified. Never replay it blindly.", "operation": "click", "status": "dispatched"}}
```

- `observationId`: the next observation. It holds the previous observation's elements (each
  re-checked when used: role, title, value and frame), the action's target and the focused
  element read again, the elements of windows, sheets and menus the action opened, and the
  newly focused element. Coordinates are allowed in windows still at the frame the previous
  observation saw, and in windows the action opened. It replaces every other observation of the
  app and expires after 60 s like any observation.
- `elements`: the new elements as `macos_observe` text lines (controls and labelled text, at
  most 40; `elementsTruncated` when the bounded read stopped early). Absent when nothing new
  appeared.
- `requiresObservation` is gone and `message` is shorter, so a result without new elements is
  10 bytes smaller than before, ID included.

No successor: errors, actions whose settle was interrupted, a late press while the app is still
busy (12d), batch steps (`macos_batch` keeps its own `finalCapture` rule), `cua` actions
(`successor: false`; each observes first), the CLI (one command per connection) and actions while
a workflow recording runs (its steps need the observation they were decided on). A refusal that
sent nothing keeps its observation (12a); every spent or replaced ID's refusal names why and what
replaced it (12b, native/Retirement.swift).

A result whose effect is `no_visible_change` or `unknown` (click, key, scroll, secondary
action, typing) may end its `message` with hints (native/PhaseTimings.swift `noEffectHint`,
native/QtApps.swift): in a Qt app, an AXPress names a coordinate click at the element's center
("… retry once with a coordinate click at the element's center (x 412, y 230)."), and pointer
or key input asks for a screenshot first; in the background, with a policy that allows the
foreground, `delivery: "foreground"` and `macos_activate_app` (section 11o).

`macos_screenshot` gets no new ID field (its text counts toward the perf gate's screenshot
tokens, which may not grow); its existing `captureId` works as an observation for one action
(section 10), and `macos_observe {includeScreenshot: true}` returns the image and an ID in one
call.

### `js` cells (src/repl-hoist.ts, src/repl-worker.ts, src/cua.ts)

- Each cell is rewritten before evaluation: top-level `let`/`const` become `var`, top-level
  `class X …{}` becomes `var X = class X …{};`. Nothing inside strings, templates, comments,
  regular expressions, blocks, functions or `for (…)` heads changes.
- A `return` outside every function (also inside top-level `if`, `for`, `switch` or `try`
  blocks) ends the cell with that value, as in a function body; `return` alone returns
  `undefined`. Returns in functions, arrows, methods and class bodies are left alone.
- A cell's text is cut at 24 KB with a note (src/repl-worker.ts `capText`); `app.getPixel(x, y)`
  reads a pixel's colour (src/png-pixel.ts).
- A failed capture no longer blocks element or key actions. Coordinate input from the earlier
  image is still refused ("Get a fresh screenshot before coordinate input, or target an element
  index").
- A failed cell that emitted the API guide drops it and adds one line ("The cua API guide is
  withheld from failed cells; it comes with the next successful cua.getApp() or cua.getState(),
  or call cua.rewriteDocumentation()"); that next entry-point cell starts with the guide, and
  other cells keep their own output.
- Errors from the computer-use service keep their own name: `Error: app_not_running: …`, not
  `Error: Error: app_not_running: …`.

### Screenshot window (native/Worker.swift)

Without `windowId`, `macos_screenshot` takes the only window, else the focused window, else the
main window, else the only on-screen window. With more than one window the result says which
(`windowChoice`: `focused`, `main` or `on_screen`) and lists the others (`otherWindows`, up to
8, ID and title). `window_required` remains only when none of these applies; its message and
`details.windows` list the windows. An app without windows fails with `window_not_found`.
`macos_record` still never picks among several windows; its refusal lists them.

### App names (native/Worker.swift `runningApps(matching:)`)

Used by every tool that names a running app (and by the activity timeline): exact bundle ID,
`localizedName`, bundle path or PID; when none matches, the bundle's file name,
`CFBundleDisplayName`, `CFBundleName` and `localizedName`, case-insensitive.

### Paired observations (native/Observation.swift, native/CapturePrivacy.swift)

- Generic failures (`-25200`) of single attribute reads count as absent attributes and are
  reported as `axReadFailures` (attribute and code with a count). `-25204`, `-25202` and an
  API that is off still refuse with `observation_incomplete`, which now says the app did not
  answer and suggests reading again or observing without the image.
- A tree cut by `limit` or `depth` is returned (`truncated: true`) when both reads match. Its
  image is redacted from the observation's secure fields and a window scan
  (`redaction.source: "observation+scan"`). A tree cut by time (`truncatedByTime` on the
  observation) still refuses, with a message to pass a smaller limit or depth, or a windowId.

### Foreground delivery (native/PhaseTimings.swift, native/ForegroundPolicy.swift)

`delivery: "foreground"` on an app in the background, for any operation that sends events,
becomes `foreground: "lease"` (activate once the user is idle, act, restore the user's app,
pointer and Space; user input aborts) when the policy is `always` or `when_idle`. The result
carries `deliveryUpgrade: "foreground_lease"` and the lease report. Under `never` it is
refused with `foreground_blocked_by_policy` naming `delivery: "background"`. Pure AX operations
(`set_value`, `select_text`, `secondary_action`, `scroll_to`, menu invoke) are left as they are.
`foreground_required` (a batch step) and the shortcut refusals (`shortcut_requires_foreground`,
`shortcut_disabled`) name the route the current policy allows instead of "activate the app";
`rich_paste_requires_foreground` names `{foreground: "lease"}`.

### Batch guidance (src/server.ts, src/batch.ts, skills/macos-computer-use/SKILL.md)

The action tools' shared sentence now ends "Steps known in advance (click a field, type,
Return): one macos_batch", and `macos_batch` starts with what it saves ("One call, one model
turn, for steps known in advance"). The skill shows a click, type, Return batch. The default
`tools/list` is 43.1 KB (cap 45 KB), `macos_click` 3,980 B (cap 4,000), `full` 94.7 KB (cap
95 KB): parameter descriptions that repeated what their enums or errors say were shortened.

### Screen Recording restart (native/ScreenAccessRestart.swift, native/Permissions.swift)

- `macos-computer-use-worker --screen-access-probe` prints `granted` or `denied` (preflight
  only) and exits.
- `macos_permissions` reports `screenRecordingPendingRestart` (true when this process reads no
  grant and a new one would). The probe runs only when this process reads none, at most once
  per 2 s.
- A refusal with `screen_recording_permission_required` while a restart is pending becomes
  `screen_recording_restart_required`, and the worker restarts half a second later if nothing is
  in flight: with setup showing it reopens with setup (same arguments, so a daemon keeps its
  socket), otherwise it exits and the next MCP request starts it again.
- While setup shows Screen Recording off, it probes every 2 s off the main thread. When the
  probe says allowed, the row reads "Allowed. Reopening macOS Computer Use Worker to apply it…"
  and setup reopens itself once nothing is in flight; "Reopen App" stays available otherwise.
- "Turn On…" for Screen Recording also queries ScreenCaptureKit's shareable content after the
  request, so the worker is listed in Screen & System Audio Recording.

### Automation prompt (native/AutomationPrompt.swift)

- A script run that reached nothing (`script_timeout` or `automation_permission_required`,
  outcome none) while a prompt naming the helper and its app is on screen fails with
  `automation_prompt_pending`: "macOS is asking the user whether “macOS Computer Use Scripts”
  may control “System Events”…", `details.automationPrompt` {helper, target, windowId, owner}
  and `details.replaced` (the original code).
- `security_dialog_protected` whose window or target is that prompt becomes
  `automation_prompt_pending`; any other `security_dialog_protected` refusal names the prompt in
  its message and `details.automationPrompt` while one is on screen.
- `macos_blockers` (and `includeBlockers`) entries for the prompt carry `automationPrompt`
  {helper, target}.
- The menu-bar panel shows "Waiting for you: Answer the macOS prompt to let scripts control
  System Events" and its header says "Waiting for you · answer the macOS prompt about System
  Events" while the prompt shows (polled every 2 s; while a run with `allowAutomationPrompt`
  waits, once a second). `macos_feedback.automationPrompts` lists the same.

### Screenshot observations (native/CaptureObservation.swift)

`macos_screenshot {app}` registers its capture under `captureId`: one window, its frame at
capture time, no elements, the user's input monitored from the capture on. An action with
`observationId: <captureId>` reads `x`/`y`, `to_x`/`to_y` and `points` as pixels of that image
(refused with `outside_app_window` outside it), converts them to screen points, and then runs
every usual check. Its result has no `observationId` and its message says to capture again or
observe. A later `macos_observe` or action on the app replaces it; display captures register
nothing.

## Verification

Build and checks on macOS 27.0.1 (this session): `bun run build` and `bun run check` pass
(`check-tool-budget`: default 43.1 KB, `macos_click` 3,980 B). The E2E suites and the speed gate
are run centrally by the orchestrating session; the checks added for each item:

| Item | Suite | Check |
| --- | --- | --- |
| 1 | `bun e2e/batch.ts` | "single actions return the next observation": a 36-character `observationId` and no `requiresObservation`; the used ID is stale; the returned ID clicks again; "Open now" returns the panel's "Close panel" line, whose ID closes it; a carried target that moved is refused with `element_changed` and no ID; after "Grow window" a coordinate click in the resized window is refused with `outside_app_window` and never runs |
| 2 | `bun e2e/runtime.ts` | `let`/`const`/`class` declared again in a second cell (a class followed by `(`), strings and blocks untouched; after `js_reset`, a failing `cua.getApp` returns under 1,500 characters without the guide or a doubled `Error:`; the next plain cell keeps its own output and the next `cua.getState` cell carries the guide |
| 2 | `bun e2e/coherence.ts` | after a failed paired capture, a coordinate click is refused ("fresh screenshot") and an element click runs |
| 3 | `bun e2e/coherence.ts` | with two fixture windows, `macos_screenshot {app}` returns `windowChoice` focused or main and the other window in `otherWindows` |
| 4 | `bun e2e/coherence.ts` | a copy of the fixture with its own file name, `CFBundleName` and `CFBundleDisplayName`: `macos_observe` resolves all three (one in lower case) and `cua.getApp` the file name |
| 5 | `bun e2e/coherence.ts` | `macos_observe {includeScreenshot, limit: 1}` returns one image with `truncated: true` and `redaction.source` `observation+scan` (it was refused) |
| 6 | `bun e2e/lease-video.ts` | under `never`: `delivery: "foreground"` is refused with `foreground_blocked_by_policy` naming `delivery "background"`, and a background shortcut refusal names the policy; with `MACOS_COMPUTER_USE_E2E_FOREGROUND=1` under `always`: `delivery: "foreground"` runs as a lease (one activation, the key handled once, the user's app restored) |
| 7 | `bun run check` | tool budget |
| 8 | `bun e2e/permissions.ts` | the probe exits with `granted` or `denied`; with Screen Recording granted it says `granted` and nothing is pending |
| 9 | `bun e2e/blockers.ts` | the protected stand-in worded like the prompt ("“macOS Computer Use Scripts” wants access to control “Blockers Fixture”"): its blocker entry names the app, a click over it and observing it fail with `automation_prompt_pending` (target, helper, the app in the message), `macos_feedback.automationPrompts` lists it, and the stand-in received no input |
| 10 | `bun e2e/coherence.ts` | a click at the Increment button's pixel position in a half-scale screenshot, with its captureId: dispatched without a next ID, the fixture counts it; the same captureId again is stale; pixels outside the image are `outside_app_window`; a batch with a captureId is `invalid_batch` and nothing more is clicked |
| 11 | `bun e2e/coherence.ts`, `bun e2e/batch.ts` | Safari listed once; observing it while it is not running says it is installed and names `macos_start_app` (coherence); `macos_type_text "Grace Hopper\n"` submits the field once with the text and reports `submitted: "return"` (batch, case "a trailing newline in a one-line field presses Return") |
| 11f | `bun e2e/coherence.ts` | `macos_start_app {app: <fixture>, open: [file]}` answers `opened`, the running fixture receives the file and stays in the background; a missing file is `file_not_found` |
| 11i | `bun e2e/run.ts` | `macos_type_text "Line one\nLine two"` into the fixture's rich text view in the background: the view holds both lines and received the Return key (keyDown 36) |
| 11j | `bun e2e/batch.ts` | "Slow press" blocks the fixture for 7 s: `macos_click` answers ok with the -25204 message and no next ID, and the press lands once |
| 11m | `bun e2e/batch.ts` | the coordinate click after "Grow window" is refused with a message saying the window moved, resized or opened |
| 11n | `bun e2e/perception.ts` | the core profile publishes exactly its declared tools (now with `macos_activate_app`); `bun run check` keeps the budget |
| 11p | `bun e2e/coherence.ts` | while the fixture animates, `macos_observe {includeScreenshot: true}` answers with `screenshotSkipped.code` `observation_changed` and no image (it used to fail) |
| 11q | `bun e2e/coherence.ts` | a status label changing 100 times a second: the paired read returns one image with `coherence.mode` `validated_layout` and the label in `coherence.volatile`; with the window title changing too, the read still refuses (tree alone) |
| 2d | `bun e2e/runtime.ts` | `return 1` answers `1`; a cell declaring `const r = 1` that returns early from an `if` answers `'first 1'`; the next cell declares `const r = 2` again |
| 11t | `bun e2e/batch.ts` | "a Qt app's no-effect click names the next route" (last case): after the fixture maps a file at `…/QtCore.framework/Versions/5/QtCore`, an AXPress on No-op names a point within 1 pt of its center; a coordinate click there presses No-op once and asks for a screenshot |
| 11u | `bun e2e/blockers.ts` | the AX-modal stand-in (now closable, only "Flagged Done"): the report has `closeButton` and `closeButtonElementId`, the refusal names `macos_press_key "escape"` and `closeButtonElementId`; the alert (with Cancel) gets no Escape line |
| 11v | `bun e2e/waits.ts`, `bun e2e/coherence.ts` | `launched` without `bundleId` names `conditions[0].bundleId`, an element wait without app says `pass app`; `open` with the document's `file://` URL opens it, `https:` and a relative path are refused as `open[1]` |
| 2d | `bun e2e/runtime.ts` | round 2's "await is only valid in async functions" (554ef923, ddba99e4) was the `return` in the same cell defeating Node's top-level-await detection: four cells with `await` and a `return` (optional call, loop, async callbacks, a block) answer their values |
| 2e | `bun e2e/runtime.ts`, `bun e2e/batch.ts` | 1 MB written comes back under 26 KB with "[output truncated: 1,000,000 bytes of text, the first 24,576 shown" and no data hint; 200,000 bytes listed as numbers name `app.getPixel`; 20,000 characters pass whole (runtime). `getPixel` at the magenta target, beside it and at the last pixel equals the suite's own PNG decoding, the target reads magenta, and a point outside the image throws (batch) |
| 11x | `bun e2e/batch.ts` | with the fixture's window hidden for 1 s, `macos_observe {includeScreenshot}` waits and returns one image; hidden for good, it returns the tree alone with `screenshotSkipped.code` `window_not_found` after at least 2.5 s |
| 11y | `bun e2e/structured-actions.ts` | `tell application id "<fixture>" to activate` then `return 7`: the script answers 7 with `activationSkipped` naming `misc/actv`, and the fixture is not frontmost |
| 11z | `bun e2e/ax-actions.ts` | `["Actions", "Delegate Command…"]` runs Delegate Command; `["Actions", "No Such Command"]` lists the menu's items |
| 11aa | `bun e2e/batch.ts` | reusing a spent ID names "an earlier click" and the returned ID; `observationId` is among the first two keys of an action result |
| 11ab | `bun e2e/blockers.ts` | the save sheet reports `filePanel: true`, the alert sheet does not (System Settings itself is not driven on this Mac) |
| 11ac | `bun e2e/coherence.ts` | after a screenshot, with the status label changing 100 times a second, a `js` click at the image's Increment point runs; a second click after input from the same image is still refused |
| 11ad | `bun e2e/coherence.ts` | the window title animates for 0.6 s while `macos_observe {includeScreenshot}` runs: one image, `captureAttempts` ≥ 2; animating throughout, the tree alone as before |
| 11ae | `bun e2e/batch.ts` | the target widened in place after the observation: a batch click on it presses it once |
| 11af | `bun e2e/coherence.ts` | for the fixture, an https URL is refused as not opening web pages, `ftp:` as a URL, an `x-apple.systempreferences:` link as one for System Settings (no Settings window is opened here) |
| 11ag | `bun e2e/ax-actions.ts`, `bun e2e/structured-actions.ts` | "Twin Command" and its Option alternate: the path runs the primary. The -1743 mapping needs a target that refuses after the check passes; it is not reproduced here |
| 12a, 12h | `bun e2e/batch.ts` | "a refusal that sent nothing keeps its observation": `press_key cmd+ctrl+shift+9` (`shortcut_requires_foreground`) and `set_value "loud"` on the step slider (`invalid_input`, "takes a number … Nothing was sent") leave the observation usable: `set_value "0.5"` with it steps the fixture's not-settable slider from 0.75 to exactly 0.5 (`route: increment`); `set_value "60"` sets the NSSlider (`route: value`, read back 60) |
| 12b, 12i | `bun e2e/batch.ts` | "stale IDs name what replaced them": a captureId sent after a click returned the next observation names it ("replaced by a newer observation" and the ID); an unknown ID says "not known to this session"; screen points passed with a captureId name the pixel they are and "pixels per point", and the same capture then clicks Increment. In the 9-step batch, the replaced mid-batch capture has no `observationId`, and reusing the batch's authorizing ID names "earlier macos_batch" and the batch's ID |
| 12c | `bun e2e/agent-desk.ts guard` (foreground mode) | `macos_activate_app` of the activator fixture answers `status: "frontmost"`, `isFrontmost: true`, an `activation.method`, and the fixture is in front by `lsappinfo` and reports itself active (`NSApp.isActive`); it is not reverted |
| 12d | `bun e2e/batch.ts` | "a press that opens a dialog and answers late": "Dialog press" keeps its press running while a dialog is up; `macos_click` answers ok with "-25204 … unconfirmed", a next observation and the dialog's "Dismiss dialog" line, whose ID dismisses it; a batch [Dialog press, Increment] answers `status: "unconfirmed"` (not an error), step 0 dispatched, step 1 not executed, the final capture lists the dialog and dismisses it, and the count is unchanged. 11j's Slow press still answers without an ID |
| 12e | `bun e2e/coherence.ts` | a sheet that keeps filling in, without notifications, until the fixture has counted the paired read's first before-and-after reads of it, then stops: `macos_observe {includeScreenshot}` returns one image with `captureAttempts` ≥ 2 |
| 12f | `bun e2e/blockers.ts` (foreground mode) | the modally run alert's window is in the observation's `windows` |
| 12g | `bun e2e/system-ui.ts` | `macos_observe {app: "com.apple.dock"}` lists Finder's `AXDockItem` with AXPress and AXShowMenu; a coordinate click at its center is refused (`outside_app_window`, no window to click, or the app under an auto-hidden Dock); under the `never` policy, a click on the Finder item is `foreground_blocked_by_policy` naming the Dock item; `macos_screenshot` of the Dock says it is system UI. Nothing is pressed |
| 11r | `bun e2e/permissions.ts` | `macos_permissions.automationPrompt` is `never` unset and `allow` after `defaults write <test worker ID> AutomationPrompt allow` (removed again; no script runs, nothing prompts) |

### Not verified here

- The Screen Recording restart and the "Turn On…" listing need a Mac where the grant changes
  while the worker runs; this Mac must not show permission prompts. Check in a macOS 15 guest:
  turn the switch on with setup open (setup should reopen by itself and show Allowed), and with
  setup closed (a screenshot should answer `screen_recording_restart_required`, then work).
- A real Automation prompt (and a script run ending as `automation_prompt_pending`) needs a
  Mac whose Scripts helper has not been allowed for the app; this Mac must not prompt. The
  blockers suite uses a protected stand-in with the prompt's wording.
- The menu-bar wait (11w): AppKit keeps an Accessibility menu bar even with no main menu, so
  the fixture cannot produce a regular app without one; only a guest run (Preview opened in the
  background) shows it.
- `runScript` starting a stopped app and the System Events lookup (11ah), and -1743 from a send
  (11ag): this Mac's Scripts helper is not set up for runs (structured-actions suite), and no app
  here refuses an event after the check passes.
- Activation (12c) in the host gate: it takes the user's focus, so `agent-desk.ts guard` checks it
  only in foreground mode; the guests (round 4) show it on System Information, Notes and Preview.
- Qt's dialog levels (12f) come from Qt's Cocoa platform code and the transcripts (window 50 not
  in the list); no Qt app runs here. Anaconda in round 4 shows whether its dialog is captured.
- The Dock's actions (12g): pressing or opening a Dock item's menu changes the user's Dock or
  opens apps, so only reading is automated.
- The `-25200` tolerance was derived from the MacArena transcripts (Preview, TextEdit, Safari,
  Notes, Xcode, Finder); the fixture never fails reads that way, so only the MacArena rerun
  shows it.
