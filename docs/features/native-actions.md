# Typing safeguards, focused target, hover, drag paths, quit and context menus

Native gaps from the competitive report (recommendation 6 and section 5): Claude's
background tools have `disable_substitutions`, an `overwrite_existing` guard,
`target: "focused"`, drag paths and (in full-screen mode only) hover and context menus;
Codex can quit apps. This page covers our versions of those. Element search, screenshot
scale/zoom, batching and whole-display capture are other pages.

## Failure modes, written before implementation

### 1. Suspending substitutions (`disableSubstitutions`)

1. The suspension changes the user's global settings (`NSGlobalDomain`), so every app the
   user is typing in loses smart quotes and autocorrect while ours runs. Only the target
   app's own preference domain may be written; the global domain never.
2. The prior value is recorded wrongly: an absent key restored as `false`/`true`, a key the
   user set explicitly in the app domain deleted, the effective (global) value written into
   the app domain, or a non-boolean value coerced. Restoration must reproduce the exact app-
   domain state per key: absent stays absent, any stored value comes back unchanged.
3. The worker throws after suspending (secure field, focus change, Stop, intervention,
   timeout): every exit path must restore before the result is returned.
4. The worker crashes or is killed (SIGKILL) mid-insert: nothing in that process runs.
   Restoration must not depend on the worker: an independent owner process holds the prior
   values, notices its parent's death (pipe EOF) and restores at once.
5. The owner process is killed too (SIGSTOP/SIGKILL, logout, power loss): a journal written
   **before** any preference changes lets the next worker launch, or the next suspension,
   restore. A journal whose owner is alive (same PID and start time) belongs to another
   live suspension and is left alone; PID reuse must not make a dead owner look alive.
6. The user (or the app itself, through Edit > Substitutions) changes a suspended key while
   the suspension is held: restoring blindly would undo the user's change. Restore only keys
   that still hold the value we wrote; report the others as `preserved_user_change`.
7. Two suspensions of the same app overlap (two sessions, or an abandoned journal plus a new
   one): the second would record our own `false` as the "prior" value and restore it
   forever. Native actions are serialized by the host action lock; recovery of abandoned
   journals for the domain runs before a new suspension records priors.
8. The app ignores a live preference change. Measured below: AppKit text views take their
   substitution flags when they are created and never re-read them; only `NSSpellChecker`'s
   class-level getters read the app domain live. The result must say which route inserted
   the text and whether the suspension could reach the field, never claim "suppressed".
9. A sandboxed app keeps its preferences in its container. Writing `~/Library/Preferences`
   for its bundle ID reaches nothing, and reading the container would raise the "access data
   from other apps" prompt. Detect sandboxing from the code signature, skip the write and
   report `suspension: "unavailable_sandboxed"`.
10. The substitution still happens (keyboard route into an existing text view): the caller
    gets "dispatched" for text that differs from what it asked for. With
    `disableSubstitutions`, prefer Accessibility insertion in front and behind, and read the
    field back: text that differs is `substitutions_applied` with the actual text, never a
    replay.
11. Restoration itself fails (cfprefsd error, read-only domain): report
    `substitution_restore_unconfirmed`; the journal stays for the next recovery.
12. Leaving a key written forever by a bounded-deadline bug: the owner restores on its own
    deadline even if the worker hangs.
13. Logging or journaling text content: the journal holds only domain, keys and prior
    values, never the typed text.

### 2. `mode: "replace"` and the overwrite guard

1. The focused field is secure: refuse before reading its value (`secure_field`); never
   return or replace any part of it.
2. The field has content and `overwrite` is not `true`: refuse with `would_replace_content`
   and send nothing. The refusal reports length and up to 500 characters of the content
   (the caller can read the same through `macos_observe`) so it can decide.
3. A placeholder is mistaken for content (AppKit reports it as `AXPlaceholderValue`, web
   fields as `AXPlaceholderValue`/description); only `AXValue` counts.
4. The value cannot be read or the selection cannot be set (canvas, custom view): we cannot
   prove the field is empty or select its content. Refuse with `replace_unsupported`;
   never fall back to ⌘A plus typing, which could select something else (a document, a list).
5. Content changes between the guard's read and the replacement (the user or the app): the
   intervention monitor already refuses user input; additionally compare the value right
   before writing and refuse with `content_changed` if it differs.
6. Replacement through AX is not applied (Chromium accepts `AXSelectedText` without
   applying it in an inactive window): use the existing confirmed whole-value fallback, read
   back, and report `replace_not_confirmed` when the field does not equal the new text.
7. The returned previous text cuts a surrogate pair or a composed character: truncate on
   `Character` boundaries.
8. Multi-line text views with very large content: only the first 500 characters and the
   total length are returned; the guard still covers the whole value.

