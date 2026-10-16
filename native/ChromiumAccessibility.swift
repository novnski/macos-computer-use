import ApplicationServices
import Foundation

/// Processes already asked for their web accessibility tree through AXEnhancedUserInterface.
private var enhancedInterfaceRequested = Set<pid_t>()
/// What each Chromium-family process answered (docs/features/marks.md, Electron).
private var webAccessibilityAnswers: [pid_t: [String: Any]] = [:]

extension Worker {
    /// Asks a Chromium-family app to publish its web accessibility tree.
    ///
    /// Electron documents `AXManualAccessibility` for assistive clients. Chrome for Testing 153 on
    /// macOS 27.0.1 rejects it (kAXErrorAttributeUnsupported) and publishes `AXWebArea` content
    /// about two seconds after `AXEnhancedUserInterface` is set (the attribute VoiceOver sets),
    /// even though that set call reports kAXErrorNotImplemented. Setting it again on every
    /// observation kept the web tree from ever appearing, so it is requested once per process.
    /// The fallback is limited to apps detected as Chromium, because the enhanced-interface flag
    /// changes AppKit window behavior (animated AX-driven moves) in other apps.
    func enableWebAccessibility(_ root: AXUIElement, pid: pid_t) {
        let manual = AXUIElementSetAttributeValue(root, "AXManualAccessibility" as CFString, kCFBooleanTrue)
        guard PointerPolicy.kind(runningApplication(pid)) == .chromium else { return }
        var answer: [String: Any] = webAccessibilityAnswers[pid] ?? ["firstRequestedAt": ISO8601DateFormatter().string(from: Date())]
        answer["manualAccessibility"] = manual == .success ? "accepted" : "refused (AXError \(manual.rawValue))"
        defer { webAccessibilityAnswers[pid] = answer }
        guard manual != .success, !enhancedInterfaceRequested.contains(pid) else { return }
        enhancedInterfaceRequested.insert(pid)
        let enhanced = AXUIElementSetAttributeValue(root, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
        answer["enhancedUserInterface"] = "requested (AXError \(enhanced.rawValue))"
    }
    /// The Chromium-family answer to the requests above, or nil for other apps.
    func webAccessibilityStatus(_ pid: pid_t) -> [String: Any]? { webAccessibilityAnswers[pid] }
}
