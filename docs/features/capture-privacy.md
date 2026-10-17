# Capture privacy: display captures, secure-field redaction, never-capture apps

Three changes keep pixels of things the user did not hand to the agent out of every image the
worker produces:

- `macos_screenshot {displayId}` captures a whole display but shows only the windows of apps this
  user has not explicitly blocked and that are not excluded from capture. Everything else, including the wallpaper, is a
  neutral fill.
- Secure text fields are filled before any image leaves the worker: window and display
  screenshots, paired captures (`macos_observe {includeScreenshot}`, `cua` screenshots), zoom,
  OCR input, session recordings and activity thumbnails. Every capture reports how many regions
  it filled.
- Apps on the never-capture list (password managers and Keychain Access by default, plus any
  app the user adds) are never captured at all, independently of tool approval in the host.

Code: `native/CapturePrivacy.swift`, `native/DisplayCapture.swift`, small hooks in
`native/Capture.swift`, `native/Worker.swift`, `native/Observation.swift`,
`native/TextRecognition.swift`, `native/SessionRecording.swift`, `native/Timeline.swift`,
`native/ConsentApps.swift`; `src/server.ts` (schema). E2E: `e2e/capture-privacy.ts`.

## Failure modes, written before implementation

### Display capture

1. **An app the session may not use shows up.** Windows are chosen, not excluded: the
   ScreenCaptureKit filter lists the exact windows to draw (`SCContentFilter(display:including:)`),
   so a window that is not on the list, including one that opens during the capture, is never
   drawn. A window is listed only when its owning app is not explicitly user-blocked and is not on
   the never-capture list. Tool approval belongs to the MCP host; a display capture never adds
   an approval prompt.
2. **The worker's own windows** (agent cursors, notices, privacy settings, setup, timeline)
   are owned by the worker process, which the worker always protects, so they are never listed.
3. **Menu-bar extras, notification banners, the Dock, the menu bar and system overlays**
   belong to other processes (Control Center, NotificationCenter, Dock, Window Server). They
   are drawn only if their owning process is itself granted; a granted app's own menu-bar extra
   or popover is drawn because it belongs to that app.
4. **The desktop shows the wallpaper or desktop icons.** Desktop windows are never listed and the
   stream's background colour is a neutral fill (`#28282C`), so uncovered areas are that colour.
   Window shadows are dropped.
5. **Overlapping windows.** A granted window under an excluded one is drawn whole (the excluded
   window is simply not composited); the result never shows the excluded window's pixels.
6. **No granted windows on the display.** The result is a valid image of the fill colour with an
   empty `windows` list, not an error, so "nothing to show" is visible to the agent.
7. **Unknown or inactive display.** `display_not_found` with the active display IDs from
   `macos_layout`.
8. **Ambiguous request.** Exactly one of `app` and `displayId`; both or neither is
   `invalid_input`. `windowId` only with `app`.
9. **Coordinates.** `bounds` is the display's frame in global screen points and
   `pixelsPerPoint` maps returned pixels to points with the window-capture rule
   (`x = bounds.x + px / pixelsPerPoint`). The same image options (`maxLongEdge`, `maxPixels`,
   `scale`, `format`, `quality`) apply, and `macos_zoom` works on a display capture in screen
   points or image pixels. A zoom that names a `windowId` is refused (`capture_mismatch`): the
   last capture is a display.
10. **Which windows were drawn.** The result lists every drawn window (window ID, app name,
    bundle ID, pid, bounds in points) and counts left-out windows and apps without naming them
    (`excluded.windows`, `excluded.apps`, `excluded.neverCapture`).
11. **Spaces and full-screen apps.** Only windows on screen on that display now; a window on a
    Space that is not shown is not drawn (ScreenCaptureKit has no pixels for it).
12. **Permissions.** Screen Recording missing: `screen_recording_permission_required`.
    Accessibility missing: refused with `accessibility_permission_required`, because secure
    fields cannot be found without it (item 17).
13. **The user's apps in test images.** The E2E suite refuses to save a display image whose
    `windows` list contains anything but fixture bundle IDs.

#### Current approval model (2026-10-17)

The [MCP host owns tool approval](approval-model.md). Every capture omits worker UI, explicitly
blocked apps and never-capture apps. The caller can narrow display captures with
`apps: [bundle ID, name or PID]`; this can never add an excluded window. A list that matches
no running app returns the neutral background. Legacy app-approval keys have no effect.

### Browser tab recordings and screenshots (revised 2026-10-17, before implementing)

29. **Tab recordings** (`tab.record`, CDP screencast to GIF) and **tab screenshots** (Playwright)
    come from the browser, not the worker, but show the same password fields. Recordings add a
    rule to the stylesheet they already inject (which hides the activity cursor) that paints
    `input[type=password]` as a solid `#787878` box with transparent text in the main document,
    with a script installed for future documents. The current document's rule is removed with
    the cursor rule when recording stops. Tab screenshots pass Playwright's `mask` for the
    same inputs in every attached frame, with `maskColor: #787878`.
