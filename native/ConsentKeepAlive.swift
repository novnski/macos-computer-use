import AppKit

/// macOS records the answer to the monthly Screen Recording confirmation ("…bypass the system
/// private window picker…") only while the process that raised it is still alive; replayd logs
/// "user acknowledgement refused" when the asker exits first, and the user's Allow is lost. While
/// a confirmation this worker raised may still be on screen, graceful exits wait (bounded) so the
/// answer is recorded. Passive: it reads recorded ScreenCaptureKit outcomes and never probes.
enum ConsentKeepAlive {
    /// How long after the last refused capture the worker keeps itself alive.
    static let window: TimeInterval = 300
    private static var timer: Timer?
    private(set) static var exitRequested: Date?

    /// The confirmation is on screen (macOS 15), or the last ScreenCaptureKit outcome was a refusal
    /// (macOS 26 and later) within the window.
    static var pending: Bool { settlesAt.map { $0 > Date() } ?? false }
    static var settlesAt: Date? {
        let consent = ScreenCaptureConsent.shared
        if consent.confirmationShowing { return Date().addingTimeInterval(window) }
        guard consent.lastOutcome == "declined", let at = consent.checkedAt else { return nil }
        return at.addingTimeInterval(window)
    }
    static func json() -> [String: Any] {
        let format = ISO8601DateFormatter()
        var row: [String: Any] = ["pending": pending, "windowSeconds": Int(window), "exitDeferred": timer != nil]
        if pending, let until = settlesAt { row["settlesAt"] = format.string(from: until) }
        if let requested = exitRequested { row["exitRequestedAt"] = format.string(from: requested) }
        return row
    }
    /// `shutdown_if_idle` while a confirmation is pending: keep running, exit once it settles.
    /// Returns nil when nothing is pending (the caller stops as before).
    static func deferExit() -> [String: Any]? {
        guard pending, let until = settlesAt else { return nil }
        exitWhenSettled()
        return ["stopping": true, "deferred": "screen_recording_consent_pending", "exitBy": ISO8601DateFormatter().string(from: until)]
    }
    /// Graceful exit (idle shutdown, stdin closed): immediate unless a confirmation is pending,
    /// then at most `window` after the last refusal. New work cancels a deferred idle exit.
    static func exitWhenSettled() {
        timer?.invalidate(); timer = nil
        exitRequested = exitRequested ?? Date()
        guard pending else { terminate(); return }
        let check = Timer(timeInterval: 1, repeats: true) { _ in
            guard !pending else { return }
            timer?.invalidate(); timer = nil
            if Feedback.current?.hasActiveTasks == true { exitRequested = nil; return }
            terminate()
        }
        RunLoop.main.add(check, forMode: .common)
        timer = check
    }
    /// A client started new work: it needs this worker, so a deferred idle exit no longer applies.
    static func cancelExit() {
        guard timer != nil else { return }
        timer?.invalidate(); timer = nil; exitRequested = nil
    }
    private static func terminate() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { NSApp.terminate(nil) }
    }
}