### 3. `target: "focused"` (click, type, key)

1. The app has no focused element, or focus is the window/app itself: refuse with
   `no_focused_element` instead of clicking or typing into an arbitrary place.
2. The focused element changes between observation and action (the user moved focus, a
   sheet opened): act on the element that is focused now and report it (role, subrole,
   title, frame, element ID when it is in the observation), so the caller can see what was
   targeted.
3. A secure field is focused: typing is refused (`secure_field`), as today.
4. The focused element has no frame (some canvases) and the click needs a point:
   `focused_frame_unavailable`; a plain left click uses `AXPress` when available instead.
5. The focused element's centre lies outside every observed window, in a protected window
   or behind a modal: the existing `outside_app_window`, `security_dialog_protected` and
   `blocked_by_modal` checks apply to it.
6. Canvas editors (Pages, Keynote) expose an `AXLayoutArea`/`AXTextArea` whose AX text
   insertion does nothing: keys must be used for them, and only when the app accepts
   background keys; foreground-only cases still refuse as before.
7. Chromium reports no app-level focus in the background: `target: "focused"` uses
   `AXFocusedUIElement` only (that is its meaning), so it refuses there; the default target
   keeps the in-window focus search.

### 4. Hover (`macos_move`)

1. The hardware pointer moves (a session-tap or HID event, or `CGWarpMouseCursorPosition`):
   only window-routed, per-process `mouseMoved` events are allowed.
2. The point lies outside the observed windows, in a protected window or behind a modal:
   existing refusals.
3. The app ignores background mouse-moved events for the hovered view (AppKit tracking areas
   that are active only in the key window or active app, tool tips): nothing happens and
   "dispatched" would mislead. Measure which kinds respond; report what the app showed
   (new windows such as help tags, with their text) and refuse where background hover is
   known not to work.
4. The window is on another Space, minimized or hidden: there is nothing to hover; refuse
   with `hover_window_not_visible` instead of sending events to an invisible window.
5. Hover state lingers: a background app never learns that the real pointer left, so a hover
   menu or highlight can stay. Document it; a later move to a neutral point clears it.
6. A path of moves enters other views on the way and opens their hover UI: the path is short
   (from 8 pt before the point), inside the same window.
7. Under a foreground lease the user's pointer and app are restored; the hover effect ends
   when the app is deactivated. The lease result carries anything read during the hold.
8. A help tag (tool tip) appears as another window of the app: never captured outside the
   app; its text comes from AX of that app only.

### 5. Drag paths (`points`)

1. Fewer than 2 or more than 20 points, non-finite values, or both `points` and
   `x/y/to_x/to_y`: refuse with `invalid_drag_path` before any input.
2. Any point outside the observed windows: `outside_app_window` for that point (index
   reported). A path that leaves the window mid-way would deliver drag events to nothing.
3. Every point is checked for protected windows and modal blockers, not only the ends.
4. The button is left pressed if an intermediate step throws (Stop, intervention): the
   mouse-up is sent at the last delivered point in every exit path.
5. Consecutive duplicate points produce zero-length segments: skipped, still counted.
6. The slider fallback (macOS 15 and earlier ignores posted drags for sliders) uses the
   final point.

### 6. Quitting (`macos_quit_app`)

1. A force quit loses unsaved work. Never call `forceTerminate` unless `force: true`.
2. The graceful quit raises "Do you want to save" sheets or a review-changes alert: the app
   is still running at the deadline. Report it as `quit_blocked` with the blockers report
   (kind, title, buttons), never answer the dialog and never escalate to force.
3. The app delays or cancels termination (`applicationShouldTerminate` later/cancel, a
   running process in Terminal): `quit_timeout` with whatever blockers exist.
4. The target is protected system UI (Dock, Finder's desktop, SystemUIServer, loginwindow,
   security agents), this worker, or the process running the agent: refuse
   (`app_protected`, `security_dialog_protected`, `cannot_quit_self`) before sending.
5. The target is the user's frontmost app: quitting it under the user is disruptive; refuse
   with `app_is_frontmost` and ask the user.
6. The app activates itself to show its save dialog: report `frontmostChanged`; the focus
   guard reverts self-activation as for any target.
7. The app is not running, already terminated or relaunches itself: report
   `not_running`/`terminated`, and `relaunched` when a new process with the same bundle ID
   appears before the deadline.
8. Pause, Stop and a stopped target refuse before sending, like every action.
9. After quitting, observations and captures of that PID are invalid: discard them.

### 7. Context menus in the background

1. Opening a context menu starts AppKit's modal menu tracking in the target. If that loop
   captures the user's keyboard or mouse, or the menu window appears over the app the user
   is working in, it disturbs the user. Measure: frontmost app, pointer, the menu window's
   display and layer, and whether user input still reaches the user's app.
