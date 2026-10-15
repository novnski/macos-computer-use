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

## Explicit boundaries

- Codex's in-app browser, MCP Apps panels, and `plugin://` tab mention IDs belong
  to the host application. They cannot be resolved independently; select Chrome
  tabs by browser ID, tab ID or exact URL instead.
- Background event routing includes undocumented macOS event fields and
  `CGEventSetWindowLocation`. It is isolated and tested on this Mac, not promised
  across all OS releases or apps. Protected windows and secure inputs remain
  subject to macOS restrictions.
- Background native rich-text clipboard formats and arbitrary app-specific menu
  shortcuts need broader real-app coverage; plain-text background paste is tested.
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
