# Parity and validation

This project reconstructs the portable desktop/browser computer-use behavior.
It is not the original app and does not claim byte-for-byte implementation parity.

The latest [verification record](VERIFICATION-2026-10-16.md) covers the installed
build, direct Claude and Executor calls, concurrent tasks, per-app Stop and the
capture-consent correction. The [feature/address map](research-map/README.md)
preserves the complete audited inventory and explicit partial/out-of-scope items.

| Area | Current implementation and evidence |
| --- | --- |
| MCP compatibility | `js`, `js_reset`, persistent `cua` API and direct desktop tools; configured Claude MCP reports Connected. |
| Reading apps | Accessibility trees, stable numeric IDs, differences, fresh-target validation, secure-value redaction and bounded traversal. |
| Writing | AX actions/value changes, text selection, Unicode input, clipboard paste with restoration, key chords, timed/modifier clicks, drag and scroll. |
| Background work | PID-targeted input, synthetic focus and window-local routing; native E2E verifies foreground and hardware-pointer independence. |
| Screenshots/images | ScreenCaptureKit window streams, image content through MCP, emitted bytes across JavaScript realms, screenshot-coordinate mapping. Saved fixture and browser images visually inspected. |
| Feedback | Recovered native cursor geometry, click animation, task-lifetime menu status, native macOS sharing indicator, pause/stop controls. |
| Browser | Background CDP through the extension, selected-tab scope, Playwright locators, AX tree/targets, screenshots, cursor badge, tab groups and task cleanup. |
| Onboarding | Per-permission status, draggable bundle, Finder fallback, Settings links, animated accessory and return, Reduce Motion, optional Chrome connection flow. |
| Stable identity | Certificate-signed app installed at a fixed path; unchanged designated requirement and live grants verified after rebuilding and relaunching. |
| Stability | Rejected JS evaluations return promptly; genuine hangs reset without replay. Daemon process lock prevents competing launches from removing a live socket. |

## Evidence from 2026-10-15

- Runtime regression E2E: `artifacts/runtime-1792082602385/result.json`.
- Installed native E2E: `artifacts/e2e-2026-10-15T17-04-49-900Z/result.json`.
- Browser onboarding/background E2E: `artifacts/browser-2026-10-15T16-42-53-666Z/result.json`.
- GUI plus two-client startup E2E: `artifacts/lifecycle-1792083888121/result.json`.
- Executor gateway: the existing user/local connection returned both permissions
  true from the installed worker. No duplicate connection was created.
- Final native setup: `artifacts/parity-final/setup-ax.txt` and `setup.png`.
- Expanded native flow: 56 recorded steps, background clipboard paste and window
  screenshot, unchanged foreground/pointer, foreground activation, and zero
  attempted system beeps. The paste path avoids cached AppKit menu validation
  for editable plain-text selections.
- Native helper interaction: disabling only this app's Accessibility grant showed
  the missing state, an unfinished drag kept it pending, and restoring the grant
  automatically returned to setup. Corrected helper layout visually verified.
- Claude fresh-client discovery: all 18 tools connected; model/image verification
  blocked by `Failed to authenticate: OAuth session expired and could not be refreshed`.
- Actual Chrome profile: extension installed through Load unpacked; extension page
  returned Connected to your Mac; native setup returned Chrome Connected.
- Permission migration: old macOS records contained ad-hoc CDHash requirements.
  Removed and re-added the signed app through System Settings; Screen Recording
  remained enabled after Quit & Reopen and Accessibility returned automatically
  to setup with Done enabled. Later changed builds kept both live grants.

Artifacts stay local and are not committed. Their scripts are committed so the
results can be reproduced. A passing fixture run does not establish behavior in
every third-party app or every macOS version. This run used macOS 27.0.1 and Node 25.6.1.

## Independent review fixes (2026-10-15)

The review of f8b1a39 is in `artifacts/review-20261015T172949Z/REPORT.md`; its probes
are reproducible from `artifacts/review-20261015T172949Z/probes/`. Corrections:

