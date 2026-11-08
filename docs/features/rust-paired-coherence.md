# Paired-read coherence in the Rust engine

`macos_observe {includeScreenshot: true}` returns an accessibility tree and the image of one
window that belong together. This page ports the paired-read rules of
[the tool loop](tool-loop.md#paired-observations-nativeobservationswift-nativecaptureprivacyswift)
(legacy `native/Observation.swift`) to the Rust engine, so that `e2e/coherence.ts` phase 2 runs on
the shipped product. The main work is in `crates/mcu-engine/src/native_pair_monitor.inc.rs` and
`service_perception_pairing.inc.rs`.

## Failure modes (written before implementation, 2026-11-08)

1. Notification counts are reported without a real observer. `notificationRegistrations` must
   count only `AXObserverAddNotification` calls that returned success, and
   `notificationsDuringCapture` only callbacks macOS delivered.
2. The observer is registered but its callbacks are never delivered, because no run loop serves
   its source. The count stays 0 and a changing UI is accepted as unchanged. The source therefore
   runs on its own thread's run loop for the whole pairing.
3. A notification during the capture is ignored, and the pair is accepted as unchanged
   (`validated_before_after` with notifications above 0).
4. The volatile rule lets a layout change through. Only the values of elements whose role
   changes by itself (static text, progress, busy, level, value and relevance indicators) may
   differ, and only when every notification was a value change of such an element. Windows,
   frames, titles, roles, element identities and every other value must still match.
5. A retry follows input from the user or another client, or replays anything. Input during the
   pairing never retries. A retry only reads and captures again; it sends nothing.
6. Retries are unbounded or run past the capture budget. A slow tree then ends as a cut read
   instead of `observation_changed`.
7. The tree-only result (`screenshotSkipped`) still returns an image or pixel authority, or leaves
   the earlier observation usable.
8. `stateHash` hashes the before-read, or includes secure values. It must hash the returned
   after-state, and secure values never enter it, because the observation omits them.
9. The observer outlives the request, or registers without bound. Registration is bounded in
   elements and time; every registration is removed and the thread exits when pairing ends.
10. A failure exposes app content. Refusal details name keys, roles and counts only.
11. A truncated tree's image misses a secure field the cut tree did not reach. Rust fills every
    image from complete window scans taken before and after the pixels
    ([capture privacy, Rust](capture-privacy-rust.md)), so this holds for a cut tree too.

## Behavior

- **Monitor.** On the first attempt the engine starts an AX observer for the app's process on
  a dedicated run-loop thread. It registers on the application element (focus, main window,
  window created, layout), on each window and sheet (moved, resized, layout, title, destroyed),
  and on up to 400 observed elements (value, selected text, title, destroyed). Each registration
  has a 0.1 s messaging timeout, and registration stops after 1.5 s. Later attempts register
  elements that appeared since.
- **Attempts.** Each attempt reads the tree, captures the window, prepares the image and reads
  the tree again. The pair is accepted when:
  - **Strict** (`validated_before_after`): no notification arrived and both reads match: app,
    windows, elements and full value fingerprints.
  - **Layout** (`validated_layout`): every notification was a value change of a volatile-role
    element, and the reads match once those elements' values are set aside. `volatile` lists the
    element IDs whose value moved.

  When the reads differ and nobody gave input, the engine waits until accessibility has been
  quiet for 0.25 s (at most 1 s) and tries again, up to 3 attempts. A window or sheet still
  opening or filling in gets 0.4 s quiet, at least 0.5 s of waiting and up to 8 attempts, within
  5 s of the start. A retry starts only while 1.5 times the last attempt still fits in the 8 s
  budget.
- **Result.** `coherence {mode, windowId, stateHash, notificationRegistrations,
  notificationsDuringCapture, startedAt, finishedAt, volatile?}`, and `captureAttempts` when more
  than one attempt ran. `stateHash` is the SHA-256 of the returned after-state.
- **Tree alone.** `macos_observe {includeScreenshot: true}` on a UI that never settles returns
  the last tree without an image: `screenshotSkipped {code: "observation_changed"}`. Its pixels
  are discarded and no capture authority is published. Other callers (`macos_screenshot`, OCR,
  marks, JS pairs) still refuse with `observation_changed`.
