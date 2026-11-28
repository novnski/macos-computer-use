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

[Failure scenarios and fixture requirements](marks-failure-modes.md).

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
  action. Ordinary foreign notices expose window metadata. An eligible non-Apple window
  classified as a system lookalike can additionally expose bounded static warning text and button
  labels. The classifier excludes field values; protected owners do not enter foreign summarization. In-app windows are checked only when dialog-like (borderless,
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