- Earlier "zero attempted beeps" evidence was not meaningful: an `NSBeep` interposer
  cannot see AppKit's internal alert calls. The fixture now counts AppKit's unhandled
  `keyDown` (`noResponder(for:)`), which is what plays the sound.
- The earlier "background clipboard paste" step used the Accessibility selected-text
  route; synthetic ⌘V never ran an app's Paste command in the background or front.
- The synthetic `applicationActivated` event sent before background input left the
  app unable to run its own menu shortcuts afterwards, so the user's ⌘V/⌘C played the
  alert sound. Only the reference's key-focus event (type 21, subtype 0x8000) is sent now.

Now verified by `bun run e2e:native` (75 steps): windows on another Space while a
full-screen app is in front (observe, capture, click), observations without the menu
bar, AX text entry in the background, refusal of keys that would only beep, secure-field
refusal, formatted paste in front keeping bold after background work, clipboard
restored, screenshots sized to the resized window, and the menu-bar item hidden when
idle. Chromium background typing and paste are verified by
`probes/probe-chromium-native.ts`; menu-bar visibility by `screens/statusitem-active.png`.

Second pass (same day), verified by the extended suites:

- Browser: menu Pause closes existing CDP connections, so no queued input runs after the
  user paused (`e2e:browser` asserts nothing lands more than 1 s later); tab bindings
  reconnect on the next call after Resume without `js_reset` and without replaying; page
  feedback is removed when a client disconnects; tab screenshots exclude the activity
  cursor; the extension reconnects with backoff after its native host exits.
- Runtime: `js_reset` restarts the JavaScript process (earlier timers stop); large
  `timeout_ms` values no longer fire at once; errors keep their message; the full console
  API is available; `emitImage` derives the MIME type from the bytes and rejects non-images;
  the runtime uses the server's Node.
- Worker: other clients are answered while one client's action waits, and conflicting
  input is refused with `action_busy`; clients and the installer replace an idle worker
  running an older build; an abandoned launch lock is recovered; "Stop" ends active tasks.

Third pass (after an independent review of 22d419f): timer errors no longer return a
cell while its code keeps running, and leftover background work cannot act; retained
browser bindings follow a restarted native helper (new port and token) and
`tab.playwright` refuses an interrupted page; the menu-bar item stays for the whole task
(not 30 s after the last call); `emitImage` validates image structure (PNG fully
decompressed; JPEG/GIF/WebP walked segment by segment, pixel data not decoded).
Remaining limit: an error from a non-timer callback inside a cell (for example an event
listener) still ends the cell; the code after it can no longer act on apps or tabs, but
other side effects, such as file writes, are not prevented.

Fourth pass (after an independent review of e232c55, which showed that the third pass's
guard did not cover saved Playwright objects or tab creation, verified by `e2e:browser`
and `e2e:runtime`):

- The late-work guard is checked at every call, not when an object is obtained. Each
  Playwright object a cell receives (page members, locators including saved ones and
  `all()` results, frames, keyboard, handles, saved methods) checks that its cell is
  still running; a later running cell may keep using the same objects. Handlers
  registered with `on`, `route`, `waitForEvent` and similar run in the registering
  cell's context and receive guarded objects, so they cannot act once that cell
  returned. Register handlers in the cell whose actions trigger the events: a dialog
  handler left from an earlier cell cannot accept the dialog, so the page waits.
- `createBrowserTab` is refused before the tab is opened; a tab action that had to
  reconnect checks again before acting.
- `emitImage` bounds the decoded PNG size from the header before allocating anything
  proportional to the image. JPEG needs frame components, the quantization tables they
  use and scans with data through EOI; GIF needs a color table, an LZW code size of 2–8
  and data for every image; WebP needs a valid VP8/VP8L bitstream header (animations
  also need an ANIM chunk and an image in every frame).

Limits recorded at the fourth review (resolved items are identified below):

