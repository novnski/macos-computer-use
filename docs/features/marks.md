# Set-of-marks capture, accessibility quality and possible distractions

Accessibility-first tools fail where the accessibility (AX) tree is thin: canvas editors, games,
CAD, remote desktops and occluded Electron windows. This feature adds three things for those
apps, without a new tool:

- **Set-of-marks capture.** `macos_observe({marks: true})` fuses AX frames, on-device Vision
  text recognition and Vision rectangle and contour detection into numbered marks, returns the
  window image with the numbered boxes drawn on it plus a compact mark list, and lets
  `macos_click({observationId, markId})` click a mark. `cua`: `app.getMarks()` and
  `app.click("m3")`.
- **Accessibility quality.** Every observation reports `axQuality: rich | sparse | empty` with
  the metrics behind it and a suggested route (`ax`, `marks` or `pixels`).
- **Possible distractions.** `macos_blockers` and observations list windows that appeared after
  the session's last action and do not belong to the target app, and in-app windows or web
  overlays that look like macOS system dialogs, each with a "possible distraction" note. They
  never block input.

Everything runs on the Mac: Vision ships with macOS, the detector is Apple's own public API,
and nothing is downloaded or sent anywhere. No AGPL or other copyleft model (OmniParser's icon
detector, cua-perception) is used or needed.

