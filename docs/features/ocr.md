# On-device OCR and document reading

Canvas apps, remote desktops, PDFs and images expose little or no AX text. This feature
reads text with Apple's Vision framework on the device from the same validated window
capture that `desktop_observe({includeScreenshot})` uses, and turns each line into a
clickable target. No pixels are sent to the model unless the caller also asks for a
screenshot, and nothing is sent over the network.

## Failure modes (written before implementation)

### Permissions and capture

1. **Screen Recording not granted.** Refuse with `screen_recording_permission_required`
   before any capture is attempted. Never return an empty line list as success.
2. **Screen Recording confirmation pending** (macOS's periodic "bypass the system private
   window picker" prompt). ScreenCaptureKit refuses; report the shared
   `screen_recording_consent_required` failure from the existing capture path. Do not retry.
3. **Accessibility missing.** The read pairs an AX observation with the capture so its
   text can be clicked: refuse with `accessibility_permission_required`.
4. **Wrong or ambiguous window.** Use the same window selection as the paired screenshot
   (`windowId`, otherwise the main window); a window of another app or a closed window is
   `wrong_window`. Never OCR another app's pixels.
5. **Capture failures.** `capture_timeout`, `window_not_found`, `observation_changed`
   (AX/window/input changed around the capture) and `observation_incomplete` come from the
   shared paired read. No text is returned and earlier text targets stay invalid.
6. **Blank capture** (protected content, a window drawing nothing yet). Zero lines is a
   legitimate result, but report `blankCapture: true` when the sampled image is uniform so
   the agent does not conclude "the window has no text".

### Recognition

7. **Vision error.** Fail with `ocr_failed` and Vision's message; never return partial lines.
8. **Slow recognition.** Run Vision off the main thread under a time budget
   (`timeoutMs`); on expiry cancel the request and fail with `ocr_timeout`.
9. **Client disconnect** during recognition: cancel and fail with `cancelled`.
10. **User pause/Stop** from the menu bar during recognition: `operator_paused` /
    `app_stopped_by_user`, like every other operation.
11. **Unsupported language hint.** Refuse with `unsupported_language`, listing the
    languages the selected recognition level supports (fast supports fewer than accurate).
12. **Invalid options** (unknown level, confidence outside 0–1, non-finite or empty
    region, limits out of range): `invalid_input` / `invalid_region` before capture.
13. **Region outside the window.** The capture is always the exact window; a region only
    crops it. A region that does not intersect the window is `invalid_region`.
14. **Misrecognition** (O/0, l/1, ligatures, low contrast). Report per-line confidence,
    support `minConfidence`, and allow turning language correction off for codes and IDs.
    OCR is evidence, not AX truth: verify effects through a fresh read.
15. **Tiny text** below Vision's limit is silently missed. Document it; `minTextHeight`
    lets callers skip noise intentionally.
16. **Rotated or vertical text.** Boxes are the axis-aligned bounds of Vision's quad.
17. **Huge output** (dense documents). Bound lines, characters, words and structure
    entries; report `truncated: true` with totals.
18. **Duplicate strings.** Ids derive from text and window-relative position, so equal
    strings at different places get different ids; exact collisions get a suffix.

### Coordinates and clicking

19. **Retina scale.** Convert image pixels to points with the capture's pixel size and
    point bounds; the paired read already verifies the capture bounds equal the AX window.
20. **Multiple displays / negative origins.** Return global top-left screen points, the
    same space as AX element bounds and `desktop_click` x/y.
21. **Window moved or resized after the read.** A text-id click compares the window's
    current geometry with the capture and refuses with `text_target_stale`.
22. **Content changed without geometry/AX change** (canvas scrolled by a timer). AX-blind
    changes cannot be detected by any public snapshot API. The click still requires the
    observation to be fresh (60 s, single use) and the app's input generation unchanged;
    read again right before clicking when the surface animates.
23. **Wrong id source.** An id not in this observation is `unknown_text_target`; an
    observation made without OCR is `text_target_unavailable`; a consumed/expired one is
    `stale_observation`.
24. **Conflicting targets.** `textId` together with `elementId` or `x`/`y` is
    `invalid_input`.
25. **Point outside the window** (for example a line clipped by the window edge): the
    existing `outside_app_window` check refuses it.
26. **Background click on a drawn control.** Dispatch is not success: the app may ignore
    first-mouse clicks. The agent must observe the effect.

### Document structure

27. **macOS earlier than 26.** `structure` reports `available: false` with a reason; flat
    lines are still returned.
28. **Document request failure.** Report the error inside `structure`; the flat lines from
    the independent text request remain valid.
29. **Large structure.** Bound paragraphs, lists, items, tables and cells.

### Privacy and resources

30. **User data in pixels.** Capture only the exact requested window, keep pixels inside
    the worker unless `includeScreenshot` is set, never log recognized text.
31. **Secure fields.** AX redaction does not cover pixels. Black out every secure AX
    element's frame before recognition so revealed secrets are not read.
32. **Main-thread stalls.** Recognition runs on a background queue; the daemon keeps
    answering other clients while one read waits.
33. **Model availability.** Vision's text models ship with macOS; no download is ever
    started. Report the supported language list for the selected level.
34. **Cold model compile** (found during implementation). The first accurate or document
    request per bundle identifier and macOS build compiles Vision's models for the Neural
    Engine: about 35 s on the verification Mac, then 0.1–0.3 s. Fast level does not need
    it. The default budget (45 s) covers it; if a cold request still runs out, it is left
    to finish (cancelling would discard the compile) and the read fails with retryable
    `ocr_warming_up`. Results report `modelState: "first-use"` for the first request of
    that model in a worker process (whether or not macOS had it cached) and `"loaded"`
    afterwards; `timings.recognizeMs` shows whether a compile actually happened.

## Interfaces

### MCP

- `desktop_read_text({app, windowId?, level?, languages?, languageCorrection?,
  minConfidence?, region?, includeWords?, structure?, maxLines?, maxChars?,
  minTextHeight?, timeoutMs?})` returns the paired observation's `observationId`, `app`,
  `windows`, `intervention` and `coherence` (AX elements are omitted, `elementCount` is
  kept) plus `ocr`:
  - `lines[]`: `{id, text, confidence, bounds}` in reading order, `words[]` with
    `includeWords` (`{id: "<lineId>.<n>", text, bounds}`);
  - `coordinateSpace: "screen-points"`: global top-left points, the space of AX element
    bounds and `desktop_click` x/y; `capture` gives `windowId`, the window's point
    `bounds`, `pixelWidth`/`pixelHeight` and `scale`, so screenshot pixels are
    `(x - capture.bounds.x) * scale`;
  - `lineCount`, `recognizedLines`, `belowMinConfidence`, `chars`, `truncated`,
    `blankCapture`, `maskedSecureFields`, `supportedLanguages`, `revision`, `modelState`
    and `timings`
    (`pairedCaptureMs`, `prepareMs`, `recognizeMs`, `structureMs`, `totalMs`);
  - `structure` with `structure: true` (below).
- `desktop_observe({..., text: "ocr", ocr: {...same options}})` returns the full AX
  observation plus `ocr` from the same capture; with `includeScreenshot` the PNG is
  returned as image content too.
- `desktop_click({observationId, textId})` clicks the centre of a line or word from that
  observation. The worker checks the observation (fresh, single use, same session, same
  input generation), that it was made by a text read, that the id is in it, and that the
  window still has the captured position and size. Then the normal coordinate click runs
  (background delivery by default, `outside_app_window` check, dispatched ≠ verified).

### JavaScript (`cua`)

`await app.readText({level?, languages?, region?: [x, y, w, h], includeWords?,
structure?, maxLines?, emit?})` returns `{windowId, coordinateSpace:
"screenshot-pixels", lines: [{id, text, confidence, bounds: [x, y, w, h], center: [x,
y]}], truncated, blankCapture, structure?, timings}`. It updates the app's screenshot
coordinate space exactly like `getScreenshot()` (no image is emitted), so `click([x, y])`
and `click(line.id)` both use that capture's pixels and get the existing resize and
state-change checks. A later screenshot of another capture invalidates text ids.

## Design notes

- **One capture path.** `read_text` calls the existing `observeWithScreenshot`, so
  permission/consent errors, window selection, AX/geometry/input validation and the
  ScreenCaptureKit indicator are shared. It checks Screen Recording first because OCR
  has nothing to read without pixels. The PNG is decoded back to a `CGImage` (measured
  in `prepareMs`); passing the raw `CGImage` from `CaptureManager` would save that step
  but needs a change to the shared capture types.
- **Engines.** `VNRecognizeTextRequest` (revision 3 on macOS 13+) on every supported
  macOS, fast or accurate, automatic language detection for accurate when no hints are
  given. `RecognizeDocumentsRequest` is used only for `structure: true` on macOS 26+,
  behind `#available`; its paragraphs, list items and table cells carry `lineIds` of the
  flat lines whose centres they contain, so structure entries are clickable through
  those ids. The Swift `RecognizeTextRequest` (15+) is not used: it would add a second
  code path with the same models.
- **Fast fallback.** In a macOS virtual machine accurate recognition and
  `RecognizeDocumentsRequest` fail at once (`CRImageReaderError` 9, also on the CPU) while
  fast recognition works. An accurate read that fails that way is retried once at fast; the
  result then reports `level: "fast"` and `levelFallback` with the reason, and `structure`
  is `{available: false, error}` with the flat lines still returned.
- **Ids.** `t` + 8 hex of SHA-256 over the text and its window-relative position rounded
  to 4 points. The same text at the same place keeps its id across reads; an id never
  moves to different text. Collisions get `-2`, `-3`…
- **Threading.** Vision runs on a background queue (or a detached task for the Swift
  document API) while the main run loop keeps serving other daemon clients; the wait
  checks the deadline, client disconnect and menu-bar Stop/pause.
- **Privacy.** Secure AX fields are filled black before recognition. Recognized text is
  never logged. The worker makes no network requests; Vision's models are part of macOS.
- **Bounds.** Defaults: 300 lines, 20 000 characters, 4 000 words, 100 words per line;
  structure 200 paragraphs, 300 list items, 20 tables, 1 000 cells, 2 000 characters per
  entry. Hard caps: 2 000 lines, 200 000 characters, 60 s.

## Language support

Vision's text recognition models ship with macOS; no download is started and none is
offered. Supported languages depend on the macOS version and the level, and every
result reports `supportedLanguages` for its level. Hints accept exact identifiers or a
language prefix (`de` → `de-DE`).

On the verification Mac (macOS 27.0.1) `accurate` supported en-US, fr-FR, it-IT, de-DE,
es-ES, pt-BR, zh-Hans, zh-Hant, yue-Hans, yue-Hant, ko-KR, ja-JP, ru-RU, uk-UA, th-TH,
vi-VT, ar-SA, ars-SA, tr-TR, id-ID, cs-CZ, da-DK, nl-NL, no-NO, nn-NO, nb-NO, ms-MY,
pl-PL, ro-RO, sv-SE, fi-FI, hi-IN and mr-IN; `fast` supported en-US, fr-FR, it-IT, de-DE,
es-ES and pt-BR. The first accurate/document use per app bundle and macOS build compiles
models on the device (see failure mode 34); that is local work, not a download.

## Verification

`lockf -t 5400 -k ~/Library/Caches/desktop-use-mcp/e2e-suite.lock bun e2e/ocr.ts`
(`bun run e2e:ocr`) builds `e2e/OcrFixture.swift` as
`dev.novnski.desktop-use.fixture.ocr`, stages the signed worker with `stageTestWorker`
and drives the real MCP server. It never activates an app: fixtures start with
`launchInBackground` (`open -g -n`) on a screen that does not contain the pointer, and
`assertUserFocusKept` fails the run if a test app took the foreground. It writes
`artifacts/ocr-<timestamp>/result.json`, `ocr-accurate.json`, `fixture.png` and
`ocr-overlay.svg` (the recognized boxes over the capture). It checks:

- the fixture's drawn text is absent from its AX tree;
- per-string accuracy (expected vs recognized, similarity, confidence) for fast and
  accurate, and centre error against the fixture's drawn frames;
- word boxes, id uniqueness, region crops (only text inside, same coordinates as the full
  read), language hint resolution and refusal, invalid region;
- `desktop_observe({text: "ocr"})` and bounded output;
- macOS 26+ structure: the drawn 4×3 grid as a table, the wrapped paragraph with line
  ids; below 26, `available: false`;
- refusals that send no input: AX-only observation, unknown id, textId plus x/y,
  consumed observation, window moved after the read;
- a background `desktop_click({textId})` on the drawn Approve button while another app is
  frontmost and a second fixture window covers the button: the fixture must register the
  hit within 1.5 pt of the OCR centre, stay inactive, and the cover window gets nothing;
- `cua` `readText()` + `click(textId)` in screenshot pixels, and refusal of unknown ids;
- that the capture scale matches the display the fixture opened on (windows are never
  moved across displays);
- median timings for accurate, fast and accurate+structure;
- no internet sockets on the worker after recognition (`lsof -i`);
- by source inspection only: missing Screen Recording refuses before the paired read,
  and missing Accessibility / consent-pending errors come from the shared capture path.
  No permission is revoked and no unprivileged worker copy is launched.

### Results on the verification Mac (macOS 27.0.1, M3 Max, two displays)

`artifacts/ocr-2026-10-16T13-07-39-811Z/result.json` (background-only suite, staged
worker): 83 passed, 0 failed. The fixture opened on the primary display (pointer on the
other one); the user switched apps during the run, which the focus guard reports and
does not count as a test taking focus. An earlier variant
(`artifacts/ocr-2026-10-16T12-53-39-521Z`, 84/0) also moved the window to the second
display and confirmed the missing-Screen-Recording error through an ad-hoc worker copy;
both steps were removed (the copy raised an Accessibility prompt), so those two results
are historical only.

- Accurate: 22/22 expected strings found, 19 exact line matches (the two bullets and the
  wrapped paragraph match as substrings), confidence 1.0, centre error ≤ 1.4 pt
  horizontally and ≤ 3.5 pt vertically (the title's drawn frame includes line spacing).
- Fast: 21/22; "Serif Italic Sample 42" read as "SenfItalic Sample 42".
- Structure (RecognizeDocumentsRequest): table 4 rows × 3 columns with every cell
  correct, the bulleted list as two items, 24 paragraphs; the window title was reported
  as the document title.
- Background click: 0.05 pt from the OCR centre, fixture inactive, cover window 0 clicks,
  frontmost app neither fixture; cua click(textId) hit Reject exactly. (Earlier variant:
  second display at origin −68, −1080, scale 1: 22/22 found, click exact.)
- Window 1640×1344 px: accurate median 340 ms round trip (114 ms recognition, 208 ms
  paired capture, ~20 ms PNG decode), fast 284 ms (34 ms recognition), accurate +
  structure 503 ms (149 ms document request).
- Cold model compile: a standalone Vision harness under fresh cache keys took 34.8–35.4 s
  for its first accurate request (two ~15 s Neural Engine compiles in the unified log),
  then 0.1–0.3 s; CPU-only compute did not avoid it; fast level took 64 ms cold. In the
  worker, a first read with one of three models still uncompiled took 17.7 s.
- Missing Screen Recording / Accessibility / consent pending: source inspection only.