- Compressed pixel data (JPEG entropy-coded data, GIF LZW, VP8/VP8L) is not decoded: a
  structurally complete image whose compressed data is corrupt is accepted. A GIF without
  its trailer is rejected, although some decoders display one.
- The guard is not a sandbox. Cell code has full Node access: after a non-timer
  callback error the cell's continuing code can still write files, and code could
  open its own connections (for example its own CDP client), which bypass `cua`.
- At this review point, the check ran only when a call started. The feature pass below
  now drains issued calls before returning either success or error; timeout still has an
  explicitly uncertain outcome.
- This review found that a second CDP client did not learn existing execution contexts.
  The feature pass below fixes context replay, including deduplication and expiry on
  navigation, Pause/Resume, and helper restart.

## Feature sweep additions (2026-10-16)

The full local audit is `research/feature-audit-20261015/REPORT.md`; its ledger
contains 220 API/contract rows and distinguishes portable additions from host-only,
partial and unverified behavior. The public contracts are in
[BROWSER-API.md](BROWSER-API.md).

- Browser/user tab collections, history, session naming, clipboard, visible DOM,
  coordinate controls, current dialogs, logs and capability discovery are present.
  Point inspection, annotated screenshots and bounded media exports are included.
- The evaluator and native/browser service run in separate Node processes. Remote
  handles retain object identity; callbacks retain their originating cell. Issued
  calls and Promise-valued image emissions settle on success and error. Reset
  terminates both children. Common synchronous event metadata remains usable.
- Clipboard operations use a signed, independent AppKit helper without activating
  a browser tab. The E2E test round-trips text, HTML and PNG and restores the original
  clipboard. Selected-tab authorization and the operator Pause check precede dispatch.
- Dialog-opening actions report `dialog_pending`; the next cell can inspect and
  resolve the current dialog without replay. Closed/stale dialog tokens are rejected.
- CDP context inventory is validated and deduplicated for each client. Tab-close
  events use protocol target IDs and close the corresponding Playwright page.

Verification:

- `artifacts/surfaces-1792103350237/result.json`: 47 MCP calls; browser inventory,
  object/service bindings, unawaited work, callback metadata, DOM and stale IDs,
  log filters, media bytes, dialogs, CDP cursors, viewport/history, typed clipboard,
  screenshots and tab creation/close. `surfaces.png` is the final fixture image.
- `artifacts/browser-2026-10-15T22-29-16-728Z/result.json`: existing browser regression,
  including Pause/Resume, saved object and callback guards, cleanup and helper restart.
- `artifacts/e2e-2026-10-15T22-26-23-524Z/result.json`: 77 native records, with the
  worker launched from this project's build bundle (`a09a647d293eee3f`) and both live
  macOS grants true. The worker was restarted only after confirming zero active
  sessions; an earlier process kept running across repeated rebuilds and returned
  empty AX trees despite its permission-status response. A fresh process passed.
- `artifacts/runtime-1792103477416/result.json`: runtime regression plus output
  draining, named output replacement, distinct evaluator/service PIDs and proof that
  reset terminates both old children before starting a fresh evaluator.

