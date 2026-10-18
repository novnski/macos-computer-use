import AppKit
import ApplicationServices

// macos_activate_app (docs/features/tool-loop.md, section 12c; docs/features/focus-guard.md,
// item 15). Round 3 answered `status: "dispatched"` with `isFrontmost: false` right after
// NSRunningApplication.activate, which macOS 14+ may ignore for a background caller or drop for
// an app still launching (System Information started and activated in one turn, 1d90419a; Notes,
// Preview). The activation is now confirmed: wait for the launch, ask through the public call, then
// Accessibility's frontmost attribute, then the window server (FrontProcess, the focus guard's own
// fallback), and require the app to stay in front briefly before answering.

extension Worker {
    func activateApp(_ app: NSRunningApplication, previous: NSRunningApplication?) throws -> [String: Any] {
        let pid = app.processIdentifier
        let name = app.localizedName ?? app.bundleIdentifier ?? "The app"
        let started = Date()
        func front() -> Bool { NSWorkspace.shared.frontmostApplication?.processIdentifier == pid }
        // A launch in progress drops activation requests.
        _ = try ForegroundLease.wait(5) { try feedback.check(); return app.isFinishedLaunching || app.isTerminated }
        guard !app.isTerminated else { try fail("app_terminated", "\(name) quit before it could be brought to the front.") }
        // The usual 3 s allowance while it comes forward; the longer one only once confirmed.
        FocusGuard.shared.allowActivation(pid)
        var methods = ["activate"]
        if app.isHidden { _ = app.unhide() }
        _ = app.activate(options: [])
        var confirmed = try ForegroundLease.wait(1) { try feedback.check(); return front() }
        if !confirmed {
            methods.append("accessibility_frontmost")
            let root = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(root, 1)
            _ = AXUIElementSetAttributeValue(root, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
            confirmed = try ForegroundLease.wait(0.75) { try feedback.check(); return front() }
        }
        if !confirmed, FrontProcess.activate(pid) {
            methods.append("skylight_front_process")
            confirmed = try ForegroundLease.wait(0.75) { try feedback.check(); return front() }
        }
        // Settled: still in front 300 ms later (nothing took it back).
        if confirmed { confirmed = !ForegroundLease.wait(0.3) { !front() } }
        // Recorded also when unconfirmed: under when_idle the turn's end gives the user's app back
        // only if the activated app is in front then, so a late activation is undone too.
        ForegroundPolicy.shared.didActivate(app, previous: previous, session: sessionID)
        let elapsed = Int(Date().timeIntervalSince(started) * 1000)
        guard confirmed else {
            let now = NSWorkspace.shared.frontmostApplication
            throw Failure(code: "activation_unconfirmed",
                          message: "macOS did not keep \(name) in front (tried \(methods.joined(separator: ", ")) for \(elapsed) ms); \(now?.localizedName ?? "another app") is in front. It may still come forward: check isFrontmost in macos_list_apps before trying once more.",
                          details: ["methods": methods, "elapsedMs": elapsed, "frontmost": now.map { ["pid": Int($0.processIdentifier), "bundleId": $0.bundleIdentifier ?? ""] } ?? NSNull()])
        }
        // The focus guard keeps the app the agent brought in front there for the session: its own
        // later activation (a launch finishing, a window it opens) is not reverted.
        FocusGuard.shared.confirmExplicitActivation(pid, session: sessionID)
        // Reverts of the app's own launch-time activation came before this one and no longer apply.
        FocusGuard.shared.discardSelfActivations(pid, before: started, session: sessionID)
        var json = appJSON(app)
        json["isFrontmost"] = true
        return ["status": "frontmost", "app": json, "activation": ["method": methods.last ?? "activate", "ms": elapsed]]
    }
}