2. The menu is opened but nothing closes it: the target stays in tracking (blocked for every
   later action). Every path closes it (press an item, `AXCancel`, Escape to the menu).
3. Right-click events are routed through the pointer, AXShowMenu needs an element: refuse
   points outside windows and protected windows as for clicks.
4. The menu's items are read through AX of the target only and bounded.
5. If the menu cannot be opened and used without activating the app or disturbing the
   user, refuse with an explicit code and document the measured limit.

### 8. The default typing path (follow-up, written before implementation)

`macos_type_text` without the new options, `cua.typeText` and plain-text paste use the shared
`insertText` helper (native/Worker.swift).

1. An Accessibility insert the app answers late is still delivered and applied later. Today
   the helper falls back at once when `AXSelectedText` returns `kAXErrorCannotComplete`, or
   returns success while the value read right after is unchanged. The fallback must wait for
   the insert (0.5 s after success, 3 s after an unanswered request) and confirm by readback
   that nothing was applied before any other route.
2. The fallback's own queries (role, settable value) time out too while the app is still
   busy with the insert; a failed role read must never decide "not a text field, type keys",
   which types the text a second time when the late insert lands.
3. A readback that fails (the app is still busy) is unknown, neither a change nor "unchanged":
   keep waiting until the deadline. An unanswered insert still unconfirmed at the deadline
   fails with `insert_uncertain` and nothing else is sent.
4. A field whose value cannot be read cannot be verified: an accepted insert counts as
   delivered (never followed by keys); an unanswered one is `insert_uncertain`.
5. Text that leaves the value unchanged (an empty string, a selection replaced by the same
   text) counts as delivered without waiting.
6. Chromium accepts `AXSelectedText` without applying it in an inactive window: after 0.5 s
   without a change the existing confirmed whole-value route still runs, so background
   typing into Chromium keeps working (0.5 s slower, as the new typing paths already are).
7. Nothing in the worker may shorten the process-wide AX messaging timeout:
   `AXUIElementSetMessagingTimeout` on the system-wide element sets it for every request of
   the worker. The context-menu hit test sets 0.5 s there and never restores it, so after one
   context menu every later request without its own timeout (inserts included) times out
   at 0.5 s instead of 6 s.
8. Regression: the fixture's insertion stall, with the default `type_text` and no options,
   must leave the text exactly once, both for a stall longer than two messaging timeouts and
   for a stall after a context menu call.
