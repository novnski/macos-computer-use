import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

/// Processes already asked for their web accessibility tree through AXEnhancedUserInterface.
private var enhancedInterfaceRequested = Set<pid_t>()
/// What each Chromium-family process answered (docs/features/marks.md, Electron).
private var webAccessibilityAnswers: [pid_t: [String: Any]] = [:]
private var webAccessibilityOwners: [pid_t: NSRunningApplication] = [:]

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
        // Electron debounces enable requests; don't restart setup on every observation.
        // https://github.com/electron/electron/blob/main/shell/browser/mac/electron_application.mm
        if let owner = webAccessibilityOwners[pid] {
            if !owner.isTerminated, webAccessibilityAnswers[pid] != nil { return }
            webAccessibilityAnswers.removeValue(forKey: pid)
            enhancedInterfaceRequested.remove(pid)
            webAccessibilityOwners.removeValue(forKey: pid)
        }
        let set = { AXUIElementSetAttributeValue(root, "AXManualAccessibility" as CFString, kCFBooleanTrue) }
        guard let manual = AXReadBudget.current.map({ $0.perform(root, set) }) ?? set() else { return }
        guard PointerPolicy.kind(runningApplication(pid)) == .chromium else { return }
        webAccessibilityOwners[pid] = runningApplication(pid)
        var answer: [String: Any] = webAccessibilityAnswers[pid] ?? ["firstRequestedAt": ISO8601DateFormatter().string(from: Date())]
        answer["manualAccessibility"] = manual == .success ? "accepted" : "refused (AXError \(manual.rawValue))"
        defer { webAccessibilityAnswers[pid] = answer }
        if manual == .success {
            // Basic web nodes can appear before Electron's complete AX mode accepts actions.
            // Bound the initial settle by the existing read budget. Electron's getter can
            // remain false with additional mode bits, so readback is evidence, not proof of
            // input readiness. Native effect checks still verify each requested action.
            let started = Date()
            let deadline = min(started.addingTimeInterval(3), AXReadBudget.current?.deadline ?? started.addingTimeInterval(3))
            var ready = attribute(root, "AXManualAccessibility") as? Bool
            while ready == false, Date() < deadline {
                Thread.sleep(forTimeInterval: 0.025)
                ready = attribute(root, "AXManualAccessibility") as? Bool
            }
            answer["modeReadback"] = ready ?? false
            answer["setupEvidence"] = ready == true ? "mode_reported_complete" : "request_accepted_readback_unverified"
            answer["enableWaitMs"] = (Date().timeIntervalSince(started) * 1000).rounded()
        }
        guard manual != .success, !enhancedInterfaceRequested.contains(pid) else { return }
        enhancedInterfaceRequested.insert(pid)
        let enhanced = AXUIElementSetAttributeValue(root, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
        answer["enhancedUserInterface"] = "requested (AXError \(enhanced.rawValue))"
    }
    /// The Chromium-family answer to the requests above plus how much of the app's front window
    /// other windows cover, or nil for other apps.
    func webAccessibilityStatus(_ pid: pid_t) -> [String: Any]? {
        guard var status = webAccessibilityAnswers[pid] else { return nil }
        if let covered = chromiumCoverage(pid) {
            status["covered"] = (covered * 100).rounded() / 100
            // Measured with the Electron 43 fixture (docs/features/marks.md): with its window fully
            // covered, Chromium kept its accessibility tree and ran AXPress, but dropped background
            // pointer clicks and typed text and stopped repainting, so captures were stale.
            if covered >= 0.9 {
                status["note"] = "Other windows cover this Chromium window, so Chromium treats it as hidden: it stops repainting (captures are stale) and may drop background clicks and typing. Accessibility actions still work. Uncover the window or move it to the Agent Desk before relying on pixels or pointer input."
            }
        }
        return status
    }
    /// Share of the app's frontmost on-screen window hidden by windows in front of it (20 × 20 grid).
    func chromiumCoverage(_ pid: pid_t) -> Double? {
        let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        func bounds(_ row: [String: Any]) -> CGRect? { (row[kCGWindowBounds as String] as? [String: Any]).flatMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) } }
        guard let index = rows.firstIndex(where: { ($0[kCGWindowOwnerPID as String] as? Int) == Int(pid) && ($0[kCGWindowLayer as String] as? Int) == 0 }),
              let window = bounds(rows[index]), window.width > 0, window.height > 0 else { return nil }
        let covers = rows[..<index].filter { row in
            let layer = row[kCGWindowLayer as String] as? Int ?? 0
            return (0...8).contains(layer) && ((row[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1) > 0.5 && (row[kCGWindowOwnerPID as String] as? Int) != Int(pid)
        }.compactMap(bounds)
        guard !covers.isEmpty else { return 0 }
        var hidden = 0
        for row in 0..<20 { for column in 0..<20 {
            let point = CGPoint(x: window.minX + (CGFloat(column) + 0.5) * window.width / 20, y: window.minY + (CGFloat(row) + 0.5) * window.height / 20)
            if covers.contains(where: { $0.contains(point) }) { hidden += 1 }
        } }
        return Double(hidden) / 400
    }
}
