import AppKit

/// Every worker method acts on the user's Mac under a visible menu-bar indicator, except a small
/// passive allowlist. Enforced here, around the dispatch switch, so methods added later (and test
/// workers on private sockets) are covered without remembering to call feedback.begin.
enum MandatoryFeedback {
    /// Reads and lifecycle calls that touch no app: status, inventory, the setup window itself.
    static let passive: Set<String> = ["permissions", "capabilities", "feedback", "shutdown_if_idle", "turn_ended", "list_apps", "request_permissions",
        // Teach and demonstration polls only read the worker's own overlay (native/Teach.swift).
        "teach_poll", "teach_close", "demonstration_poll", "demonstration_stop"]
    /// Methods that open their own feedback frame, with the precise app and operation, before they
    /// act. They are not wrapped again: the focus guard classifies a frame's operation as a read or
    /// an action, and an extra frame would turn their reads ("observing", "reading text"…) into
    /// actions and add duplicate menu rows.
    static let selfReporting: Set<String> = ["observe", "observe_with_screenshot", "act", "screenshot", "browser_activity", "activate_app", "start_app", "menu", "blockers", "read_text"]
    /// Wrapped calls that only read. Their frames use a read operation so the focus guard never
    /// treats them as the agent acting on an app (which would let it undo the user's own switch).
    static let readMethods: Set<String> = ["notifications", "dock_items", "zoom", "workflow_describe", "workflow_resolve", "teach_show", "demonstration_start"]
    static func operation(_ method: String, _ input: [String: Any]) -> String {
        if readMethods.contains(method) { return FocusGuard.readingOperation }
        if method == "menu_extras", (input["operation"] as? String ?? "list") == "list" { return FocusGuard.readingOperation }
        if ["agent_desk", "focus_guard"].contains(method), (input["action"] as? String ?? "status") == "status" { return FocusGuard.readingOperation }
        return method
    }
}

/// Whether the menu-bar item can actually be seen. On a display with a camera housing, status
/// items that do not fit to the right of it are hidden by macOS without any API signal, and on
/// macOS 26+ the user can turn an app's menu-bar item off. Both are inferred from geometry and
/// window occlusion; nothing here changes the menu bar.
enum StatusItemProbe {
    static func report(_ item: NSStatusItem) -> [String: Any] {
        var row: [String: Any] = ["requestedVisible": item.isVisible]
        guard item.isVisible, let window = item.button?.window else {
            row["windowOnScreen"] = false
            row["likelyHidden"] = item.isVisible
            return row
        }
        let frame = window.frame
        let home = window.screen ?? NSScreen.screens.first { $0.frame.intersects(frame) }
        let occlusionVisible = window.occlusionState.contains(.visible)
        row["windowOnScreen"] = window.isVisible && home != nil
        row["occlusionVisible"] = occlusionVisible
        row["frame"] = ["x": frame.minX, "y": frame.minY, "width": frame.width, "height": frame.height]
        // Status items keep the same distance from the right edge on every display's menu bar.
        let fromRight = (home?.frame.maxX ?? frame.maxX) - frame.minX
        var notched: [[String: Any]] = []
        for screen in NSScreen.screens {
            guard #available(macOS 12.0, *), let right = screen.auxiliaryTopRightArea, screen.auxiliaryTopLeftArea != nil else { continue }
            let left = screen.frame.maxX - fromRight
            notched.append(["display": screen.localizedName, "hiddenBehindCameraHousing": left < right.minX, "spaceRightOfHousing": right.width, "itemDistanceFromRight": fromRight])
        }
        row["notchedDisplays"] = notched
        let hiddenOnNotch = notched.contains { $0["hiddenBehindCameraHousing"] as? Bool == true }
        row["likelyHidden"] = !window.isVisible || home == nil || !occlusionVisible || hiddenOnNotch
        return row
    }
    static func likelyHidden(_ item: NSStatusItem) -> Bool { report(item)["likelyHidden"] as? Bool ?? true }
}

extension Worker {
    /// The worker's request entry point: mandatory feedback around the method dispatch.
    func handle(_ input: [String: Any]) throws -> [String: Any] {
        let method = try string(input, "method")
        if MandatoryFeedback.passive.contains(method) { return try dispatch(input) }
        try Consent.shared.authorize(self, input)
        ConsentKeepAlive.cancelExit()
        if MandatoryFeedback.selfReporting.contains(method) { return try dispatch(input) }
        let target = feedbackTarget(method, input)
        try feedback.begin(app: target.name, operation: MandatoryFeedback.operation(method, input), session: sessionID, pid: target.pid, taskId: input["taskId"] as? String)
        defer { feedback.finish() }
        // Fallback cue when the menu-bar item cannot be seen: the agent cursor on the target window.
        if StatusItemProbe.likelyHidden(feedback.item), let pid = target.pid,
           let window = windowInfo(pid, cached: true).first(where: { $0["onScreen"] as? Bool == true }), let windowId = window["windowId"] as? Int,
           let bounds = window["bounds"] as? [String: Any], let x = bounds["X"] as? Double, let y = bounds["Y"] as? Double {
            try feedback.move(to: CGPoint(x: x + 24, y: y + 14), above: windowId)
        }
        return try dispatch(input)
    }
    /// The app a call acts on when it is known before dispatch: an explicit app or the app of the
    /// observation an action uses. A clipboard request acts on the system clipboard, not on the
    /// browser that sent it, so its row names the browser without making it a focus-guard target.
    func feedbackTarget(_ method: String, _ input: [String: Any]) -> (name: String, pid: pid_t?) {
        if method == "shortcut_run", let label = input["activityLabel"] as? String { return (label, nil) }
        if method == "clipboard" {
            let browser = (input["requester"] as? Int).flatMap { $0 > 0 ? runningApplication(pid_t($0))?.localizedName : nil }
            return (browser.map { "Clipboard for \($0)" } ?? "Clipboard", nil)
        }
        if let identity = input["app"] as? String, let app = try? resolve(identity) { return (app.localizedName ?? identity, app.processIdentifier) }
        if let id = input["observationId"] as? String, let pid = snapshots[id]?.pid { return (runningApplication(pid)?.localizedName ?? "App", pid) }
        return ("macOS Computer Use", nil)
    }
}