30. **What this cannot cover in a browser:** password fields drawn without
    `type=password` (custom widgets) and closed shadow roots. Recording styles also do not
    reach existing iframe documents or open shadow roots; screenshot masks cover attached
    frames and open roots separately. Do not infer recording coverage from screenshot tests.
    Chrome's autofill background may stay visible behind the recording's transparent text.

31. **Nested screenshot surfaces (audit failure inventory).** A top-document locator
    does not reach password inputs inside iframes. Every screenshot entry point must
    mask password locators from every attached frame, including inputs in open shadow
    roots. E2E must measure the filled pixels in both locations and compare them to a raw
    control. Recording styles are a separate mechanism: their coverage must not be inferred
    from passing screenshot assertions.

### Secure-field redaction

14. **Which fields.** Elements whose subrole is `AXSecureTextField` (AppKit, WebKit and
    Chromium password inputs), the same test that sets `secure: true` in observations. Each
    field's frame plus 2 points on every side is filled with `#787878`, clipped to the image.
15. **Where the frames come from.** A paired capture (`observe_with_screenshot`, OCR, `cua`
    screenshots) uses its validated after-observation, so the frames are exact for the image.
    A plain window screenshot, a display capture, a recording and a thumbnail scan the window's
    accessibility tree for secure fields right after the pixels are captured (a field visible
    in the image still exists then; a scan before the capture could miss one that just
    appeared). Frames are mapped window-relative, so a window that moved between capture and
    scan is still covered at the right place.
16. **The scan is bounded** (6,000 elements and 400 ms per window, depth 40; one IPC per element
    through `AXUIElementCopyMultipleAttributeValues`). It does not descend into secure fields.
    When a bound is hit the image is still returned with the fields found so far, the
    focused element is checked separately, and the result says `redaction.complete: false`
    with the reason, so a partial scan is never reported as complete.
17. **No Accessibility permission.** Without it no field can be found, so window and display
    screenshots, recordings and thumbnails are refused rather than returned unredacted.
18. **Every image path.** The fill is applied to the full-density frame before it is encoded,
    retained for zoom, handed to OCR, written to a recording or saved as a thumbnail, so no
    later step can reach the unfilled pixels. Zoom reports the regions inside its crop.
19. **OCR in those regions.** The OCR input is the filled frame (and the existing OCR mask
    stays), so no line is recognised inside a secure field; `ocr.redactions` counts them.
20. **Count with every capture.** `redactions` (regions filled) and `redaction`
    `{complete, scanned, ms, source}` on window, display and zoom images, on
    `screenshot` of paired captures, on `ocr`, and on recordings (`redaction` with the most
    regions in one frame, masked frames and scans). Region frames in screen points are listed
    (`redactedRegions`) so the agent knows the grey box is a password field, not a bug.
21. **Recordings.** The `SCRecordingOutput` engine writes frames straight to the file, so it
    cannot fill anything: `engine: "auto"` now always uses the AVAssetWriter engine, which
    copies every frame before appending it, and `engine: "recording_output"` is refused with
    `recording_redaction_unsupported`. Field frames are rescanned every 250 ms on the main
    thread; frames arriving while the last scan is older than one second (the main thread is
    busy) are not appended (the previous frame repeats), so a stale mask never reaches the
    file. A field that appears or moves inside the window can be uncovered for at most one
    rescan interval (≤ 250 ms) in a recording; macOS draws secure text as bullets, so that is
    the field's length, never its characters.
22. **Frames of a recorded window used for screenshots** come from the recording's raw buffer
    and go through the same fill as any capture.
23. **Change-detection streams** (visual settle in waits) only hash quarter-resolution frames
    inside the worker; no image leaves it, so they are not filled. They are refused for
    never-capture apps (item 26).
24. **Fields not exposed to Accessibility** (custom-drawn password boxes, canvas apps) cannot
    be found by any public API. Not covered; documented here and in the README.

### Never-capture apps

25. **Default list.** Apps whose consent category is password manager or Keychain Access
    (`native/ConsentPolicy.swift`; includes 1Password, Bitwarden, Passwords, Keychain Access).
    The user adds an app with "Never capture" in its row in Apps…, or removes a default the same
    way; the choice is stored as `neverCapture` in the app's consent row in the worker's
    persistent defaults domain. No MCP method writes it (same protection as consent).
26. **Every capture path refuses** a never-capture app with `capture_excluded`
    (`details.reason`: `password_manager`, `keychain` or `user_list`): window screenshots,
    paired captures, OCR, recordings, visual waits, thumbnails (skipped silently, the entry
    keeps its metadata), and the sharing-indicator stream that observation starts (not started).
    Display captures leave its windows out and count them. Accessibility reads still work if
    consent allows them; the list is about pixels.