The independent native intervention/requery state machine is now implemented and
verified with OS-delivered external-process input; see
[F-INTERVENTION](research-map/FOLLOWUPS.md#f-intervention-app-scoped-input-interruption-and-explicit-recovery).
Physical hardware validation and exact reference timing remain unverified.

Native state and screenshots now share one validated request, with OCR, changing-UI,
multiwindow and resize evidence in
[F-COHERENCE](research-map/FOLLOWUPS.md#f-coherence-one-validated-native-stateimage-request).
This validates observable state; it does not claim an atomic OS snapshot.

Native formatted paste now acknowledges lazy data requests, verifies editor changes,
waits for notification-aware quiet and restores through an independent clipboard
owner, including worker crash recovery; see
[F-PASTE](research-map/FOLLOWUPS.md#f-paste-consumption-settling-and-clipboard-ownership).

File chooser/multipart uploads and original-response/Blob downloads now have real
extension/MCP evidence, including large binary files, ownership and interrupted
transfers; see [F-TRANSFERS](research-map/FOLLOWUPS.md#f-transfers-browser-files-and-prompt-free-test-startup).
These produce verified local artifacts and do not reproduce Chrome's download shelf.

Remaining limits from the full audit include custom reference REPL lexical semantics
and provider-dependent content exports. The reference's host approval,
lock-screen, optional audio, IAB/MCP Apps and adjacent Calendar/Messages/Skysight
services are not advertised as portable implementations.

## Explicit boundaries

- Codex's in-app browser, MCP Apps panels, and `plugin://` tab mention IDs belong
  to the host application. They cannot be resolved independently; select Chrome
  tabs by browser ID, tab ID or exact URL instead.
- Background event routing includes undocumented macOS event fields and
  `CGEventSetWindowLocation`. It is isolated and tested on this Mac, not promised
  across all OS releases or apps. Protected windows and secure inputs remain
  subject to macOS restrictions.
- Wheel scroll distance is approximate: AppKit smooths and accelerates synthetic wheel
  events (300 px requested scrolled about 700 px), and precise/phased events posted to a
  process were not delivered. `macos_scroll_to` scrolls accessible scroll areas exactly
  through their scroll bars, reveals elements and pages, with readback
  ([precise AX scrolling and menus](features/ax-actions.md)).
- Formatted paste and app-specific shortcuts without a menu command need the app in
  front: macOS does not run a background app's key equivalents for synthetic input.
  Enabled menu commands run in the background through `AXPress` (`macos_menu`, and
  `press_key` for matching shortcuts). A background app validates its menus without a
  key window, so commands that act on its focused content (Copy, Paste, Undo) stay
  disabled; no tested public route enables them without activation. These requests
  fail explicitly.
- Typing safeguards, `target: "focused"`, drag paths, hover, background context menus and
  quitting are covered by [native actions](features/native-actions.md). Substitution
  suspension writes only the target app's own preference domain (never the global one), so it
  cannot reach sandboxed apps or text views that already exist; Accessibility insertion and
  read-back verification are the guarantee there.
- `AXManualAccessibility` is set so Electron apps expose their accessibility tree. Verified
  against an Electron 43 fixture (docs/features/marks.md): the switch is accepted and the web tree
  is present on the first observation. With the window covered by other windows, Chromium keeps
  the tree and runs AXPress but stops repainting and dropped background clicks and typing;
  observations of Chromium apps report the covered share. The Agent Desk case is not verified.
- Pixel-identical proprietary artwork and original transition timings are not
  claimed. The native helper reproduces the interaction with original artwork
  for this app. A real cross-app drag into the permission list has not yet been
  verified; the equivalent Finder/Add flow and automatic grant recognition were.
- The generic MCP protocol does not notify servers when every client finishes a
  conversational turn. Clients must call `turn_ended` or disconnect. Browser
  transport interruption has a bounded cleanup grace period.
- Menu pause now gates browser commands and sends stop/cleanup to connected
  extensions. The latest browser suite verifies the normal gated route; the
  menu-click pause/resume path still needs a dedicated interaction regression.
- The signed build is suitable for this Mac's local installation. Public
  distribution still requires an appropriate Developer ID/notarization workflow.

## Live activation follow-up (2026-10-16)

The restarted Claude session reports macOS Computer Use connected with 18 tools, and the
installed Chrome extension was reloaded. The normal-profile live run passed 41
recorded steps with clipboard restoration and all pre-existing tabs preserved
(`artifacts/live-activation-20261016/result.json`). The run found one additional
missing reference behavior: focus emulation on debugger attachment. It is now
implemented, rebuilt and verified by both the browser regression suite and the
live run. Native input code was unchanged in this follow-up.

The live report also records the protected 1Password-frame interruption and
Executor's per-call stdio state loss. The successful fixture opted only its dummy
input out of password-manager autofill. These limits remain separate from the
passing feature checks; no global password-manager setting was changed.
