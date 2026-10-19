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
    func actEntry(_ request: [String: Any]) throws -> [String: Any] {
        PhaseTimings.start(request)
        let input = try implicitObservation(request)
        var prepared = try resolveTextTarget(prepareNativeAction(resolveMarkTarget(screenCoordinates(input))))
        let upgraded = try foregroundDelivery(&prepared)
        // Kept for the no-effect hint: the action consumes the observation.
        let state = (prepared["observationId"] as? String).flatMap { snapshots[$0] }
        PhaseTimings.mark("prepare")
        let used = prepared["observationId"] as? String
        let operation = prepared["operation"] as? String ?? "action"
        var result: [String: Any]
        let dispatchStarted = Date()
        do {
            result = try ForegroundLease.run(self, prepared) { input in
                PhaseTimings.mark("lease")
                return try self.actWithEffect(input)
            }
            if let pid = state?.pid {
                lastActed[pid] = dispatchStarted
                retireObservations(of: pid, before: dispatchStarted, keep: result["observationId"] as? String, operation: verb(operation))
            }
        } catch {
            if (error as? Failure)?.sentNothing != true, let pid = state?.pid { lastActed[pid] = dispatchStarted }
            // An action that got as far as input used up its observation; only then do the app's
            // other observations go with it (a refusal before that, such as outside input since
            // the read, leaves them as they were).
            if (error as? Failure)?.sentNothing != true, let id = used, let pid = state?.pid, snapshots[id] == nil {
                retireObservations(of: pid, before: dispatchStarted, keep: nil, operation: verb(operation))
            }
            if let id = used, let state = state, snapshots[id] == nil {
                // act() consumed the observation on the way in. A refusal that sent nothing leaves it
                // valid (docs/features/tool-loop.md, section 12a), unless another observation of the
                // app replaced it meanwhile.
                if (error as? Failure)?.sentNothing == true, !snapshots.values.contains(where: { $0.pid == state.pid && $0.created > state.created }) { snapshots[id] = state }
                else { retire(id, .used(operation: verb(operation), failure: (error as? Failure)?.code ?? "error", note: nil)) }
            }
            if (error as? Failure)?.sentNothing != true, let pid = state?.pid {
                needsObservation[pid] = "its last action failed after sending input (\((error as? Failure)?.code ?? "error"))"
            }
            throw error
        }
        if let pid = state?.pid {
            // Without a next observation, an effect read from the app after the action (it changed)
            // makes the outcome known; otherwise the app waits for a look, and the refusal says why
            // (smoke-2 258922d0).
            let kind = (result["effect"] as? [String: Any])?["kind"] as? String
            if let next = result["observationId"] as? String { looked(pid, id: next) }
            else if kind == "changed", result["lateAction"] == nil { needsObservation.removeValue(forKey: pid) }
            else {
                needsObservation[pid] = result["lateAction"] != nil ? "its last action got no answer in time, so it was not confirmed"
                    : prepared["coordinateSpace"] as? String == "screenshot" ? "its last action used a screenshot's captureId (one action, no next observation) and showed no confirmed change"
                    : "its last action returned no next observation and showed no confirmed change"
            }
        }
        if input["implicitObservation"] as? Bool == true { result["implicitObservation"] = true }
        // A plain key without an observationId ran on the session's fresh look (item 103).
        if let look = input["observedImplicitly"] as? String { result["usedObservation"] = look }
        if let key = input["shortcut"] as? String { result["shortcut"] = ["key": key, "pressedAs": input["path"] ?? []] }
        if let id = used, state != nil, snapshots[id] == nil {
            let next = result["observationId"] as? String
            // Dispatched without a next observation: say why, instead of calling it a failure (258922d0).
            let note = next != nil ? nil : prepared["coordinateSpace"] as? String == "screenshot"
                ? "a screenshot's captureId authorizes one action. Take a new screenshot or observe for the next one."
                : result["lateAction"] != nil ? "the app answered late, so it was not confirmed. Observe before deciding what to do."
                : "observe again before deciding what to do."
            retire(id, .used(operation: verb(operation), failure: nil, note: note), successor: next)
        }
        if upgraded { result["deliveryUpgrade"] = "foreground_lease" }
        // includeScreenshot (docs/features/tool-loop.md, section 15): the paired read after the
        // action, its settle and any lease. Its failure is reported, never the action's.
        if input["includeScreenshot"] as? Bool == true, let pid = state?.pid {
            do {
                var capture: [String: Any] = ["app": String(pid)]
                if let image = input["image"] { capture["image"] = image }
                let paired = try observeWithScreenshot(capture)
                // A fresh look: it also lifts the observation-free gate (section 14, item 3). Its
                // elements go with its ID, so every listed element is usable (review of 4496d9b).
                if let next = paired["observationId"] {
                    // The action's new elements first: a sheet or dialog it opened comes last in tree
                    // order, after the window's rows, and the list shows 40.
                    let fresh = Set((result["elements"] as? [[String: Any]] ?? []).compactMap { $0["elementId"] as? String })
                    let rows = paired["elements"] as? [[String: Any]] ?? []
                    let isFresh = { (row: [String: Any]) in fresh.contains(row["elementId"] as? String ?? "") }
                    result["observationId"] = next
                    result["elements"] = rows.filter(isFresh) + rows.filter { !isFresh($0) }
                    looked(pid, id: next as? String)
                }
                result["screenshot"] = paired["screenshot"] ?? NSNull()
                // The screenshot is that look: no "take a new screenshot" for a captureId click.
                result["message"] = "Dispatched, not verified. Never replay it blindly. The screenshot and observationId are a fresh read after the action."
            } catch let failure as Failure {
                result["screenshot"] = ["error": ["code": failure.code, "message": failure.message]]
                // A read that failed after it began replaced the action's next observation: return
                // no ID rather than a dead one (review of 4496d9b). One that failed before (no
                // permission, no window) left it usable.
                if let id = result["observationId"] as? String, snapshots[id] == nil {
                    result["observationId"] = NSNull()
                    result.removeValue(forKey: "elements")
                    result["requiresObservation"] = true
                    needsObservation[pid] = "its last action's screenshot failed and left no next observation"
                    result["message"] = "Dispatched, not verified. Never replay it blindly. The screenshot failed (\(failure.code)) and left no next observation: observe before the next action."
                }
            }
        }
        if let state = state { noEffectHint(&result, prepared, state) }
        PhaseTimings.mark("leaseRestore")
        PhaseTimings.finish(into: &result)
        return result
    }
    private func verb(_ operation: String) -> String { operation.replacingOccurrences(of: "_", with: " ") }
    /// An action that sent input uses up every observation of the app from before it, not only the
    /// one it named: a paired read's captureId and observationId would otherwise each authorize an
    /// action on that state (review of 354cadd, finding 4).
    func retireObservations(of pid: pid_t, before date: Date, keep: String?, operation: String) {
        for (id, snapshot) in snapshots where snapshot.pid == pid && snapshot.created < date && id != keep {
            retire(id, .replaced(source: "the \(operation) after it"), successor: keep)
            snapshots.removeValue(forKey: id)
        }
    }
    /// macos_menu invoke and macos_press_key with an explicit app and no observation ID (or a
    /// placeholder that is no ID): a fresh, bounded observation of the app, taken without
    /// acknowledging the user's own input, after the checks that stand in for the agent's look
    /// (docs/features/tool-loop.md, section 14). Any other request passes through unchanged.
    func implicitObservation(_ input: [String: Any]) throws -> [String: Any] {
        let operation = input["operation"] as? String ?? ""
        shortcutItem = nil
        guard ["menu_invoke", "press_key"].contains(operation), let identity = input["app"] as? String else { return input }
        if let given = input["observationId"] as? String, snapshots[given] != nil || retired[given] != nil || UUID(uuidString: given) != nil { return input }
        let app = try resolve(identity)
        let name = app.localizedName ?? identity
        if let reason = lookNeeded(app.processIdentifier) {
            try refuse("observation_required", "\(name) needs a look before a command without an observation: \(reason). Nothing was sent. Observe the app (macos_observe), then pass its observationId or send the command again.")
        }
        if operation == "press_key" {
            let key = try string(input, "key")
            // The operator's Pause and Stop and the activity indicator come before the app's menus
            // are read, as for any other read of the app (review of f6158fc).
            try feedback.begin(app: name, operation: "reading menus", session: sessionID, pid: app.processIdentifier)
            let match = findMenuItem(forKey: key, pid: app.processIdentifier)
            feedback.finish()
            guard let (item, path) = match else { return try plainKeyOnLook(input, app, key: key, name: name) }
            guard attribute(item, kAXEnabledAttribute) as? Bool != false else {
                try refuse("observation_required", "\(key) is \(path.joined(separator: " > ")), which \(name) reports disabled. Nothing was sent. A background app validates menus without a key window; observe the app, then pass its observationId (with delivery \"foreground\" if the command needs the app in front).")
            }
            // The menu command itself, pressed through Accessibility, never as key events: a focused
            // field or web page takes key equivalents before the menu (cmd+backspace in Finder's
            // rename field; review of f6158fc). durationMs and foreground delivery do not apply.
            var output = input
            for key in ["key", "durationMs", "delivery", "foreground", "target", "leaseTimeoutMs"] { output.removeValue(forKey: key) }
            output["operation"] = "menu_invoke"
            output["path"] = path
            output["shortcut"] = key
            shortcutItem = item
            return try implicitlyObserved(output, app)
        }
        return try implicitlyObserved(input, app)
    }
    /// A plain key with only the app (BENCHMARK item 103; review of 354cadd). It goes to whatever has
    /// focus, so it needs a look the model saw (an observation, a screenshot's captureId, an action's
    /// next observation; never an implicit read), with nothing since that the model did not see: a
    /// script that ran in the app, documents opened in it, a drop from another app, or a focused
    /// window that look did not show. The look is used as it is while no action followed it;
    /// otherwise, with no unconfirmed action since (the look gate before this), the key runs on a
    /// fresh implicit observation, whose input check still refuses it after outside input. In
    /// doubt it is refused, and the refusal names the retry.
    private func plainKeyOnLook(_ input: [String: Any], _ app: NSRunningApplication, key: String, name: String) throws -> [String: Any] {
        let pid = app.processIdentifier
        guard let look = looks[pid] else {
            try refuse("observation_required", "Without an observation, only a shortcut of one of \(name)'s menu commands runs; \(key) is none, so it would go to whatever has focus, and this session has not looked at \(name) yet. Nothing was sent. Take a look (macos_observe, or macos_screenshot of its window), then send the key again or pass that observationId.")
        }
        let retry = "Nothing was sent. Look again (macos_observe, or macos_screenshot of its window), then send the key again" + (snapshots[look.id] != nil ? ", or pass observationId \(look.id) to send it on your last look as it is." : ".")
        if let change = unseenChanges[pid], change.at > look.at {
            try refuse("observation_required", "\(name) may have changed since your last look (\(change.reason)), and \(key) would go to whatever has focus now. \(retry)")
        }
        let root = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(root, 1)
        if !look.windows.isEmpty, let window = AXActionSupport.element(attribute(root, kAXFocusedWindowAttribute)), let rect = frame(window),
           !look.windows.contains(where: { Worker.sameFrame($0, rect) }) {
            try refuse("observation_required", "\(name)'s focused window is not one your last look showed (it opened, moved or changed size since), and \(key) would go to it. \(retry)")
        }
        if let fresh = freshLook(pid) {
            var output = input
            output["observationId"] = fresh
            output["observedImplicitly"] = fresh
            return output
        }
        return try implicitlyObserved(input, app)
    }
    /// The bounded, AX-only observation an observation-free call runs on: no window capture
    /// stream, no recording indicator, and the user's own input left unacknowledged.
    private func implicitlyObserved(_ input: [String: Any], _ app: NSRunningApplication) throws -> [String: Any] {
        var output = input
        output["observationId"] = try observe(["app": String(app.processIdentifier), "limit": 1, "acknowledgeIntervention": false], captureIndicator: false, implicit: true)["observationId"]
        output["implicitObservation"] = true
        return output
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
        // Pointer input to an app that reads the real pointer is leased even when it is already in
        // front: moving the pointer needs the policy, the user's-input watch and the restore.
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier != state.pid || pointerInputToGlobalPointerApp(input, state) else { return false }
        if ForegroundPolicy.shared.mode == .never {
            throw Failure(code: "foreground_blocked_by_policy", message: "delivery \"foreground\" needs the app in front, and the user's foreground policy is \"never\". Nothing was sent. Use delivery \"background\" (the default), which sends input without raising the app.", sentNothing: true)
        }
        input["foreground"] = "lease"
        return true
    }
}