27. **The list changes after a capture.** Zoom re-checks the retained capture's app and
    refuses (and drops the capture) once that app is on the list. A running recording of an app
    added to the list stops with `stopReason: "capture_excluded"` at its next rescan.
28. **Test isolation.** The E2E suite writes `neverCapture` only into the test worker's own
    domain (`…worker.e2e`) and removes it afterwards; the user's domain is never touched.

## Interfaces

- `macos_screenshot {displayId, apps?, scale?, maxLongEdge?, maxPixels?, format?, quality?}`:
  one display (IDs from `macos_layout`). Exactly one of `app` and `displayId`; `apps` (1–50
  bundle IDs, names or PIDs) only narrows a display capture. The text block
  carries the usual image metadata (`pixelWidth`/`pixelHeight`, `sourcePixelWidth`/`Height`,
  `bounds` = the display in global screen points, `pixelsPerPoint`, `capturedAt`, `captureId`),
  `displayId` (and `windowId: null`), `windows` (each drawn window: `windowId`, `pid`, `app`,
  `bundleId`, `bounds`, `layer`), `excluded {windows, apps, neverCapture, notRequested}`,
  `appRules` (`off` by default: every app but the worker and never-capture apps; `on`: only
  apps this session may use), `background` (`#28282C`) and `coordinateSpace: "screen-points"`.
- Browser: tab recordings paint `input[type=password]` through their injected stylesheet;
  `getScreenshot()` and `screenshot()` of a tab pass Playwright's `mask` for the same inputs
  (`src/browser-privacy.ts`).
- Every image (window, display, paired, zoom) reports `redactions` (regions filled),
  `redactedRegions` (screen points) and `redaction {complete, scanned, ms, source, fill,
  reason?}`; `source` is `observation` (paired captures) or `scan`. `reason` when incomplete:
  `node_limit`, `time_limit`, `depth_limit`, `window_not_matched`, `window_not_accessible`,
  `window_resized`. Zoom reports the regions inside its crop.
- OCR: `ocr.redactions` (and the existing `ocr.maskedSecureFields`).
- Recordings: `redactions` (most regions in one frame) and `redaction {maskedFrames,
  staleFramesSkipped, maxRegions, scans, incompleteScans, currentRegions, fill,
  lastIncompleteReason?}`; `engine` is always `asset_writer`, and `capabilities.engines`
  lists only it.
- Codes: `capture_excluded` (`details.reason`: `password_manager`, `keychain`, `user_list`;
  `details.app`), `recording_redaction_unsupported`, `display_not_found`
  (`details.activeDisplayIds`), and `accessibility_permission_required` for captures that
  could not look for secure fields.
- `macos_consent`: `neverCapture {defaults: ["password_manager", "keychain"], apps,
  removedDefaults}`; `classify` rows add `neverCapture` and `neverCaptureReason`.
- Apps… (menu-bar item): a **Never capture** checkbox in every app row, stored as
  `neverCapture` in that app's `ConsentApps` row (absent = the default for its category).

## How it works

- **Scan.** `CapturePrivacy.scan` walks the window's AX subtree breadth-first with
  `AXUIElementCopyMultipleAttributeValues([AXSubrole, AXChildren])` and a 0.25 s messaging
  timeout per element, collects the frames of `AXSecureTextField` elements, and checks the
  app's focused element as well. For a window capture the window element is found by its
  window-server ID (as `windowInfo` does), else by frame.
- **Fill.** `CapturePrivacy.redact` draws the full-density `CGImage` into a context of the
  same size and colour space, fills the padded regions with `#787878`, and replaces the
  frame's image before anything else sees it. Recordings fill the copied `CVPixelBuffer`
  of each frame (BGRA rows) with the same colour, using masks stored as fractions of the
  window so a scaled stream maps correctly.
- **Display capture.** On the main thread: on-screen windows on the display
  (`CGWindowListCopyWindowInfo`), narrowed by `apps`, each owner evaluated once with
  `Consent.evaluate` (legacy name; checks explicit user blocks and protected worker UI) and
  the never-capture list. Then `SCShareableContent` with the same window IDs rechecked against
  their owning pid, one `SCScreenshotManager.captureImage` per window
  (`SCContentFilter(desktopIndependentWindow:)`, no shadow, no cursor, concurrently), and a
  composite drawn back to front at each window's screen position over the neutral fill, at the
  display's backing scale. (`SCContentFilter(display:including:)` drew an included window at
  the display's origin on macOS 27.0.1, so it is not used.) Each drawn app's AX windows are scanned
  for secure fields and the result goes through the same encoding and zoom retention as a
  window capture. The menu-bar item shows the drawn apps as being captured.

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
