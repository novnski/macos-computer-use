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
        // Kept for the no-effect hint: the action consumes the observation.
        let state = (prepared["observationId"] as? String).flatMap { snapshots[$0] }
        PhaseTimings.mark("prepare")
        let used = prepared["observationId"] as? String
        let operation = prepared["operation"] as? String ?? "action"
        var result: [String: Any]
        do {
            result = try ForegroundLease.run(self, prepared) { input in
                PhaseTimings.mark("lease")
                return try self.actWithEffect(input)
            }
        } catch {
            if let id = used, state != nil, snapshots[id] == nil { retire(id, operation, successor: nil, failure: (error as? Failure)?.code) }
            throw error
        }
        if let id = used, state != nil, snapshots[id] == nil { retire(id, operation, successor: result["observationId"] as? String, failure: nil) }
        if upgraded { result["deliveryUpgrade"] = "foreground_lease" }
        if let state = state { noEffectHint(&result, prepared, state) }
        PhaseTimings.mark("leaseRestore")
        PhaseTimings.finish(into: &result)
        return result
    }
    func retire(_ id: String, _ operation: String, successor: String?, failure: String?) {
        let now = Date()
        retired = retired.filter { now.timeIntervalSince($0.value.at) < 600 }
        if retired.count >= 64, let oldest = retired.min(by: { $0.value.at < $1.value.at })?.key { retired.removeValue(forKey: oldest) }
        retired[id] = (operation.replacingOccurrences(of: "_", with: " "), successor, failure, now)
    }
    /// Input that changed nothing (docs/features/tool-loop.md, sections 11o and 11t):
    /// - In a Qt app, Qt's accessibility often accepts AXPress without acting (Anaconda Navigator's
    ///   tabs, MacArena c377a2d0), so an element click names a coordinate click at the element's
    ///   center; pointer input may have worked unreported, so the message asks for a screenshot.
    /// - In the background, some views ignore input while their window is inactive (System
    ///   Settings' sidebar and search results, macOSWorld ce71ae98): the routes the user's policy
    ///   allows.
    func noEffectHint(_ result: inout [String: Any], _ input: [String: Any], _ state: Snapshot) {
        let operation = input["operation"] as? String ?? ""
        guard ["click", "press_key", "scroll", "secondary_action", "type_text"].contains(operation),
              ["no_visible_change", "unknown"].contains((result["effect"] as? [String: Any])?["kind"] as? String ?? ""),
              result["lease"] == nil else { return }
        var hints: [String] = []
        if QtApps.isQt(state.pid) {
            let name = runningApplication(state.pid)?.localizedName ?? state.bundle
            if operation == "click", result["pointer"] == nil,
               let item = (input["elementId"] as? String).flatMap({ state.targets[$0] }), let rect = frame(item.element) ?? item.frame {
                hints.append("\(name) is a Qt app, and Qt controls often accept AXPress without acting: if this should have changed something, retry once with a coordinate click at the element's center (x \(Int(rect.midX.rounded())), y \(Int(rect.midY.rounded()))).")
            } else {
                hints.append("\(name) is a Qt app, which reports few changes to accessibility (a list's selection often not): look at a screenshot before you retry.")
            }
        }
        if ForegroundPolicy.shared.mode != .never, NSWorkspace.shared.frontmostApplication?.processIdentifier != state.pid {
            hints.append("The app is in the background, and some views ignore background input while their window is inactive: if this should have changed something, retry once with delivery \"foreground\", or bring the app in front with macos_activate_app (the user's policy allows it).")
        }
        guard !hints.isEmpty else { return }
        let message = result["message"] as? String ?? ""
        result["message"] = ((message.isEmpty ? [] : [message]) + hints).joined(separator: " ")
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
