import AppKit
import ApplicationServices

// macos_activate_app (docs/features/tool-loop.md, section 12c; docs/features/focus-guard.md,
// item 15). Round 3 answered `status: "dispatched"` with `isFrontmost: false` right after
// NSRunningApplication.activate, which macOS 14+ may ignore for a background caller or drop for
// an app still launching (System Information started and activated in one turn, 1d90419a; Notes,
// Preview). The activation is now confirmed: wait for the launch, then bring the app to the front
// through LaunchServices' open, the public call, Accessibility's frontmost attribute and the
// window server (FrontApp.swift), each confirmed against keyboard focus as well as NSWorkspace, and
// require the app to stay in front briefly before answering.

extension Worker {
    func activateApp(_ app: NSRunningApplication, previous: NSRunningApplication?) throws -> [String: Any] {
        let pid = app.processIdentifier
        let name = app.localizedName ?? app.bundleIdentifier ?? "The app"
        let started = Date()
        // A launch in progress drops activation requests.
        _ = try ForegroundLease.wait(5) { try feedback.check(); return app.isFinishedLaunching || app.isTerminated }
        guard !app.isTerminated else { try fail("app_terminated", "\(name) quit before it could be brought to the front.") }
        if app.isHidden { _ = app.unhide() }
        // Each route is confirmed against what keyboard input and System Events see (FrontApp.swift):
        // NSWorkspace alone accepted an activation that left the keys with the previous app.
        var (confirmed, methods) = try FrontApp.bring(app, routes: FrontApp.agentRoutes, budget: 4.5) { try feedback.check() }
        // Settled: still in front 300 ms later (nothing took it back).
        if confirmed { confirmed = !ForegroundLease.wait(0.3) { !FrontApp.isFront(pid) } }
        // Recorded also when unconfirmed: under when_idle the turn's end gives the user's app back
        // only if the activated app is in front then, so a late activation is undone too.
        ForegroundPolicy.shared.didActivate(app, previous: previous, session: sessionID)
        let elapsed = Int(Date().timeIntervalSince(started) * 1000)
        guard confirmed else {
            let now = FrontApp.describe()
            let focused = (now["focused"] as? [String: Any])?["name"] as? String
            throw Failure(code: "activation_unconfirmed",
                          message: "macOS did not keep \(name) in front for keyboard input (tried \(methods.joined(separator: ", ")) for \(elapsed) ms); \(focused ?? "another app") has the keyboard focus. It may still come forward: check isFrontmost in macos_list_apps before trying once more.",
                          details: ["methods": methods, "elapsedMs": elapsed, "frontmost": now])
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
