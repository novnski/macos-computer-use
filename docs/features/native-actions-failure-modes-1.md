# Native actions: Failure modes, written before implementation, part 1 of 2

Part of [Native actions](native-actions.md).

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
4. The window is on another Space, minimized or hidden: without a lease there is nothing to
   hover; refuse with `hover_window_not_visible` instead of sending events to an invisible
   window. A foreground lease switches to the window's Space first, as a click does, and must
   see the window on screen before it creates any event, or it fails with
   `foreground_pointer_preparation_failed` and restores the user. A minimized window is refused
   before the lease starts.
5. Hover state lingers: a background app never learns that the real pointer left, so a hover
   menu or highlight can stay. Document it; a later move to a neutral point clears it.
6. A path of moves enters other views on the way and opens their hover UI: the path is short
   (from 8 pt before the point), inside the same window.
7. Under a foreground lease the user's pointer and app are restored; the hover effect ends
   when the app is deactivated. The lease result carries anything read during the hold.
8. A help tag (tool tip) appears as another window of the app: never captured outside the
   app; its text comes from AX of that app only. macOS 27 exposes no text on the `AXHelpTag`
   element (value, title, description and help are absent, and it has no children), so
   `hover.appeared[].text` is omitted there and `hover.help`, the hovered element's `AXHelp`,
   carries the tool tip. The target's `AXHelp` is never reported as the popup's own text.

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

