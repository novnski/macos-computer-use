# Capture privacy verification history

Moved from [capture privacy](capture-privacy.md) unchanged.

## Historical verification before approval removal (macOS 27.0.1, Apple M3 Max, two displays, background only)

Historical evidence from 2026-10-16, before app-approval removal: the category-denial
case below describes that old build. Current coverage uses an explicit user app block
and is recorded in [the 2026-10-17 audit](../AUDIT-2026-10-17.md).

`bun e2e/capture-privacy.ts` under the suite lock: 61 passed, 0 failed
(`artifacts/capture-privacy-2026-10-16T22-56-32-000Z/result.json`, images and the recording
next to it). Fixtures: a green window with a plain and a secure text field (granted through the
test-only path), a magenta finance-category window over it (denied by consent) and a blue
window on the test never-capture list. Pixels are measured with `e2e/PixelProbe.swift`.

- Window screenshot, paired capture (`macos_observe {includeScreenshot}`), `cua`
  `getScreenshot()`, `macos_zoom` and OCR: the field is `#787878` in every image, `redactions` is 1
  (scan or validated observation), the plain field's text is still there and read by OCR, and no
  OCR line contains the secret.
- Never-capture app: screenshot, paired capture, OCR, recording and a visual wait refused with
  `capture_excluded` (`user_list`) while its accessibility tree stays readable; `macos_consent`
  reports it and the defaults (1Password and Passwords as `password_manager`, Keychain Access as
  `keychain`). Adding the granted app to the list after a capture makes zoom refuse; removing it
  lets captures resume.
- Consent-denied app: `consent_denied` (`default_denied_category`).
- Display capture: only the granted fixture is listed and drawn (the image is saved only after
  that check), no magenta or blue pixel anywhere, the granted window shows whole where the
  denied window covers it, desktop and menu-bar areas are `#28282C`, the field is filled, bounds
  are the display's points, JPEG and `maxLongEdge` apply, zoom works on it and refuses a
  `windowId`, `app` with `displayId` and an unknown display are refused.
- Recording (asset writer): 26 of 26 frames masked, no stale frame skipped; video frames at 0.3,
  1.2 and 2.2 s show the field filled; `recording_output` is refused; the stop result links the
  file (`resource_link`, `video/mp4`).
- Cost: the window scan of the fixture took 0.8 ms (5 elements); window screenshot 108 ms end
  to end; display capture 108 ms.

The first run (`artifacts/capture-privacy-2026-10-16T22-38-20-985Z`) caught a real defect:
`SCContentFilter(display:including:)` drew the included window at the display's origin on this
macOS, so the fill was at the field's true position while the field's bullets showed elsewhere.
Display captures are now composited from per-window captures (How it works).

After merging integration/build-out (app rules off by default; 47b5765), the suite runs both
modes and always narrows display captures with `apps` to fixture bundle IDs (plus the worker's,
to show it stays out): 70 passed, 0 failed (`artifacts/capture-privacy-2026-10-16T23-38-38-781Z`).
With rules on only the granted fixture is drawn; with rules off the finance fixture is drawn too,
while the never-capture fixture and the worker are not, the secure field is still filled, and
no image ever contains a window outside the fixture list.

`bun run e2e:browser-features` adds "recording and tab screenshots fill the password input":
GIF frames and a masked tab screenshot show the field as `#787878` (100 % of its pixels), while
an unmasked Playwright screenshot of the same page shows the field (0.1 % fill). One run
(`artifacts/browser-features-2026-10-16T23-39-16-241Z`) found the first GIF frame unfilled: the
screencast's first frame was composited before the sheet was painted. Recordings now wait two
animation frames (at most 300 ms) before starting the screencast.

Not verified here: secure fields inside web content (WebKit/Chromium password inputs report the
same subrole, but no browser fixture ran), very large trees hitting the scan bounds, the Apps
view checkbox pressed through Accessibility (the suite writes the same store key in the test
domain), timeline thumbnails (off by default), and notification banners or other apps' menu
extras in a display capture (left out by the same owner check; not provoked on this Mac).
