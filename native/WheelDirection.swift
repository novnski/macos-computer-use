import AppKit
import Foundation

/// Which wheel sign scrolls toward the end (down/right) in this login session.
///
/// Measured on macOS 27.0.1 (Apple M3 Max, natural scrolling on): the window server treats a wheel
/// event posted to a process like device input. It flips the delta and smooths it into a train of
/// events (a posted -120 arrived in AppKit as 0, +22, +32, +35, … and scrolled up), for AppKit and
/// for Chrome alike. Setting the "direction inverted from device" field (CGEvent field 137, behind
/// `NSEvent.isDirectionInvertedFromDevice`) to 0 or 1 changed neither the sign nor the result; the
/// field arrived exactly as posted. In a macOS VM the same posted event arrives once, unchanged
/// (AppKit fixture: -300 and +150 received; Chrome: DOM deltaY -300 for a posted +300), although
/// the worker read natural scrolling as on. So the inversion belongs to the session, not to the
/// app type or the preference alone: the worker measures it by posting one wheel event to itself.
/// See docs/features/chromium-input.md, "Scroll direction under natural scrolling".
enum WheelDirection {
    /// `source` is `measured`, `preference` (nothing arrived) or `override`.
    struct Session { let inverted: Bool; let source: String; let natural: Bool }
    /// Results per natural-scrolling value, so a changed preference is measured again.
    private static var measured: [Bool: Bool] = [:]

    /// `com.apple.swipescrolldirection` from the global domain, read fresh on every call (a running
    /// worker must see a changed setting). macOS treats a missing value as on.
    static var naturalScrolling: Bool {
        CFPreferencesAppSynchronize(kCFPreferencesAnyApplication)
        return (CFPreferencesCopyAppValue("com.apple.swipescrolldirection" as CFString, kCFPreferencesAnyApplication) as? Bool) ?? true
    }

    /// Posts one small toward-end wheel event to this process and reads the sign AppKit delivers.
    /// Main thread only (it dequeues with `NSApp.nextEvent`). When nothing arrives within the
    /// timeout, falls back to the preference (the pre-4acd59c behavior) and says so.
    static func session() -> Session {
        let natural = naturalScrolling
        // An escape hatch where the measurement is wrong or unavailable. The E2E also sets the
        // opposite value to force a wrong-way wheel and check the scroll-bar repair.
        if let forced = ProcessInfo.processInfo.environment["MACOS_COMPUTER_USE_WHEEL_INVERTED"], ["0", "1"].contains(forced) {
            return Session(inverted: forced == "1", source: "override", natural: natural)
        }
        if let inverted = measured[natural] { return Session(inverted: inverted, source: "measured", natural: natural) }
        guard Thread.isMainThread, let source = CGEventSource(stateID: .hidSystemState),
              let probe = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 1, wheel1: -40, wheel2: 0, wheel3: 0) else {
            return Session(inverted: natural, source: "preference", natural: natural)
        }
        probe.postToPid(getpid())
        let deadline = Date().addingTimeInterval(0.5)
        while let event = NSApp.nextEvent(matching: .scrollWheel, until: deadline, inMode: .default, dequeue: true) {
            // The smoothed train starts with a zero delta; the worker has no window that takes
            // pointer input, so the only wheel events it receives are its own.
            guard event.scrollingDeltaY != 0 else { continue }
            let inverted = event.scrollingDeltaY > 0
            measured[natural] = inverted
            // The window server keeps smoothing the probe for about 250 ms, and a wheel posted to
            // another app meanwhile starts with the probe's remainder (measured: the fixture got
            // +11 before its -18, -33, … train). Let the train end before the real event is posted.
            let end = Date().addingTimeInterval(1)
            while Date() < end, NSApp.nextEvent(matching: .scrollWheel, until: Date().addingTimeInterval(0.15), inMode: .default, dequeue: true) != nil {}
            return Session(inverted: inverted, source: "measured", natural: natural)
        }
        return Session(inverted: natural, source: "preference", natural: natural)
    }
}
