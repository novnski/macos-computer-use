import AppKit

/// Opt-in per-phase timings for one action (`timings: true`, sent by the server when
/// MACOS_COMPUTER_USE_TIMINGS=1; docs/features/batch.md). Main thread only, like every action.
/// Off by default: every mark is a nil check.
enum PhaseTimings {
    private static var phases: [String: Double]?
    private static var last: TimeInterval = 0
    private static var started: TimeInterval = 0
    static func start(_ input: [String: Any]) {
        phases = input["timings"] as? Bool == true ? [:] : nil
        started = ProcessInfo.processInfo.systemUptime
        last = started
    }
    /// Time since the previous mark, added to `name`.
    static func mark(_ name: String) {
        guard phases != nil else { return }
        let now = ProcessInfo.processInfo.systemUptime
        phases?[name, default: 0] += (now - last) * 1000
        last = now
    }
    static func finish(into result: inout [String: Any]) {
        guard var phases = phases else { return }
        phases["workerTotal"] = (ProcessInfo.processInfo.systemUptime - started) * 1000
        result["timings"] = phases.mapValues { ($0 * 10).rounded() / 10 }
        self.phases = nil
    }
}

extension Worker {
    /// The `act` method: text and mark targets, native-action preparation, an optional foreground
    /// lease, then the action with its effect. Phases: prepare, lease (waiting and activation),
    /// validate, effectBefore, dispatch, settle (full effect only), effectAfter, leaseRestore.
    func actEntry(_ input: [String: Any]) throws -> [String: Any] {
        PhaseTimings.start(input)
        var prepared = try resolveTextTarget(prepareNativeAction(resolveMarkTarget(screenCoordinates(input))))
        let upgraded = try foregroundDelivery(&prepared)
        let targetPid = (prepared["observationId"] as? String).flatMap { snapshots[$0]?.pid }
        PhaseTimings.mark("prepare")
        var result = try ForegroundLease.run(self, prepared) { input in
            PhaseTimings.mark("lease")
            return try self.actWithEffect(input)
        }
        if upgraded { result["deliveryUpgrade"] = "foreground_lease" }
        if let pid = targetPid { backgroundHint(&result, prepared, pid: pid) }
        PhaseTimings.mark("leaseRestore")
        PhaseTimings.finish(into: &result)
        return result
    }
    /// Input to an app in the background that changed nothing: some views ignore it while their
    /// window is inactive (System Settings' sidebar and search results, macOSWorld ce71ae98). Say
    /// so, with the routes the user's policy allows (docs/features/tool-loop.md, section 11o).
    func backgroundHint(_ result: inout [String: Any], _ input: [String: Any], pid: pid_t) {
        guard ["click", "press_key", "scroll", "secondary_action", "type_text"].contains(input["operation"] as? String ?? ""),
              ["no_visible_change", "unknown"].contains((result["effect"] as? [String: Any])?["kind"] as? String ?? ""),
              result["lease"] == nil, ForegroundPolicy.shared.mode != .never,
              NSWorkspace.shared.frontmostApplication?.processIdentifier != pid else { return }
        let message = result["message"] as? String ?? ""
        result["message"] = message + " The app is in the background, and some views ignore background input while their window is inactive: if this should have changed something, retry once with delivery \"foreground\", or bring the app in front with macos_activate_app (the user's policy allows it)."
    }
    /// delivery "foreground" for an app in the background (docs/features/tool-loop.md, section 6):
    /// a foreground lease when the user's policy allows it (activate, act, give the user's app back),
    /// else the policy's refusal with the alternative. Pure AX operations need no foreground.
    func foregroundDelivery(_ input: inout [String: Any]) throws -> Bool {
        guard input["delivery"] as? String == "foreground", input["foreground"] == nil || input["foreground"] is NSNull,
              !["set_value", "select_text", "secondary_action", "scroll_to", "menu_invoke"].contains(input["operation"] as? String ?? "") else { return false }
        let state = try validSnapshot(input)
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier != state.pid else { return false }
        if ForegroundPolicy.shared.mode == .never {
            throw Failure(code: "foreground_blocked_by_policy", message: "delivery \"foreground\" needs the app in front, and the user's foreground policy is \"never\". Nothing was sent. Use delivery \"background\" (the default), which sends input without raising the app.")
        }
        input["foreground"] = "lease"
        return true
    }
}
