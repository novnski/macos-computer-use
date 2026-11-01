# Native Rust perception

## Failure inventory (before implementation)

1. Pixels, AX targets and OCR belong to different app/window/input generations. Pair a passive
   before/after AX read with one guarded capture; require stable app, window, geometry and AX
   identities and intervention state, and retire authority on any processing failure.
2. A secure field leaks into recognition or visual marks. Recognition sees only the PNG already
   masked by the shared capture privacy path. Never recover unredacted pixels for OCR.
3. A region, density, rotated output or negative desktop origin maps incorrectly. Keep independent
   X/Y ratios and upright captured-image coordinates; crop outward, clip to the source, reject an
   empty intersection, and never apply the display's physical rotation to an upright window PNG.
4. Image limits cause unbounded allocations or alter OCR accuracy. Validate limits before capture,
   recognize full-density pixels, and apply returned-image limits only when encoding the reply.
5. Recognition blocks the request, ignores disconnect or exposes a late result. Bound work and
   concurrency, check cancellation/deadline while waiting and immediately before publication.
6. Missing/unsupported language, document model, failed OCR or shape detection appears successful.
   Return an explicit error or structured availability/error status; never invent recognition.
7. Marks point at redacted content, duplicate AX controls or stale pixels. Exclude secure overlap,
   deduplicate geometrically and bind visual IDs to the exact one-use observation and capture.
8. Zoom captures a new frame, crosses sessions, uses another window or survives Stop/privacy change.
   Retain at most one masked image per session under bounded capacity; recheck original app identity,
   operator and live privacy policy; release on turn end, disconnect and Stop.
9. A returned image is too large or an encoder fails. Enforce the 16 MiB output limit and discard
   the paired observation instead of returning partially prepared action authority.
10. A recording substitutes sampled screenshots for a continuous stream or exposes a frame whose
    secure mask is stale. State the engine honestly; only publish privacy-validated frames and
    never claim SCStream/hardware acceptance from a synthetic or single-output VM receipt.
11. A screenshot drag has safe vertices but crosses masked pixels between them. Validate each
    complete segment against the retained secure rectangles before consumption or dispatch.
    Screenshot-only pixel authority is also refused by batch, whose coordinates name AX points.

Native E2Es must write the actual PNG/zoom, OCR and marks JSON, native fixture identity/geometry,
build identity, refusal receipts and final result. Static checks are not hardware acceptance.

## Implemented engine boundary

`Perceive` pairs one guarded native window image with before/after AX content, window identities
and intervention state. OCR receives the full-density masked source; returned-image PNG/JPEG
limits and annotated marks never reduce recognition resolution. Vision supplies lines/word boxes,
rectangles, contours and a dominant-background difference map. AX controls take precedence when
geometrically deduplicating marks. Native recognition concurrency, traversal, output and retained
image memory are bounded. Late recognition/capture callbacks cannot publish a cancelled result.

`PerceiveDisplay` applies image limits to the existing privacy-filtered native composition.
`Zoom` reads one session's retained masked source, including a display composition. It captures
nothing, preserves capture identity/age, maps each axis independently and checks original app
identities and current privacy/operator policy again. Turn end, disconnect, Pause and Stop release
retained frames. Text-only OCR never replaces the session's image.

Standalone screenshots opt into `captureAuthority`: their image ID is the one-use observation ID
and point coordinates are returned-image pixels. Paired AX observations retain screen-point
coordinates. Visual text/mark IDs are stored separately from AX IDs and resolve through session,
observation, intervention, current window/secure geometry and redacted-overlap checks before the
normal coordinate dispatcher consumes authority. Display images do not grant point-action authority.

Operator-only methods request screen access, read/change capture exclusions while preserving other
preferences, create a bounded privacy-masked activity thumbnail, classify app policy and admit idle
restart. Permission requests never mark a grant optimistically. Cached unresolved confirmation and
outstanding SCK/Vision jobs remain visible to restart admission. These mutations have no agent
permission-approval request. Active doctor has a preflight-gated 2×2 SCK probe with no selected app
windows; it examines dimensions and emits no pixels. Passive doctor does not call it.

## Native verification and remaining acceptance

The centrally run `rust-perception` suite uses the public Rust tool catalog and a real AppKit drawn
canvas. It writes small PNG, full-density zoom, padded secure-mask PNG/pixel measurements, annotated
marks, JPEG and refusal/click receipts. It covers OCR lines/words, secure omission, cross-session
and window/region refusals, retained-image identity and one-use OCR/screenshot-coordinate clicks.
`rust-recording` also runs actual 10/30 fps continuous native source recordings, decodes every
video frame, checks independent secure-control masks, regular timestamps and idle wall-clock
duration, and retains video/decoded-frame receipts. These authored suites still require central
build and VM receipts from the integrated product; this document does not claim a native pass.

Structured document output uses `engine: "rust_vision_layout"`, with transcripts and word boxes
from Vision plus grid segments from the same full-density masked image. Closed outer borders
and observed separators define real table cells, including merged rectangular cells and empty
closed cells. Broken outer borders and nonrectangular merges produce explicit ambiguity; a
nearby label or expected fixture value never creates a cell. Remaining compatible lines form
paragraphs; explicit bullet/number markers form lists. Output preserves the public structure
fields and line IDs, and adds evidence plus heuristic confidence metadata. It does not claim to
be Apple's Swift-only `RecognizeDocumentsRequest` or report statistically calibrated confidence.
The native document fixture covers irregular row sizes, a merged heading, a real empty cell,
wrapped paragraphs, numbered items and an incomplete grid. Native execution remains required.

The [topology report](rust-capture-vm-topology.md) records the user-approved release decision:
physical rotated/mixed-density hardware acceptance is excluded, not tested or passed. Feasible
VM geometry/scaling/multiwindow/Agent Desk coverage remains required. Fresh monthly OS confirmation,
all supported macOS versions and high-load stream behavior retain their own evidence scope.
