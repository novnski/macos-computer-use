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

Native E2Es must write the actual PNG/zoom, OCR and marks JSON, native fixture identity/geometry,
build identity, refusal receipts and final result. Static checks are not hardware acceptance.
