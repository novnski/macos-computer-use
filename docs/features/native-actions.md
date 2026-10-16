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

## API

- `macos_type_text` gains `mode` (`insert` default, `replace`), `overwrite`,
  `disableSubstitutions`, `target: "focused"` and the diagnostic `textRoute`
  (`auto`, `accessibility`, `keys`). Results carry `typing` (`route`, `verified`),
  `replaced` (`previousText` up to 500 characters, `previousLength`, `previousTruncated`)
  and `substitutions` (the suspension and its restoration per key). New errors:
  `would_replace_content`, `replace_unsupported`, `replace_selection_failed`,
  `replace_not_confirmed`, `content_changed`, `substitutions_applied`, `ax_insert_unavailable`,
  `no_focused_element`.
- `macos_click` and `macos_press_key` accept `target: "focused"`; the result names the element
  in `focusedTarget`.
- `macos_drag` accepts `points: [{x, y}, ...]` (2–20) instead of `x/y/to_x/to_y`.
- `macos_move {observationId, elementId | x,y, durationMs?, foreground?: "lease"}`: hover.
  Returns `hover.appeared` (new app windows such as help tags, with their AX text).
- `macos_context_menu {observationId, elementId | x,y, method?, path?}`: lists the menu's items,
  chooses `path` or closes the menu.
- `macos_quit_app {app, force?, timeoutMs?}`: `status: "terminated"`, `method` (`menu`,
  `terminate_request`, `force_terminate`); `quit_blocked` with `details.blockers`, `quit_timeout`,
  `app_is_frontmost`, `app_protected`, `cannot_quit_self`.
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
WEBKIT_ROWS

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
- A single-line field (`AXTextField`, `AXComboBox`) holds plain text, so after a detected
  substitution its value is set back to the requested text once and read again
  (`typing.corrected`). Multi-line and rich editors are never rewritten automatically: that
  could drop formatting.
- `textRoute: "value"` sets the whole value with the text at the caret. AppKit applied
  nothing through it; rich editors lose formatting, so it is explicit.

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

## Not verified

- **Chromium and Electron.** Substitutions, hover and context menus were not measured in
  Chromium: Chrome for Testing takes the foreground when it shows a window (measured in
  `e2e/chromium-input.ts`), and foreground steps do not run on the shared development Mac.
  Accessibility insertion reaches Chromium inputs through the existing confirmed fallback, and
  the readback applies there too, but its substitution behaviour is unmeasured.
- **Foreground-only steps.** Hover through a foreground lease and the `app_is_frontmost`
  refusal need the fixture in front; they are skipped on this Mac and listed in the artifact's
  `unverified`.
- **Pages and Keynote.** `target: "focused"` was measured on the fixture's canvas (an
  `AXLayoutArea` without text APIs), not on Pages or Keynote, which are not installed here.
- **Sandboxed apps.** TextEdit, Pages, Notes and most App Store apps are sandboxed, so the
  suspension reports `unavailable_sandboxed` there (decided from the signature, not
  exercised end to end: a sandboxed fixture would create a container whose removal can raise
  the "access data from other apps" prompt).
- **Quitting through a quit request.** Every fixture quit used the app's ⌘Q menu item. The
  `terminate_request` fallback for apps without a Quit item, and whether macOS asks for
  Automation consent for it, were not exercised.
- **The user's own input during an open context menu.** Whether the user's clicks or keys
  reach the menu while it is open (for the few hundred milliseconds the tool keeps it open)
  was not tested: it would need hardware input.
- macOS releases other than this Mac's; the VMs belong to another session.
