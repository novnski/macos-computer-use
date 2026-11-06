# Typing safeguards, focused target, hover, drag paths, quit and context menus

Native gaps from the competitive report (recommendation 6 and section 5): Claude's
background tools have `disable_substitutions`, an `overwrite_existing` guard,
`target: "focused"`, drag paths and (in full-screen mode only) hover and context menus;
Codex can quit apps. This page covers our versions of those. Element search, screenshot
scale/zoom, batching and whole-display capture are other pages.

## Failure modes, written before implementation

Moved to its own files, because this file has a size limit:

- [1. Suspending substitutions (`disableSubstitutio to 8. The default typing path (follow-up, written b](native-actions-failure-modes-1.md)
- [9. Context menus and the user's own input (follo to 11. Pointer input by app toolkit (OSWorld port, ](native-actions-failure-modes-2.md)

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
  hover. Returns `hover.appeared` (new app windows such as help tags, with their AX text where
  the system exposes any),
  `hover.help` (the element's tool tip from AX) and `hover.route`. Refused with
  `hover_requires_foreground` (with `details.help`) for AppKit apps in the background, and
  `hover_window_not_visible` for windows off screen when there is no lease.
- `macos_context_menu {observationId, elementId | x,y, method?, path?}`: lists the menu's items,
  chooses `path` or closes the menu. Errors: `context_menu_not_shown`,
  `context_menu_already_open`, `context_menu_stuck`, `menu_item_not_found`,
  `ambiguous_menu_item`, `menu_item_disabled`.
- `macos_quit_app {app, force?, timeoutMs?}`: `status: "terminated"`, `method` (`menu`,
  `terminate_request`, `force_terminate`); `quit_blocked` with `details.blockers`, `quit_timeout`,
  `app_is_frontmost`, `app_protected`, `cannot_quit_self` (another worker instance or the agent's
  own process), `invalid_target` (this worker). After dispatch only the retained process handle or
  `ESRCH` proves `terminated`. An identity read can fail or differ while a process exits; the first
  such code is reported as `exitIdentityRead`, and a process still alive at the deadline replies
  `system_action_outcome_unknown` with that code. Stop, Pause, intervention and cancellation still
  end the wait at once, also as unknown, and nothing is sent again.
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

Moved to its own file, because this file has a size limit:

- [Full section](native-actions-experiment.md)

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
