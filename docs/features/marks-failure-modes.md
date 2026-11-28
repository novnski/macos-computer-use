# Failure modes, written before implementation

[Set-of-marks capture, accessibility quality and possible distractions](marks.md)

### Capture and permissions (shared with OCR and paired screenshots)

1. **Screen Recording missing.** Marks need pixels: refuse with
   `screen_recording_permission_required` before the paired read. Never return an AX-only mark
   list as if it were a set-of-marks capture.
2. **Accessibility missing, consent pending, wrong window, capture timeout, observation changed
   or incomplete.** These come unchanged from the shared paired read (`observeWithScreenshot`);
   no marks are stored and earlier marks of that app stay invalid.
3. **Blank or protected capture.** Zero marks can be a real answer. Report `blankCapture: true`
   when the image is uniform so "no marks" is not read as "nothing to click".
4. **Pixels of other apps.** The capture is the exact target window (desktop-independent
   window filter), never the screen; occluding windows are not in the image and are never
   marked.
5. **Secure fields.** Black out every secure AX element's frame before recognition and
   detection, as OCR does, and never put recognized text from it in a label.

### Detection

6. **Detector licence or network.** Only Apple's Vision requests (`VNRecognizeTextRequest`,
   `VNDetectRectanglesRequest`, `VNDetectContoursRequest`) and this repository's own geometry
   code. No model download, no network socket (checked with `lsof -i` in the E2E).
7. **Cold OCR model.** The accurate text model compiles once per bundle ID and macOS build
   (about 35 s, see [OCR](ocr.md) failure mode 34). A marks capture must not stall on it: when
   the accurate model is not known to be ready, recognize at fast level for this capture, let an
   accurate request warm the model in the background, and report `textLevel: "fast"` with the
   reason. A Vision error in the accurate path also falls back to fast, as OCR does in VMs.
8. **Vision error or timeout.** Text, rectangle and contour requests run off the main thread
   under one time budget (`timeoutMs`, default 15 s). A failed shape request drops that source
   and is reported in `sources`; a failed text request falls back to fast once; total failure
   is `marks_failed` and the observation is discarded. Client disconnect, Pause and Stop cancel
   like OCR (`cancelled`, `operator_paused`, `app_stopped_by_user`).
9. **Text glyphs detected as shapes.** Contours of letters are not controls: shapes that lie
   inside a recognized text line, or are smaller than `minSize`, are dropped.
10. **Panels and backgrounds detected as controls.** A shape covering more than a quarter of the
    window, or one that contains several other marks, is a container: it is dropped and its
    children are kept.
11. **Duplicates.** The same control found by AX, a rectangle and a contour must become one mark:
    boxes overlapping by IoU ≥ 0.6, or one containing the other's centre with similar size, are
    merged; AX wins the bounds and the element id, text wins the label.
12. **A button and its label as two marks.** A text line inside a shape becomes that shape's
    label instead of a separate mark. Text outside every shape stays a `text` mark (links and
    drawn labels are clickable too).
13. **Unlabelled icons and checkboxes.** A shape with no text inside gets kind `icon` (or
    `checkbox` when small and square) and, when a text line sits just to its right on the same
    row, that text as `near`; the text keeps its own mark.
14. **Low-contrast or borderless controls** may be missed by rectangle and contour detection.
    Report per-source counts and a `route` refinement (failure mode 30) instead of claiming
    completeness; the agent can still use OCR text marks and coordinates.
15. **Misread labels.** Labels come from OCR or AX and can be wrong; each mark lists its
    `sources` and OCR `confidence`. Marks are evidence, not truth: verify effects with a fresh
    read.
16. **Too many marks** (dense documents, spreadsheets). Default 150 marks, maximum 500; keep the
    most useful first (AX controls, labelled shapes, shapes, then text), then number them in
    reading order; report `truncated` with per-source totals. Labels are cut to 80 characters.
17. **Animated canvas.** Marks describe one capture. AX-blind changes after it cannot be detected
    by any public snapshot API; the same 60 s, single-use and input-generation rules as OCR text
    ids apply, and the docs tell agents to capture again before clicking a surface that moves.
18. **Mark outside the window** (clipped by the window edge). Its click point is the centre of the
    visible part; a point outside every observed window is refused with `outside_app_window`.

### Annotated image

19. **Image too large for the client.** The annotated image uses the same `image` options and
    defaults as screenshots (1568 px long edge, 1.15 MP, PNG or JPEG) and the same 16 MiB limit.
20. **Labels unreadable after downscaling.** Boxes and number badges are drawn after scaling, at
    the returned image's resolution, with a minimum badge height, so they stay legible at any
    `scale`.
