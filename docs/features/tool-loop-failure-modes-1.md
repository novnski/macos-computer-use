# Tool loop: Failure modes, written before implementation, part 1 of 4

Part of [Tool loop](tool-loop.md).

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