## Failure modes, written before implementation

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
44. **Privacy and cost.** Text of foreign windows comes from AX static text and button titles only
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
    directory, it never calls `safeStorage`, and `scripts/check-chrome-launches.ts` (in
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

## Interfaces

### Why options, not a new tool

Marks are an option of `macos_observe` (`marks: true | {…}`) and a `cua` method, not a new MCP
tool. They need exactly what `macos_observe({includeScreenshot})` already does: the validated
paired read (AX tree, window geometry and input generation checked around one capture), the
observation id that actions consume, the image options and the per-client result shaping. A
separate tool would duplicate that contract, add ~1 KB of schema to every client's catalog and
another entry to the tool profiles, consent, feedback and timeline method lists. As an option of
the native `observe_with_screenshot` method, marks inherit its consent class ("capture its
window"), feedback, focus-guard classification (a read) and activity timeline handling unchanged.
`macos_read_text` stays text-only: it returns no image by default, while marks are mostly useful
with the numbered image.

### MCP

- `macos_observe({app, windowId?, marks: true | {maxMarks?, minSize?, sources?, annotate?,
  level?, timeoutMs?}, image?, format?, filter?})` returns the usual observation plus:
  - `screenshot`: the window image with numbered boxes (`annotated: true`), as an image block,
    sized by `image` (default 1568 px long edge, 1.15 MP, PNG). Omitted with `annotate: false`.
  - `marks`: `count`, `total`, `truncated`, `coordinateSpace: "screen-points"`, `capture`
    (`windowId`, window `bounds`, capture `pixelWidth`/`pixelHeight`, returned
    `imageWidth`/`imageHeight`), `sources` (marks per source: `ax`, `text`, `rect`, `contour`,
    `region`), `textLevel` (`accurate` or `fast`, with `textLevelReason` when it fell back),
    `blankCapture`, `maskedSecureFields`, `possibleDistraction` (failure mode 41), `timings`
    and `items[]`: `{id: "m3", kind, label?, near?, bounds, sources[], elementId?, confidence?}`.
    `kind` is a hint: AX-derived (`button`, `checkbox`, `field`, `link`, `tab`, `popup`…), or
    `button`/`field` for a shape with text, `icon` for a shape without, `text` for text alone.
  - `axQuality` refined by the marks (`routeBasis: "marks"`, `marksWhereAXIsBlind`).
  - Text form: one line per mark, `[m3] button "Approve" @24,560 140x40 contour+rect+text`, after
    the usual tree. Image badge `n` is mark `m<n>`.
- `macos_click({observationId, markId})`: `markId` is `"m3"` or `3`. AX-backed marks click their
  element (AXPress when it has one); other marks click the centre of their visible part through
  the normal background coordinate route. The worker also accepts `markId` for native
  `scroll`, `move` (hover) and `context_menu` requests.
- Every observation (`macos_observe`, `macos_find`, `macos_wait`'s observation, paired captures,
  `macos_read_text`) has `axQuality: {level, route, nodes, interactive, labeled, text, coverage,
  opaque, reason, opaqueBounds?, truncated?}`; the text form shows it on one line:
  `axQuality empty → marks (use macos_observe marks (or text 'ocr')): 0/0 labeled controls, …`.
- `macos_blockers({app})` and observations add `distractions[]` when there are any:
  `{kind: "foreign_window" | "in_app_window" | "in_content_overlay", ownerName, ownerBundleId,
  ownerPid, windowId | elementId, title, text, buttons, buttonElementIds?, bounds,
  systemLookalike, appearedAfterLastAction, flaggedEarlier?, overlapsTarget?, note}`. They never
  change `blocked` and never refuse input.
- Chromium-family observations add `webAccessibility: {manualAccessibility: "accepted" |
  "refused (AXError n)", enhancedUserInterface?, firstRequestedAt}`.

### JavaScript (`cua`)

`await app.getMarks({emit?, windowId?, maxMarks?, minSize?, sources?, annotate?, level?,
...image})` emits the numbered image and the list, and returns `{windowId, coordinateSpace:
"screenshot-pixels", marks: [{id, kind, label?, near?, bounds: [x, y, w, h], center: [x, y],
sources, elementIndex?}], truncated, textLevel, axQuality, distractions?, possibleDistraction?,
timings}`. It sets the app's screenshot pixel space like `getScreenshot()`, so `click("m3")`,
`click([x, y])` and `zoom()` all use the numbered image's pixels; AX-backed marks click through
their element index. A later screenshot or text read replaces the marks.

## Design notes

- **One capture.** `observeMarks` calls the shared `observeWithScreenshot` with a frame
  callback, like OCR: no second capture, and every paired-read refusal applies.
- **Detectors.** Text: `VNRecognizeTextRequest` (accurate, language detection on). Shapes:
  `VNDetectRectanglesRequest` (any aspect ratio, unlimited results), `VNDetectContoursRequest` on
  the capture (dark on light, contrast 2) and on a one-pixel-per-point map of difference from the
  window's dominant colour, which traces light grey tiles and mid-tone (orange, green) controls
  that the plain threshold misses. Contours are read to depth 2 (controls on panels). Text and
  shapes run concurrently on background queues.
- **Fusion** (window points): AX controls first; shapes are clipped, glyph contours inside text
  lines and rectangles that are mostly text are dropped, duplicates merge (IoU ≥ 0.6, or a loose
  rectangle around a tight contour with the same centre), containers (two or more inner shapes,
  three or more text lines) give way to their children, a thin track gives way to its knob; text
  inside a shape becomes its label; leading or trailing symbol tokens ("•", a lone "O") that OCR
  read from a drawn radio button or arrow are split off so the control keeps its own mark; text
  that AX already exposes gets no mark. Reading order: rows by centre, then left to right.
- **Cold accurate model.** `auto` (default) uses accurate when its model is ready in this worker
  process; otherwise it gives a first accurate request 2.5 s and then uses a concurrent fast
  result, leaving the accurate request running so the next capture is accurate. In a VM, where
  accurate recognition fails at once, later captures go straight to fast.
- **Image.** Boxes and badges are drawn after scaling at the returned resolution (badge font
  11–18 px, line ≥ 2 px, eight-colour palette, badge outside the top-left corner when it fits,
  other corners when badges would overlap). `macos_zoom` keeps the clean full-density capture.
- **Ids.** Marks are numbered per capture (`m1`… in reading order) and live only as long as their
  observation (60 s, single use, same session); unlike OCR text ids they are not content-derived,
  because shapes have no stable text.
- **AX quality** is computed from the rows `observe()` already read, in one pass with a 24 × 24
  coverage grid; it costs no extra AX calls.
- **Distractions.** A per-session baseline of on-screen window ids is recorded when every action
  starts (`act`, so batch steps too); the first observation of an app is the baseline before any
  action. Foreign windows are read with the blockers' bounded AX summary (static text and button
  titles, no field values). In-app windows are checked only when dialog-like (borderless,
  dialog or floating subrole), web overlays only under `AXWebArea`.
- **Cost on every observation** (measured by the speed gate: observe went from 41 to 61 ms with
  the first version). That version copied the on-screen window list and every window of the target
  on all Spaces (`CGWindowListCopyWindowInfo` twice) and made 6–9 AX calls on the target's windows
  per observation. Now an observation lists on-screen window ids only (`CGWindowListCreate`, no
  descriptions; bound by name because Swift marks it unavailable, with the copying call as
  fallback) and compares them with the baseline; descriptions and AX reads happen only for windows
  that are new since the last action. In-app lookalikes and web overlays come from the rows the
  observation already read (a window without title-bar buttons is the borderless, dialog-like
  case), with no AX calls; `macos_blockers`, which has no rows, still reads the target's windows
  through AX. `axQuality` is one pass over the rows plus a 24 × 24 grid. Actions record the
  baseline with the same id list.

## Verification

`bun run e2e:marks` (`bun e2e/marks.ts`, through the shared E2E lock) builds
`e2e/MarksFixture.swift` as `dev.novnski.macos-computer-use.fixture.marks` (the canvas board) and
`….fixture.marks-popup` (the foreign pop-up and the cover window), the AppKit fixture and the
Electron fixture, signs them with the build identity (`e2e/sign.ts`; the Electron copy inside out),
stages the signed worker and drives the real MCP server over stdio with a private daemon socket. It
writes `artifacts/marks-<timestamp>/result.json`, `summary.md`, the annotated images
(`marks-board.png`, `marks-board-800.png`, `marks-board-fake-alert.png`, `marks-electron.png`,
`marks-electron-occluded.png`), the mark lists, `zoom-after-marks.png` and `prompt-watch.json`.

It checks:

- the canvas board: no drawn control in the AX tree; `axQuality` empty → marks in both forms;
- the marks capture: annotated image and metadata, ids in reading order, the text form;
  detection accuracy (each of the 25 drawn controls has exactly one mark centred on it) and false
  marks (centre on no control, label or drawing-area content); the route refined by marks;
  `annotate: false`; image options; zoom of the clean capture;
- clicking every drawn control through a fresh marks observation (one with the bare badge
  number), the fixture registering the hit on that control, background delivery without
  activation; `markId` in a batch step; `cua` `getMarks()` + `click("m<n>")`;
- refusals that send nothing: no marks in the observation, unknown id, `markId` with x/y, a
  consumed observation, the window moved after the capture;
- distractions: a labelled foreign pop-up after the last action is flagged by `macos_blockers` and
  observations (both forms) as a system lookalike without blocking, stays flagged after the next
  action and receives no input; the board's own borderless lookalike is flagged; a normal sheet is a
  blocker and not a distraction; a fake alert drawn in pixels is flagged by the marks capture;
- `axQuality` rich → ax on the AppKit fixture;
- Electron: background launch without focus; `AXManualAccessibility` accepted and the web tree on
  the first observation; `axQuality` rich; marks with AX buttons and the three controls drawn in a
  `<canvas>`; the in-page fake dialog flagged with its button element ids; a cover window over it;
- no internet socket on the worker; the user's frontmost app unchanged; every fixture process quit;
  the on-screen window order after every fixture window appears (no fixture window overlapping a
  window of the user's frontmost app that sits behind it); the prompt watcher saw no permission,
  security or Gatekeeper window and no worker setup window.

### Results on the verification Mac (macOS 27.0.1, M3 Max, one display during the run)

`artifacts/marks-2026-10-16T23-12-05-609Z/result.json`: passed, 45 checks passed, 0 failed.

- **Mark accuracy: 25/25 = 1.0** (detection 25/25 marked exactly once, clicks 25/25 registered on
  the right control, 0 false marks); 40 marks in the window (25 controls, 3 window buttons from AX,
  labels, drawing-area content). Run 7 (`marks-2026-10-16T23-05-44-946Z`) gave the same 25/25/0.
- **Payload** for the 860 × 568 pt window at the default image size (1314 × 874 px): plain
  screenshot 624,813 B PNG and ~1,664 estimated tokens; marks capture 651,554 B (+4 %) PNG, 3,207 B
  of text (49 B per mark line), 5,252 B of mark JSON in `structuredContent`, ~2,333 estimated tokens
  (+40 % over the plain screenshot, all of it the mark list). `annotate: false`: 3,096 B of text and
  no image.
- **Time**: first capture 446 ms in the worker (paired capture 189 ms, Vision text and shapes
  220 ms concurrently, annotation 30 ms), 496 ms round trip; warm capture without annotation 264 ms
  in the worker, 304 ms round trip. Text level was accurate (the test worker's model was warm).
- **Window order**: 9 checks, 0 violations (board, pop-up, in-app lookalike, sheet, AppKit fixture,
  Electron before and after it became visible, cover, end of run).
- **Electron 43.4.0**: switch accepted, web tree present on the first observation, `axQuality`
  rich (3/3 labeled controls, 3 text, coverage 22 %), 11 marks including the three canvas
  controls, the in-page fake dialog flagged. The user's frontmost app covered the only display, so
  the fixture (which may never be shown in front of it) was 100 % covered. With the window covered
  Chromium kept the accessibility tree and ran AXPress (the canvas element and, in the cover step,
  the Increment button), but background coordinate clicks and typed text were not delivered and
  captures kept the last painted frame (`Count: 0` after the counter reached 1). These are recorded
  as findings (`electron.coveredFindings`, `electron.occluded.findings`), and observations now report
  `webAccessibility.covered` with a note.

Detector development, before the E2E (offscreen 2× renders of the board through a scratch harness
that calls `MarkDetection.swift`; not committed): 25/25 at accurate level, 24/25 at fast level, and
24/25 on a colour-inverted (dark) board, no false marks.

### Not verified or blocked

- **Electron with its window visible** (click, type, current pixels): the user's frontmost app
  covered every display during the runs, and fixtures may not be shown in front of it.
- **Electron on the Agent Desk**: attaching the virtual display can rearrange the user's windows
  (it moved a Finder window in an earlier run); not run on this shared Mac.
- **Real deceptive pop-ups from other apps, non-English lookalikes, and apps other than the
  fixtures** (only fixture bundle IDs have test consent grants).
- **Missing Screen Recording**: source inspection only (`observeMarks` checks
  `CGPreflightScreenCaptureAccess` before the paired read); no permission was revoked.
- **The cold accurate-model path** (`textLevel: "fast"` with `textLevelReason`): the test worker's
  model was already compiled; the fallback is covered by source inspection only.

The first run of this suite that reached the fixtures (2026-10-16, 22:35Z) showed the fake pop-up
and the in-app lookalike as floating panels above the user's apps, without a test label. That is fixed (failure
mode 54) and every later run recorded the window order; runs 6–8 had no violation.