21. **Badges cover the control they name, or each other.** A badge goes just outside the box's
    top-left corner when there is room, otherwise inside it; a badge that would overlap an
    earlier one tries the other corners. Colours cycle through a fixed high-contrast palette.
22. **Zoom shows the annotations.** The worker keeps the clean full-density capture for
    `macos_zoom`; only the returned copy is annotated. Zoom regions use the same pixel space.
23. **The image is mistaken for proof of the current screen.** It carries `capturedAt`,
    `captureId` and `annotated: true` like any screenshot.
24. **No image wanted.** `marks: {annotate: false}` returns the list without an image (fewest
    tokens); the capture is still validated.

### Mark ids and clicking

25. **Id reused after the UI changed.** Mark ids belong to the observation of that capture:
    fresh (60 s), single use (any mutation consumes it), same session, same input generation.
    A consumed or expired observation is `stale_observation`.
26. **Window moved, resized or closed since the capture.** `mark_target_stale`; nothing is sent.
27. **Wrong id source.** An observation made without marks is `mark_target_unavailable`; an id
    that is not in it is `unknown_mark`; `markId` together with `elementId`, `textId`, `x`/`y` or
    `target` is `invalid_input`. Ids are `m<n>`; the image badge shows `n`, and a bare number is
    accepted for the same mark.
28. **An AX-backed mark changed.** Marks that came from AX click through their element id, so the
    usual `element_changed` and `AXPress` rules apply; other marks click their centre through the
    normal coordinate route (background delivery, blockers, `outside_app_window`).
29. **Dispatch mistaken for success.** As everywhere: dispatched, not verified. A drawn control
    may ignore a background first click; observe the effect.

### Accessibility quality (`axQuality`)