9. (Follow-up, written before implementation) A tab or line break typed into a one-line field
   (`AXTextField`, `AXComboBox`, `AXSearchField`) must be the Tab or Return key, as on a
   keyboard. Inserted as text, LibreOffice Calc kept `Total\t=SUM(B2:B11)\t…` in one cell,
   where a person's Tab moves to the next cell and Return to the next row (OSWorld 0a2e43bf).
   The text between them goes as key events, in order behind the keys, so it lands where the
   key moved focus; Accessibility insertion would go to the element read before the key. Text
   areas keep their rule (line breaks are Return, a tab stays text). Fail closed (review of
   90cee1b): after each key the rest is typed only once focus has settled (within 1 s) on
   another editable, non-secure element of the same window, measured from where focus was once
   the text before the key had arrived (Calc edits a cell in a new text area). Focus that did not
   move (`focus_not_moved`), moved into a secure field (`secure_field`) or to anything else
   (`focus_unconfirmed`) stops the call with nothing more sent, and it says how much was typed.
   A line break before the end of the text presses Return mid-text (send, submit), so it is
   refused before anything is typed (`invalid_input`), except in a grid cell (an `AXCell`, or a
   field in an `AXTable` as Calc's cells), where Return moves to the next row; a trailing one is
   Return, as before. `textRoute` `accessibility` and `value` still insert the text as it is.

### 9. Context menus and the user's own input (follow-up, written before implementation)

1. While the target shows our menu, input the user sends to the target is handled by the
   app's menu tracking: keys move the highlight or choose (Return), Escape closes, a click
   dismisses or chooses. Measure each with input from another process (the intervention
   suite's method), never with a private test path.
2. After the input monitor saw external input reach the target during the call, the tool
   never chooses its `path` item and never returns items as a success: it closes the menu if
   it is still open and fails with `user_interaction_active` or
   `user_intervention_requires_observation`. (Found by E2E) The monitor sees input sent to a
   busy app only when the app takes it, so a choice sent just before can precede it; the call
   still fails with the intervention code and names that choice in `details.contextMenu.chosen`.
3. Input that arrives while the tool waits for the menu to appear: the menu can still appear
   afterwards (the request was delivered), so the tool closes it and fails the same way.
4. The user's input may itself choose an item or close the menu. That is the user's action:
   the tool reports the interruption and whether the menu is closed, never `chosen`.
5. "Closed" is verified against the menu the tool found (an open context menu is not among
   the application element's children, measured): the found `AXMenu` and the menu windows
   the call created, not only `kAXChildren`. Every error path cancels that menu.
6. The tool's own events (AXShowMenu, the routed right-click, its Escape) never count as user
   input; another app's input does not interrupt.
7. The intervention tap holds each external event until the worker services it; while the
   call blocks in a bounded AX read (0.5 s) the user's event to the target is delayed by up
   to that read, never dropped.
8. Whether hardware input meant for the user's own app is captured by a background app's
   menu tracking cannot be measured without hardware input (it would reach the user's
   frontmost app): recorded as not verified.

### 10. Sliders (round 3; docs/BENCHMARK-2026-10-17.md, item 71)

System Settings' Output volume could not be set (2c70d1c2, eac769c0): `app.setValue(168, "0.5")`
sent the text "0.5", which a slider refuses (AX -25200), and its AXValue is not settable at all;
clicks and steps left it at 0.71. Failure modes:

1. **Text for a number.** A slider's value is a number. `set_value` on an `AXSlider` parses the
   text as a number; anything else is refused before anything is sent (`invalid_input`, naming the
   range and the current value), and so is a number outside `AXMinValue`…`AXMaxValue`.
2. **AXValue not settable.** Set the number when AXValue is settable and the value read back moved
   or equals the request (`route: "value"`); otherwise step with AXIncrement or AXDecrement toward
   it (`route: "increment"`).
3. **Steps that never arrive.** Each step waits up to 0.3 s for the value to change; a step that
   changes nothing, or a failed action, ends the stepping (no endless loop); at most 200 steps.
4. **Overshoot.** Steps rarely land on the request (System Settings' volume moves by 1/16). After
   crossing it, the closer of the last two values is kept (one step back).
5. **Unverified result.** The result reports `slider {route, requested, value, steps}` with the
   value read back, not the value asked for. A slider with neither a settable value nor
   increment actions is `value_not_settable` (nothing sent), which names a drag (the drag sets
   the value at its end point). A settable value that did not read back within 0.3 s on a slider
   without increment actions is `value_not_confirmed`: the set may still apply, so the
   observation is used up.

`cua`'s `setValue(index, value)` takes a number or text. Checked in `bun e2e/batch.ts` ("a refusal
that sent nothing keeps its observation"): the fixture's step slider (value not settable, steps of
0.0625) goes from 0.75 to exactly 0.5 by increments, and the NSSlider to 60 by value.

### 11. Pointer input by app toolkit (OSWorld port, LibreOffice and GIMP; written before implementation)

Measured in the OSWorld lab (macOS 15.6.1, LibreOffice 25.2, GIMP 3.2) with the CLI and an MCP
client, then covered by stand-ins in `bun e2e/native-actions.ts`: this fixture's binary in bundles
that carry the library the worker detects.

1. **LibreOffice places a click at the real pointer.** VCL's macOS backend takes every click's
   position from `[NSEvent mouseLocation]` (vcl/osx/salframeview.mm, `sendMouseEventToFrame`),
   never from the event. A click posted to the process lands wherever the user's pointer is: every
   coordinate click of the three Calc episodes (1334ca3e, 0bf05a7d, 0a2e43bf) did nothing,
   `delivery: "foreground"` included, so no cell was ever selected and the typing went into A1.
   Found from the bundle's `Contents/Frameworks/libvclplug_osxlo.dylib` (25.2 merges the other
   libraries) or `libvcllo.dylib`.
2. **A cell or field is focused through Accessibility.** Calc lists its visible cells as
   `AXTextField`s titled with their address; setting `AXFocused` on one moves the cell cursor there
   (the Name Box reads it). A `macos_click` by `elementId` on a text-like element (text field, text
   area, combo box, search field, cell) of such an app does that, in the background, and reports
   `selection.route: "accessibility_focus"`. Not for radio buttons or check boxes: focused that way,
   LibreOffice's Zoom dialog radio stayed unselected.
3. **Other pointer input needs a foreground lease.** In the background, a coordinate click, a
   right-click, a drag, a scroll or a right-click context menu is refused before anything is sent
   (`pointer_requires_foreground`), with the routes that work. Moving the real pointer is
   foreground input (review of 90cee1b): `delivery: "foreground"` always runs it as a lease, also
   for an app already in front, so the user's foreground policy decides (refused under never,
   the idle wait under when_idle); the hardware pointer moves to each event's point (as a hover
   in a lease already does) and stays 150 ms after the input, since the app reads it when it
   handles the event, while the lease's input check stops the action if the user moves the mouse
   (`user_input_during_lease`); the lease puts the pointer back. `pointer.movedPointer` says so.
