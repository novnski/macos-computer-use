import AppKit

/// A worker launched for E2E (`--e2e-test-grants`) stays out of the user's way whatever starts it
/// (docs/FAILURE-CONTRACT.md, "Test workers"): it never serves the user's shared socket, never
/// opens its setup window in front, and if anything activates it anyway (a reopen event, a launch
/// the system treats as a foreground launch) the app that was in front gets the foreground back
/// at once. Each such incident is reported in macos_feedback under `testWorker`.
enum TestWorker {
    static let flagged = CommandLine.arguments.contains("--e2e-test-grants")
    private static var previous: NSRunningApplication?
    private static var incidents: [[String: Any]] = []
    private static var observer: NSObjectProtocol?

    /// `--daemon` on the user's control.sock with the test flag: refused before anything listens.
    static var wantsSharedSocket: Bool {
        guard flagged, let index = CommandLine.arguments.firstIndex(of: "--daemon"), CommandLine.arguments.count > index + 1 else { return false }
        let path = URL(fileURLWithPath: CommandLine.arguments[index + 1]).standardizedFileURL.path
        return path == URL(fileURLWithPath: Consent.defaultSocket).standardizedFileURL.path
    }

    /// Main thread, before the run loop starts.
    static func guardForeground() {
        guard flagged, observer == nil else { return }
        previous = NSWorkspace.shared.frontmostApplication.flatMap { $0.processIdentifier == getpid() ? nil : $0 }
        observer = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { note in
            guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
            guard app.processIdentifier == getpid() else { previous = app; return }
            let back = previous.flatMap { $0.isTerminated ? nil : $0 }
            // An active app may hand activation to another; without one, stepping back lets macOS
            // choose the next app.
            let restored = back?.activate(options: []) ?? false
            if !restored { NSApp.deactivate() }
            incidents.append(["at": Int(Date().timeIntervalSince1970 * 1000), "restored": restored,
                              "returnedTo": back.map { ["pid": Int($0.processIdentifier), "bundleId": $0.bundleIdentifier ?? ""] } ?? NSNull()])
            incidents = Array(incidents.suffix(20))
            fputs("macos-computer-use: a test worker was activated; the foreground went back to \(back?.bundleIdentifier ?? "the next app")\n", stderr)
        }
    }

    static var status: [String: Any] { ["selfActivations": incidents.count, "incidents": incidents] }
}