30. **A heuristic nobody can check.** Report the metrics with the verdict: content `nodes`,
    `interactive`, `labeled` interactive elements, `text` elements, `coverage` (fraction of the
    window's content area covered by AX frames of controls, text and images, on a 24 × 24 grid)
    and `opaque` (the largest content element with no readable children, as a fraction of the
    window). Thresholds are fixed and documented below; the E2E records the metrics for every
    fixture.
31. **Window chrome counted as content.** Title-bar buttons (≤ 24 pt, inside the top 32 pt of the
    window) and the window element itself are not content.
32. **Big containers counted as coverage.** Groups, scroll areas, web areas, splitters and layout
    areas only count through their children. An empty container is opaque only when no readable
    element lies inside its frame (Chromium adds full-size empty groups beside its web area; found
    during implementation).
33. **Wrong route suggested.** The route is a suggestion: `rich` → `ax`; `sparse` or `empty` →
    `marks`. A marks capture refines it: when marks cover little of an opaque region (fewer than
    three marks in it), it suggests `pixels` (screenshot, zoom and coordinates).
34. **Truncated tree.** A truncated observation cannot prove sparseness: report `truncated: true`
    in `axQuality` and never call a truncated tree `empty`.
35. **Payload growth.** `axQuality` is one short object (one line in the text form) and must not
    repeat element data.

### Possible distractions

36. **No baseline.** "Appeared after the last action" needs the windows present at that action.
    Record the on-screen window list just before every dispatched action of the session (per
    target app). Before the first action, the first observation of the app is the baseline and
    nothing is flagged as new.
37. **A legitimate result of the action flagged.** The target app's own new windows, sheets and
    dialogs are the expected effect of an action and are never flagged as foreign. They are
    flagged only when they look like a macOS system dialog (failure mode 40).
38. **Normal sheets blocked.** Distractions never refuse input, never change `blocked`, and are
    reported separately from `blockers`.
39. **Real system UI treated as a fake.** Windows of protected security and permission processes
    stay in `blockers` (protected); they are not repeated as distractions. Apple's own apps
    (`com.apple.*`) are never called lookalikes at window level.
40. **Lookalike detection too eager.** A window or web overlay is a system lookalike only when its
    own title or text claims a system identity (macOS, System Settings, Software Update, your
    Mac, Keychain, virus, malware, administrator password…, English patterns, word boundaries)
    and it is a dialog-shaped container with buttons. Web overlays are only searched under an
    `AXWebArea`, smallest matching container first, never the whole page.
41. **Lookalike detection too weak.** Pixel-only fake dialogs (a canvas app drawing one) have no AX
    text; a marks capture applies the same patterns to its OCR text and reports
    `possibleDistraction` with the matching marks. Non-English fakes are not detected; documented.
42. **Flag disappears after one action.** A window flagged once stays flagged while it remains on
    screen in that session, even after later actions add it to the baseline.
43. **User's own windows.** A window the user opens while the agent works is also "new and not the
    target's"; the note says possible distraction, not malicious, and asks the agent not to act on
    it unless the task needs it.
44. **Privacy and cost.** Ordinary foreign notices omit AX text and button labels. Evidence on a classified foreign system lookalike comes from AX static text and button titles only
    (no field values, secure fields never), bounded to 300 characters and 8 buttons, under a 1 s
    budget; at most 6 foreign windows are read. Window names need Screen Recording and may be
    empty.
45. **Read-only.** Detection only lists windows and reads AX attributes: no AX writes, actions,
    raises or captures of other processes.

### Electron

46. **Electron hides its web tree until asked.** The worker sets `AXManualAccessibility` on the
    app element before reading. Report whether it was accepted (`webAccessibility`) for
    Chromium-family apps, and measure how long the web tree takes to appear.
47. **Occluded Electron windows** (Cua's report) may drop or freeze their tree or stop painting.
    The E2E covers the window with another background window and records whether observe, click,
    type and marks still work and whether the captured pixels are current; nothing is claimed
    that was not measured. Observations of Chromium-family apps report `webAccessibility.covered`
    (share of the front window hidden by other windows) and a note at 90 % or more, so an agent
    knows when pixels and pointer input are unreliable (found during implementation: Chromium
    stops repainting a fully covered window and dropped background clicks and typing).
48. **Launching Electron takes the user's focus.** Launch with LaunchServices in the background
    (`open -g -n`), create the window hidden and show it with `showInactive()`. If the fixture
    still becomes frontmost, stop the Electron checks, record them as unverified, and fail the
    focus check.
49. **Agent Desk.** Attaching a virtual display can rearrange the user's windows. On a shared Mac
    the Agent Desk case is recorded as unverified unless a path exists that cannot move them.
50. **Electron bundle identity.** Consent test grants only cover fixture bundle IDs: the fixture
    is a copy of Electron.app with bundle ID `dev.novnski.macos-computer-use.fixture.electron`,
    re-signed ad hoc. The Electron binary comes from the `electron` dev dependency (or the
    matching zip in Electron's own download cache); the suite never downloads at run time and
    reports `blocked` when no binary is available.
51. **Electron reads the login keychain.** Electron is Chromium: without
    `--use-mock-keychain --password-store=basic` it reads "Chromium Safe Storage" and macOS asks
    the user for their keychain password. The suite passes both flags on the launch command line,
    the fixture also appends them as switches, its user data lives in the run's artifact
    directory, it never calls `safeStorage`, and `./scripts/mcu-dev check-sources` (in
    `bun run check`) treats Electron launches like Chrome's.

### Measurement

52. **Accuracy without ground truth.** The canvas fixture draws its controls and reports their
    frames out of band (a state file), with no AX children. Accuracy is the fraction of drawn
    controls with exactly one mark whose centre lies inside the control and whose click the
    fixture registers on that control. False marks (centre on no control and no text) are
    counted separately.
53. **Size without a baseline.** Record content bytes, image bytes and pixels, mark-list bytes and
    estimated tokens next to a plain screenshot of the same window.
</content>
</invoke>
54. **Test windows in front of the user's work** (found in a run on 2026-10-16: the fake pop-up and
    the in-app lookalike were floating panels and appeared above the user's apps; the user saw a
    "virus" alert). Fixture windows stay at the normal level, are ordered in invisible (just above
    the fixture window they cover, or front for the board), check the window list, go to the back
    if they landed in front of the user's frontmost app, and only then become visible. The
    Electron window is invisible and click-through until the suite has checked its place. Every
    fake dialog carries a visible "macOS Computer Use test fixture — not a real alert" label. The
    suite reads the on-screen window order after every fixture window appears and at the end, and
    quits every fixture and stops on a violation. Fixtures quit on "quit", on every suite exit
    path (normal end, error, SIGINT/SIGTERM/SIGHUP, leftover processes found by bundle path) and
    after a fixed lifetime (15 min, pop-ups 5 min). The daemon worker the suite starts is stopped
    the same way (found during the build-out: five runs left their workers in the menu bar): its
    socket lives in the run's private short directory (`e2e/socket-dir.ts`), the suite sends
    `shutdown_if_idle` once no Screen Recording confirmation is pending and removes the socket,
    and the directory's exit handler ends a worker still serving it on any other exit path.
55. **A fixture ignores termination.** Cleanup must have a deadline. After a short graceful
    wait, revalidate the exact executable prefix before forcing only that fixture's processes
    to exit, record the forced cleanup and verify no matching process remains. Never use
    substring `pkill -f`: a diagnostic command that mentions the fixture path is not the fixture.