4. **A screenshot click goes to the screenshot's window.** x/y of a window screenshot's
   `captureId` are points the model saw in that window: the events name that window when it
   contains the point, even if another window of the app covers the point (before, the topmost of
   the app's windows there took them).
5. **GTK takes a click in its topmost window there.** GIMP's Preferences under its main window: a
   click at its "Theme" row, routed to Preferences, opened the main window's colour dialog (also in
   fbb548ca). Raising Preferences inside the action did not take (GTK kept the main window key and
   took the next click there, measured three times); a raise before a new screenshot does, once GTK
   has applied it, which can take a second. So for a GTK app (`libgtk-3.0.dylib`, `libgtk-4.1.dylib` or GTK 2's
   `libgtk-quartz-2.0.0.dylib` in the bundle; GTK apps run outside a bundle are not detected), a
   screenshot click whose window another window of the app covers at the point is refused before
   sending (`window_covered`, naming both windows), and `macos_window` raise waits up to 2 s until
   GTK reports the window focused (`gtkFocused`).
6. GIMP's windows expose no content to Accessibility (title-bar buttons only), so GIMP is screenshots,
   coordinate clicks, keys and menus; `macos_menu` works for both apps (GIMP > Settings…, View >
   Zoom > Zoom…).

## API

- `macos_type_text` gains `mode` (`insert` default, `replace`), `overwrite`,
  `disableSubstitutions`, `target: "focused"` and `textRoute` (`auto`, `accessibility`,
  `keys`, `value`: the whole value with the text at the caret). Results carry `typing`
  (`route`, `verified`),
  `replaced` (`previousText` up to 500 characters, `previousLength`, `previousTruncated`)
  and `substitutions` (the suspension and its restoration per key). New errors:
  `would_replace_content`, `replace_unsupported`, `replace_selection_failed`,
  `replace_not_confirmed`, `content_changed`, `substitutions_applied`, `ax_insert_unavailable`,
  `value_route_unavailable`, `insert_uncertain`, `no_focused_element`.
- `macos_click` and `macos_press_key` accept `target: "focused"`; the result names the element
  in `focusedTarget`.
