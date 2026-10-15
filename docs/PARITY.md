# Parity and validation

This project reconstructs the portable desktop/browser computer-use behavior.
It is not the original app and does not claim byte-for-byte implementation parity.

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

## Explicit boundaries

- Codex's in-app browser, MCP Apps panels, and `plugin://` tab mention IDs belong
  to the host application. They cannot be resolved independently; select Chrome
  tabs by browser ID, tab ID or exact URL instead.
- Background event routing includes undocumented macOS event fields and
  `CGEventSetWindowLocation`. It is isolated and tested on this Mac, not promised
  across all OS releases or apps. Protected windows and secure inputs remain
  subject to macOS restrictions.
- Scroll distance is approximate: AppKit smooths and accelerates synthetic wheel events
  (300 px requested scrolled about 700 px), and precise/phased events posted to a process
  were not delivered.
- Formatted paste and app-specific shortcuts without a menu command need the app in
  front: macOS does not run a background app's key equivalents for synthetic input,
  and its menu items stay disabled until validated. These requests fail explicitly.
- `AXManualAccessibility` is set so Electron apps expose their accessibility tree; this
  follows Electron's documented switch and is not yet verified against a real Electron app.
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
