# Native actions: Experiment and decisions

Part of [Native actions](native-actions.md).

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
answered and the app kept running. `force: true` then force-quit it. The Dock and Finder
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