- `macos_drag` accepts `points: [{x, y}, ...]` (2–20) instead of `x/y/to_x/to_y`.
- `macos_move {observationId, elementId | x,y, durationMs?, foreground?: "lease", pointerRoute?}`:
  hover. Returns `hover.appeared` (new app windows such as help tags, with their AX text),
  `hover.help` (the element's tool tip from AX) and `hover.route`. Refused with
  `hover_requires_foreground` (with `details.help`) for AppKit apps in the background, and
  `hover_window_not_visible` for windows off screen.
- `macos_context_menu {observationId, elementId | x,y, method?, path?}`: lists the menu's items,
  chooses `path` or closes the menu. Errors: `context_menu_not_shown`,
  `context_menu_already_open`, `context_menu_stuck`, `menu_item_not_found`,
  `ambiguous_menu_item`, `menu_item_disabled`.
- `macos_quit_app {app, force?, timeoutMs?}`: `status: "terminated"`, `method` (`menu`,
  `terminate_request`, `force_terminate`); `quit_blocked` with `details.blockers`, `quit_timeout`,
  `app_is_frontmost`, `app_protected`, `cannot_quit_self` (another worker instance or the agent's
  own process), `invalid_target` (this worker).
- cua: `typeText(text, {mode, overwrite, disableSubstitutions, target})`, `click({focused: true})`,
  `pressKey(key, {target: "focused"})`, `drag([[x,y], ...])`, `hover(target, {durationMs})`,
  `contextMenu(target, {path})`, `quit({force, timeoutMs})`.

### How the suspension is owned

1. The worker starts `--substitution-guard` (the same signed binary) and sends it the app's
   bundle ID. Sandboxed apps and apps without a bundle ID are skipped and reported.
2. The owner first restores any abandoned journal, then reads each key's exact app-domain
   value, writes the journal (`~/Library/Application Support/macos-computer-use/substitutions/
   <domain>-<owner pid>.json`, mode 0600, keys and prior values only), then writes `false` and
   reports `ready`.
3. The worker inserts and reads back, then closes the pipe. The owner restores each key that
   still holds `false` (absent keys are removed, any stored value comes back as it was), deletes
   the journal and reports per key `restored`, `preserved_user_change` or `restore_failed`.
4. If the worker dies, the owner sees EOF and restores at once. If the owner dies too, its
   journal stays; the next worker launch, or the next suspension, restores it. A journal whose
   owner is alive with the same start time is never touched.

## Experiment and decisions

Measured on macOS 27.0 (Apple M3 Max) with `e2e/NativeActionsFixture.swift`, launched with
`open -g` and never activated, through the MCP server and an isolated worker daemon. The
fixture's own preference domain is set like a user who has every substitution on
(`NS…`/`Web…` keys `true`, `NSAutomaticCapitalizationEnabled` the integer 1,
`NSAutomaticPeriodSubstitutionEnabled` absent), and the fixture registers a private Text
Replacement `zqx` → `zebra quartz` in its own process (NSSpellChecker's
`setAdditionalTextReplacementsDictionary:`, found in AppKit; fixture only), so the user's
replacements are never touched. Probe text: `"Hi" -- teh zqx ` (smart quotes, dash,
autocorrect, Text Replacement). Repeat with `bun e2e/native-actions.ts` (under the shared
E2E lock); the artifact's `substitutionTable` holds every row.

### Which route substitutes (background, nothing suspended)

| Field | Accessibility insertion (`AXSelectedText`) | Keys (per-process key events) | Whole value (`AXValue`) |
| --- | --- | --- | --- |
| AppKit `NSTextView`, flags from defaults | none | smart quotes, dash, Text Replacement | none |
| AppKit `NSTextView`, flags set in code | none | smart quotes, dash, Text Replacement | none |
| AppKit `NSTextField` (field editor) | none | Text Replacement | none |
| WebKit `<textarea>` | Text Replacement | Text Replacement | Text Replacement |
| WebKit `contenteditable` | Text Replacement | Text Replacement | Text Replacement |

WebKit never applied smart quotes or dashes here, although the fixture domain enabled them
before launch, and it applied Text Replacement to every change of editable content, a
whole-value `AXValue` set included.

Autocorrect (`teh` → `the`) never fired in these runs, with keys either: AppKit corrects
after a pause or on the next word, which a burst of key events does not give it.

### What the suspension reaches

Inside the fixture, at the moment the insert runs (`insert_context` events):

- `NSSpellChecker`'s class getters for quotes, dashes and spelling read the suspended
  app-domain values (`false`) live. `isAutomaticTextReplacementEnabled` stayed `true`: it
  does not follow the app domain.
- A text view created during the suspension starts with quotes and dashes off.
- Existing text views keep their flags (both the defaults-following and the explicit view
  reported every flag `true` while suspended), and keys still produced smart quotes, dashes
  and Text Replacement there. Distributed notifications with the setting names
  (`NSAutomatic…EnabledChanged`, `Automatic…Disabled`) reached the app but changed no view
  (probe in a scratch app, app domain only).

So the suspension only helps views and web views an app creates during the insert, and code
that asks `NSSpellChecker` at the time. Writing the global domain would not change existing
views either, and would change every app the user types in; it is never used.

Decisions:

- `disableSubstitutions` uses Accessibility insertion in front and behind (AppKit applied
  nothing through it), suspends the app domain for the duration (cheap, and it covers new
  views), and always reads the field back. A field that differs fails with
  `substitutions_applied` and `details.difference` (offset, expected and actual segments),
  so the caller never gets "dispatched" for text it did not ask for.
- Nothing rewrites a field after a detected substitution: in WebKit a corrected value would be
  replaced again, and rich editors would lose formatting. The caller gets the exact difference
  and decides.
- `textRoute: "value"` sets the whole value with the text at the caret. AppKit applied
  nothing through it, WebKit still applied Text Replacement; rich editors lose formatting, so
  it is explicit.

### Restoration

- After every one of the matrix's calls the fixture domain equalled the prior state exactly,
  including the absent key and the integer, and no journal remained.
- A key the "user" changed during the suspension (written to `2` while the insert was held)
  stayed `2` and was reported `preserved_user_change`; the rest were restored.
- Worker killed (SIGKILL) during an Accessibility insert that the fixture held for 4 s: the
  owner saw EOF and restored every key within 78 ms; the call failed with
  `worker_disconnected`, never success.
- Owner killed (SIGKILL) and then the worker: the keys stayed suspended with the journal on
  disk until the next request launched a worker, which restored them at launch and removed
  the journal.
- Found by the first version of that test: a stopped owner whose worker died received SIGHUP
  (its process group became orphaned) and exited without restoring. The owner now ignores
  SIGHUP and restores on EOF.

### Replace and the overwrite guard

- `mode: "replace"` on a field holding "Keep this text" without `overwrite` failed with
  `would_replace_content`, `details.previousText` = "Keep this text", and the field was
  unchanged. With `overwrite: true` it returned the same text and the field held the new text
  (Accessibility route, read back). An empty field needed no `overwrite`.
- 600 characters of content: `previousText` held the first 500, `previousLength` 600,
  `previousTruncated` true.
- A WebKit textarea was replaced and read back the same way.
- A focused secure field failed with `secure_field`; the error contains no part of its value
  and the field kept it.
- Found while measuring: a late `AXSelectedText` insert (the app answered after the worker
  had moved on) followed by the key fallback typed the text twice ("shortshort"). The new
  paths wait up to 0.5 s for an accepted insert to show, and an unanswered request waits up
  to 3 s and then fails with `insert_uncertain` instead of trying another route. The default
  `type_text` path now does the same (section 8 and "The default typing path" below).

### `target: "focused"`

On a focusable canvas without text APIs (`AXLayoutArea`, like a slide canvas):
`press_key {target: "focused"}` delivered the key and named the canvas in `focusedTarget`;
`type_text {target: "focused"}` fell back to keys (no AX text insertion there) and the canvas
received them; `click {target: "focused"}` used the canvas's `AXPress`. With focus on the
window itself the call failed with `no_focused_element`, and a focused secure field with
`secure_field`.

### Drag paths

A 5-point path delivered mouse-down at the first point, dragged events through every vertex
(10 per segment) and mouse-up at the last point, all within 2 pt, with the app inactive. One
point, 21 points (schema) and a point outside the windows (`outside_app_window`,
`details.index`) were refused before any input. Background AppKit views must accept the first
mouse (`acceptsFirstMouse`) to see a drag at all, as for any background click.

### Hover

Per-process mouse-moved events, routed to the window (5 per hover), reached the fixture's
window (`sendEvent:` saw every one), but none of AppKit's hover machinery ran: no tracking
area fired, whether `.activeAlways`, `.activeInActiveApp` or `.activeInKeyWindow`; no tool
tip window appeared after 2.5 s; and WKWebView reported no `mouseover`/`:hover`. AppKit drives
tracking areas from the window server's cursor, which per-process events never move.

Decisions:

- `macos_move` in the background on an AppKit app fails with `hover_requires_foreground`
  before anything is sent, with the element's tool tip (`AXHelp`) in `details.help`: the text
  an agent usually wants from a hover. An explicit `pointerRoute` still sends the events, for
  custom views that handle `mouseMoved:` themselves.
- Inside a foreground lease (`foreground: "lease"`, only when the user's policy allows it) the
  real cursor is warped to the point and the lease restores it afterwards (not verified here,
  see below).
- Chromium and Electron apps receive the per-process events (`confirmation: "unverified"`);
  for web pages the browser tools (`locator.hover()`) are the reliable route.

### Quitting

The fixture quit through its own ⌘Q menu item in the background in about 50 ms
(`method: "menu"`), with the frontmost app unchanged. A fixture with unsaved changes answered
the Quit with a "Do you want to save" sheet: the call returned `quit_blocked` with the sheet
in `details.blockers` (kind `app_sheet`, buttons Save, Don't Save, Cancel), nothing was
answered and the app kept running. `force: true` then force-quit it. The Dock
(`app_protected`) and the worker itself (`invalid_target`, the refusal every tool now gives
for the worker's own process; `cannot_quit_self` covers other worker instances and the
process running the agent) were refused before anything
was sent. A Quit press that the app never answers (it exits inside the request) counts as
dispatched; the result then depends on the process ending.

### Context menus in the background

| Route | Opened | Items read | Chose | App activated | Pointer moved | Menu on screen |
| --- | --- | --- | --- | --- | --- | --- |
| `AXShowMenu` on the element | yes, within ~40–130 ms | yes | `More > Gamma`, `Beta` | no | no | yes: a layer-101 menu window at the element, 64–138 ms in all |
| Right-click routed to the window (no ⌘) | yes | yes | `Beta` | no | no | yes, at the click point, ~40 ms |

- The open menu is not among the application element's children; it is found by
  hit-testing the new menu window (`foundBy: "hit_test"`). If no accessible menu appears, a
  menu window of the app is closed with Escape and the call fails with
  `context_menu_not_shown`.
- Every path closes the menu: choosing an item, `AXCancel`, or Escape. A disabled item fails
  with `menu_item_disabled` after closing it, and no `AXMenu` remained afterwards.
- The menu window is real and on screen, above other apps, at the target window's position,
  for the duration of the call (tens of milliseconds). It does not take focus or the pointer.
  Where it appears for a window on another display, Space or the Agent Desk was not measured.

### Verification (2026-10-16)

`bun e2e/native-actions.ts` passed 76 of 76 checks on macOS 27.0.1 with
`MACOS_COMPUTER_USE_E2E_FOREGROUND` unset
(`artifacts/native-actions-2026-10-16T20-36-29-812Z/result.json`): the substitution matrix
(5 fields × 3 routes, with and without `disableSubstitutions`), exact restoration after every
call, after a user change, a worker kill (79 ms) and an owner-plus-worker kill; the overwrite
guard; focused targets; drag paths; hover measurement and refusal; context menus by
`AXShowMenu` and right-click; quitting clean and dirty apps. The fixture was never active, the
user's frontmost app and the hardware pointer were unchanged, and the fixture's preference
domain was deleted at the end. Two foreground-only steps are listed under `unverified`.
`bun run e2e` passed on the same build (`artifacts/e2e-2026-10-16T20-38-28-658Z`).
After merging integration/build-out (c71039d), both passed again: 76 of 76
(`artifacts/native-actions-2026-10-16T22-10-53-924Z/result.json`) and `bun run e2e`
(`artifacts/e2e-2026-10-16T22-12-59-634Z`).

### The default typing path and the user's input during context menus (2026-10-17)

`bun e2e/native-actions.ts`: 87 of 87 checks passed,
`artifacts/native-actions-2026-10-16T22-51-08-534Z/result.json`. The same two typing checks on the
base build (`artifacts/native-actions-before-input-fixes-2026-10-16T22-23-27-814Z`):

| case (default `type_text`, no options) | before | after |
| --- | --- | --- |
| insert stalled 2.5 s, after a context menu | field "shortshort", reply ok | "short", reply ok (2.8 s) |
| insert stalled 13 s | field "latelate", reply ok | "late", `insert_uncertain` at 4.7 s; the insert landed once afterwards |

Both doublings came from the same mechanism: the insert timed out, the fallback's role read
timed out too, and keys followed the late insert. The first context menu had also lowered the
worker-wide AX timeout to 0.5 s, which made the timeout likely; that is restored now.

The fixture held its next menu for 1 s, before showing it or while tracking it, and another
process (e2e/ExternalInput.swift) sent input to the fixture 300 ms into a call choosing "Beta":

| input | held | result | what the app did with the input |
| --- | --- | --- | --- |
| Control (modifier) | before / during | `user_interaction_active`, menu closed by the tool, nothing chosen | nothing |
| Escape | before | refused, closed, nothing chosen | closed the menu |
| Down, Return | before | refused, closed, nothing chosen | chose "Alpha" (the user's choice) |
| Down, Return | during | refused, closed, nothing chosen | nothing (the tool closed the menu first) |
| left click on the drag pad | before | refused, closed, nothing chosen (`menuSeen: false`) | dismissed the menu before it was seen |
| Control, list only | during | refused, no items as a success | nothing |

Every result named the source (`external_process`) and event type, and no AXMenu remained.
An earlier run chose "Beta" in the before/Control case before the monitor saw the input (the
event reached the monitor only when the stalled app took it): the call still failed and named
the choice (item 2 above). In one other run a plain list call was refused for input the monitor
saw while the menu was open, with no injector running; its source was not recorded then (the
source is reported now; the section-7 cases record such an interruption and run once more).
The quit cases now refuse the Dock and the worker without a consent prompt.

## Not verified

- **Chromium and Electron.** Substitutions, hover and context menus were not measured in
  Chromium: Chrome for Testing takes the foreground when it shows a window (measured in
  `e2e/chromium-input.ts`), and foreground steps do not run on the shared development Mac.
  Accessibility insertion reaches Chromium inputs through the existing confirmed fallback, and
  the readback applies there too, but its substitution behaviour is unmeasured.
- **Foreground-only steps.** Hover through a foreground lease (the warped cursor, tool tips in
  front) and the `app_is_frontmost` refusal need the fixture in front; they are skipped on this
  Mac and listed in the artifact's `unverified`.
- **Pages and Keynote.** `target: "focused"` was measured on the fixture's canvas (an
  `AXLayoutArea` without text APIs), not on Pages or Keynote, which are not installed here.
- **Sandboxed apps.** TextEdit, Pages, Notes and most App Store apps are sandboxed, so the
  suspension reports `unavailable_sandboxed` there (decided from the signature, not
  exercised end to end: a sandboxed fixture would create a container whose removal can raise
  the "access data from other apps" prompt).
- **Quitting through a quit request.** Every fixture quit used the app's ⌘Q menu item. The
  `terminate_request` fallback for apps without a Quit item, and whether macOS asks for
  Automation consent for it, were not exercised.
- **Hardware input during an open context menu.** Input from another process to the target is
  measured above. Whether a background app's menu tracking captures hardware keys or clicks
  meant for the user's own app was not tested: it needs hardware input, and injected HID events
  would reach the user's frontmost app.
- macOS releases other than this Mac's; the VMs belong to another session.
