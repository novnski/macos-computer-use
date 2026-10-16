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
    `ocr_warming_up`. Results report `modelState: "cold" | "warm"`.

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
