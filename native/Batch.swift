import AppKit
import ApplicationServices

// macos_batch (docs/features/batch.md): ordered steps against one app under one action lock, all
// authorized by one observation. Every step is checked against that observation with a fresh read
// before it runs. The first error or refusal stops the batch; no step is ever replayed.

struct BatchStep {
    let index: Int
    let type: String
    var input: [String: Any]
}

extension Worker {
    static let batchActions: Set<String> = ["click", "set_value", "type_text", "press_key", "scroll", "drag", "move"]
    static let batchKeys: [String: Set<String>] = [
        "click": ["elementId", "textId", "markId", "x", "y", "target", "button", "count", "key", "durationMs", "pointerRoute", "backgroundModifier"],
        "set_value": ["elementId", "text"],
        "type_text": ["text", "target", "mode", "overwrite", "disableSubstitutions", "textRoute"],
        "press_key": ["key", "durationMs", "target"],
        "scroll": ["elementId", "textId", "markId", "x", "y", "direction", "amount"],
        "drag": ["x", "y", "to_x", "to_y", "points", "pointerRoute", "backgroundModifier"],
        "move": ["elementId", "x", "y", "durationMs", "pointerRoute"],
        "wait": ["ms"],
        "capture": ["windowId", "limit", "depth"],
    ]
    /// Stops after which reading the app is still appropriate (finalCapture may run).
    static let batchUnreadable: Set<String> = ["operator_paused", "app_stopped_by_user", "cancelled", "user_interaction_active",
        "user_intervention_requires_observation", "intervention_monitor_unavailable", "app_terminated", "app_changed",
        "accessibility_permission_required", "consent_denied", "native_error"]

    func batch(_ input: [String: Any]) throws -> [String: Any] {
        try requireAX()
        let started = Date()
        guard let raw = input["steps"] as? [Any], (1...50).contains(raw.count) else { try fail("invalid_batch", "steps must list 1 to 50 steps. Nothing was sent.") }
        let app = try resolve(string(input, "app"))
        return try withActionLock {
            let authority = try validSnapshot(input)
            guard authority.image == nil else {
                try fail("invalid_batch", "A screenshot's captureId authorizes one single action (its x/y are that image's pixels), not a batch. Observe with macos_observe for a batch. Nothing was sent.")
            }
            guard authority.pid == app.processIdentifier else {
                try fail("app_mismatch", "The observation belongs to process \(authority.pid), not \(app.localizedName ?? "the app") (\(app.processIdentifier)). Nothing was sent.")
            }
            let windowLimit = try batchWindowLimit(input, authority)
            let steps = try raw.enumerated().map { try parseBatchStep($0.element, index: $0.offset, authority: authority, windowLimit: windowLimit, defaults: input) }
            let declared = steps.reduce(0.0) { total, step in
                let input = step.input
                let expect = (input["expect"] as? [String: Any])?["timeoutMs"] as? Double ?? 0
                let duration = (input["durationMs"] as? Double ?? 0) * Double(input["count"] as? Int ?? 1)
                return total + (input["ms"] as? Double ?? 0) + expect + duration
            }
            guard declared <= 120000 else { try fail("invalid_batch", "The steps declare \(Int(declared)) ms of waiting, expectations and holds; the limit is 120000. Nothing was sent.") }
            let finalCapture = try parseFinalCapture(input["finalCapture"])
            guard steps.filter({ $0.type == "capture" }).count + (finalCapture == nil ? 0 : 1) <= 5 else { try fail("invalid_batch", "At most 5 captures per batch, including finalCapture. Nothing was sent.") }
            // One observation authorizes one batch: consumed now, whatever happens next. A throw
            // from here on still leaves its reuse explained.
            snapshots.removeValue(forKey: authority.id)
            var authorityRetired = false
            defer { if !authorityRetired { retire(authority.id, .batch(failure: "error")) } }
            defer { actingSnapshot = nil }
            var records: [[String: Any]] = []
            var stop: (index: Int, failure: Failure)?
            /// A step the app answered late (-25204): dispatched but unconfirmed; later steps do not run.
            var unconfirmed: Int?
            var lastMutation = -1
            var lastCapture: (index: Int, observationId: String)?
            for step in steps {
                var record: [String: Any] = ["index": step.index, "type": step.type]
                guard stop == nil, unconfirmed == nil else { record["status"] = "not_executed"; records.append(record); continue }
                progress.report(["done": records.count, "total": steps.count, "kind": step.type])
                let stepStarted = Date()
                actingSnapshot = authority
                do {
                    try batchCheck(authority)
                    // Recheck explicit user blocklists after every wait. A newly blocked app
                    // stops later steps without replaying earlier input.
                    if case .deny(let failure) = Consent.shared.evaluate(self, "batch", input, ConsentTarget.of(app)) {
                        throw failure
                    }
                    switch step.type {
                    case "wait":
                        try hold(step.input["ms"] as? Double ?? 0)
                        record["status"] = "waited"
                    case "capture":
                        let paired = try batchCapture(step.input, authority: authority, windowLimit: windowLimit)
                        record["status"] = "captured"
                        record["capture"] = paired
                        if let id = paired["observationId"] as? String { lastCapture = (step.index, id) }
                    default:
                        // The single tools' pre-act checks (target "focused", the background-hover
                        // refusal) on the step's own authorization, which a refusal discards.
                        let checked = try batchStepInput(step, authority: authority)
                        let stepInput: [String: Any]
                        do { stepInput = try prepareNativeAction(checked) } catch {
                            if let id = checked["observationId"] as? String { snapshots.removeValue(forKey: id) }
                            throw error
                        }
                        lastMutation = step.index
                        record["status"] = "attempted"
                        // Any action consumes every observation of the app (earlier captures included),
                        // and an unused internal authorization must not outlive its step.
                        defer { snapshots = snapshots.filter { $0.value.pid != authority.pid } }
                        let result = try actWithEffect(stepInput, reference: authority)
                        record["status"] = "dispatched"
                        record["effect"] = result["effect"] ?? NSNull()
                        if let expectation = result["expectation"] { record["expectation"] = expectation }
                        // Script Editor's Run button (8887a199): the press ran a dialog, so AXPress
                        // answered -25204 after it acted. Reported, not failed; later steps wait for
                        // a fresh look (docs/features/tool-loop.md, section 12d).
                        if result["lateAction"] != nil { unconfirmed = step.index }
                        var extra = result
                        for key in ["effect", "expectation", "expectationSkipped", "message", "requiresObservation", "status", "operation"] { extra.removeValue(forKey: key) }
                        if !extra.isEmpty { record["result"] = extra }
                        if let skipped = result["expectationSkipped"] as? String {
                            record["expectationSkipped"] = skipped
                            throw Failure(code: skipped, message: "steps[\(step.index)] (\(step.type)) was dispatched, then its expectation was cancelled (\(skipped)). Later steps were not executed.", details: ["index": step.index])
                        }
                        if let expectation = result["expectation"] as? [String: Any], let outcome = expectation["result"] as? String, outcome != "met" {
                            throw Failure(code: outcome == "timeout" ? "expectation_timeout" : "expectation_unmet",
                                message: "steps[\(step.index)] (\(step.type)) was dispatched but its expectation was \(outcome == "timeout" ? "not met within \(expectation["timeoutMs"] ?? 0) ms" : "not met after the action settled"). Later steps were not executed; observe before deciding what to do.",
                                details: ["index": step.index, "expectation": expectation])
                        }
                    }
                } catch let failure as Failure {
                    // An action that failed after it began has an uncertain outcome: never retried.
                    if record["status"] as? String != "dispatched" {
                        // A refusal that sent nothing failed for certain, also when the step had begun.
                        record["status"] = record["status"] as? String == "attempted" && !failure.sentNothing ? "failed_uncertain" : "failed"
                        var error: [String: Any] = ["code": failure.code, "message": failure.message]
                        if let details = failure.details, JSONSerialization.isValidJSONObject(details) { error["details"] = details }
                        record["error"] = error
                    }
                    stop = (step.index, failure)
                } catch {
                    record["status"] = "failed"
                    record["error"] = ["code": "native_error", "message": String(describing: error)]
                    stop = (step.index, Failure(code: "native_error", message: String(describing: error)))
                }
                record["elapsedMs"] = Int(Date().timeIntervalSince(stepStarted) * 1000)
                records.append(record)
            }
            actingSnapshot = nil
            progress.report(["done": records.count, "total": steps.count])
            var result: [String: Any] = ["status": stop != nil ? "stopped" : unconfirmed != nil ? "unconfirmed" : "completed", "app": appJSON(app),
                "stepsTotal": steps.count, "stepsCompleted": records.filter { ["dispatched", "waited", "captured"].contains($0["status"] as? String ?? "") }.count]
            if let stop = stop {
                result["stoppedAt"] = stop.index
                var error: [String: Any] = ["code": stop.failure.code, "message": stop.failure.message]
                if let details = stop.failure.details, JSONSerialization.isValidJSONObject(details) { error["details"] = details }
                result["error"] = error
                result["notExecuted"] = records.filter { $0["status"] as? String == "not_executed" }.map { $0["index"]! }
            } else if let index = unconfirmed {
                result["stoppedAt"] = index
                result["notExecuted"] = records.filter { $0["status"] as? String == "not_executed" }.map { $0["index"]! }
            }
            if let options = finalCapture {
                if let stop = stop, Self.batchUnreadable.contains(stop.failure.code) {
                    result["finalCapture"] = ["skipped": stop.failure.code]
                } else {
                    do {
                        actingSnapshot = authority
                        defer { actingSnapshot = nil }
                        try batchCheck(authority)
                        let paired = try batchCapture(options, authority: authority, windowLimit: windowLimit)
                        result["finalCapture"] = paired
                        if let id = paired["observationId"] as? String { lastCapture = (steps.count, id) }
                    } catch let failure as Failure {
                        result["finalCapture"] = ["error": ["code": failure.code, "message": failure.message]]
                    }
                }
            }
            // Only a capture after the last action still authorizes one following action.
            let valid = lastCapture.flatMap { capture in capture.index > lastMutation && snapshots[capture.observationId] != nil ? capture.observationId : nil }
            for offset in records.indices where records[offset]["type"] as? String == "capture" && records[offset]["status"] as? String == "captured" {
                guard var capture = records[offset]["capture"] as? [String: Any], let id = capture["observationId"] as? String else { continue }
                records[offset]["observationValid"] = id == valid
                guard id != valid else { continue }
                // A replaced capture's ID is left out of the result, so only the batch's observationId
                // is there to use (881123b1 clicked with a capture step's ID); reusing it says why.
                capture.removeValue(forKey: "observationId")
                records[offset]["capture"] = capture
                retire(id, .batchCapture, successor: valid)
            }
            retire(authority.id, .batch(failure: stop?.failure.code), successor: valid)
            authorityRetired = true
            result["steps"] = records
            result["observationId"] = valid ?? NSNull()
            result["requiresObservation"] = valid == nil
            // A batch that ends without a next observation after it sent something (stopped or
            // unconfirmed after a dispatched step) leaves the app for a fresh look before an
            // observation-free command; one that sent nothing leaves the gate as it was (smoke-2).
            let sent = records.contains { ["dispatched", "failed_uncertain"].contains($0["status"] as? String ?? "") }
            if sent { lastActed[app.processIdentifier] = started }
            if let valid = valid { looked(app.processIdentifier, id: valid) } else if sent { needsObservation[app.processIdentifier] = stop != nil ? "a batch stopped after a dispatched step (\(stop?.failure.code ?? "error"))" : "a batch ended without a next observation" }
            result["elapsedMs"] = Int(Date().timeIntervalSince(started) * 1000)
            if let stop = stop {
                result["message"] = "Stopped at step \(stop.index) (\(stop.failure.code)); later steps were not executed. Observe before deciding what to do and never replay automatically."
            } else if let index = unconfirmed {
                result["message"] = "Step \(index) got no answer in time (-25204: the app was busy, often with a dialog the press opened), so it is dispatched but unconfirmed; its effect is what changed since. Later steps were not executed\(valid == nil ? ". Observe before deciding what to do; never replay it blindly." : ". The final capture's observation is a fresh read after it and authorizes one action; never replay it blindly.")"
            } else {
                result["message"] = "Every step ran. Effects are observed changes, not proof of intent\(valid == nil ? "; observe before the next action." : "; the final capture's observation authorizes one action.")"
            }
            return result
        }
    }

    private func batchWindowLimit(_ input: [String: Any], _ authority: Snapshot) throws -> (id: Int, frame: CGRect)? {
        guard let raw = input["windowId"], !(raw is NSNull) else { return nil }
        guard let id = raw as? Int, let row = windowInfo(authority.pid).first(where: { $0["windowId"] as? Int == id }),
              let bounds = (row["bounds"] as? [String: Any]).flatMap({ CGRect(dictionaryRepresentation: $0 as CFDictionary) }) else {
            try fail("wrong_window", "windowId \(raw) is not a current window of the app. Nothing was sent.")
        }
        guard authority.windows.contains(where: { Self.sameFrame($0, bounds) }) else {
            try fail("wrong_window", "windowId \(id) was not observed at its current frame. Observe again. Nothing was sent.")
        }
        return (id, bounds)
    }

    private func parseFinalCapture(_ raw: Any?) throws -> [String: Any]? {
        guard let raw = raw, !(raw is NSNull) else { return nil }
        if let flag = raw as? Bool { return flag ? [:] : nil }
        guard let object = raw as? [String: Any] else { try fail("invalid_batch", "finalCapture must be true or {windowId?, limit?, depth?}. Nothing was sent.") }
        try validateCaptureOptions(object, label: "finalCapture")
        return object
    }

    private func validateCaptureOptions(_ object: [String: Any], label: String) throws {
        if let unknown = object.keys.first(where: { !["windowId", "limit", "depth"].contains($0) }) { try fail("invalid_batch", "\(label).\(unknown) is not supported. Nothing was sent.") }
        if let limit = object["limit"], !((limit as? Int).map { (1...2000).contains($0) } ?? false) { try fail("invalid_batch", "\(label).limit must be 1-2000. Nothing was sent.") }
        if let depth = object["depth"], !((depth as? Int).map { (1...30).contains($0) } ?? false) { try fail("invalid_batch", "\(label).depth must be 1-30. Nothing was sent.") }
        if let window = object["windowId"], !(window is Int) { try fail("invalid_batch", "\(label).windowId must be an integer. Nothing was sent.") }
    }

    private func parseBatchStep(_ raw: Any, index: Int, authority: Snapshot, windowLimit: (id: Int, frame: CGRect)?, defaults: [String: Any]) throws -> BatchStep {
        func invalid(_ message: String, code: String = "invalid_step") throws -> Never {
            throw Failure(code: code, message: "steps[\(index)]: \(message) Nothing was sent.", details: ["index": index])
        }
        guard var step = raw as? [String: Any], let type = step["type"] as? String else { try invalid("needs a type") }
        step.removeValue(forKey: "type")
        guard let allowed = Self.batchKeys[type] else { try invalid("unknown type \(type); use click, set_value, type_text, press_key, scroll, drag, wait or capture") }
        if ["foreground", "leaseIdleMs", "leaseTimeoutMs"].contains(where: { step[$0] != nil }) {
            try invalid("foreground leases are not supported inside a batch (a lease waits for the user without holding the action lock); run this step as a single tool")
        }
        let common: Set<String> = Self.batchActions.contains(type) ? ["delivery", "expect", "settleMs", "effect"] : []
        if let unknown = step.keys.first(where: { !allowed.contains($0) && !common.contains($0) }) { try invalid("\(unknown) is not an argument of \(type)") }
        func number(_ key: String, _ range: ClosedRange<Double>) throws -> Double? {
            guard let value = step[key], !(value is NSNull) else { return nil }
            guard let number = value as? Double, number.isFinite, range.contains(number) else { try invalid("\(key) must be a number in \(range.lowerBound)...\(range.upperBound)") }
            return number
        }
        func text(_ key: String, max: Int, required: Bool = true) throws -> String? {
            guard let value = step[key], !(value is NSNull) else { if required { try invalid("\(key) is required") }; return nil }
            guard let text = value as? String, !text.isEmpty, text.count <= max else { try invalid("\(key) must be a non-empty string of at most \(max) characters") }
            return text
        }
        switch type {
        case "wait":
            guard try number("ms", 0...10000) != nil else { try invalid("ms is required (0-10000)") }
            return BatchStep(index: index, type: type, input: step)
        case "capture":
            do { try validateCaptureOptions(step, label: "steps[\(index)]") } catch let failure as Failure { throw Failure(code: "invalid_step", message: failure.message, details: ["index": index]) }
            return BatchStep(index: index, type: type, input: step)
        default: break
        }
        let delivery = step["delivery"] as? String ?? defaults["delivery"] as? String ?? "background"
        guard ["background", "foreground"].contains(delivery) else { try invalid("delivery must be background or foreground") }
        if let target = step["target"], !(target is NSNull), target as? String != "focused" { try invalid("target accepts only \"focused\"") }
        let focused = step["target"] as? String == "focused"
        step["delivery"] = delivery
        if step["settleMs"] == nil, let settle = defaults["settleMs"] { step["settleMs"] = settle }
        if step["effect"] == nil, let effect = defaults["effect"] { step["effect"] = effect }
        if let effect = step["effect"], effect as? String != "full" { try invalid("effect accepts only \"full\"") }
        _ = try number("settleMs", 0...5000)
        _ = try number("durationMs", 0...120000)
        let targets = ["elementId", "textId", "markId"].filter { step[$0] != nil }.count + (step["x"] != nil || step["y"] != nil ? 1 : 0) + (focused ? 1 : 0)
        switch type {
        case "click":
            guard targets == 1 else { try invalid("click needs exactly one target: elementId, textId, markId, x and y, or target \"focused\"") }
            if let button = step["button"], !["left", "right", "middle"].contains(button as? String ?? "") { try invalid("button must be left, right or middle") }
            _ = try number("count", 1...3)
            if step["key"] != nil { _ = try text("key", max: 100) }
            for key in ["pointerRoute", "backgroundModifier"] where step[key] != nil && !(step[key] is String) { try invalid("\(key) must be a string") }
        case "set_value":
            guard step["elementId"] is String else { try invalid("set_value needs elementId") }
            guard let value = step["text"] as? String, value.count <= 100000 else { try invalid("text must be a string of at most 100000 characters") }
        case "type_text":
            _ = try text("text", max: 100000)
            if let mode = step["mode"], !["insert", "replace"].contains(mode as? String ?? "") { try invalid("mode must be insert or replace") }
            if let route = step["textRoute"], !["auto", "accessibility", "keys", "value"].contains(route as? String ?? "") { try invalid("textRoute must be auto, accessibility, keys or value") }
            for key in ["overwrite", "disableSubstitutions"] where step[key] != nil && !(step[key] is Bool) { try invalid("\(key) must be true or false") }
        case "press_key": _ = try text("key", max: 100)
        case "scroll":
            guard targets == 1 else { try invalid("scroll needs exactly one target: elementId, textId, markId, or x and y") }
            guard ["up", "down", "left", "right"].contains(step["direction"] as? String ?? "") else { try invalid("direction must be up, down, left or right") }
            _ = try number("amount", 1...3000)
        case "drag":
            if let raw = step["points"], !(raw is NSNull) {
                guard ["x", "y", "to_x", "to_y"].allSatisfy({ step[$0] == nil }) else { try invalid("supply points or x, y, to_x and to_y, not both") }
                guard let items = raw as? [Any], (2...20).contains(items.count) else { try invalid("points needs 2 to 20 [x, y] pairs") }
                let path = rawDragPoints(step)
                guard path.count == items.count, path.allSatisfy({ $0.x.isFinite && $0.y.isFinite && abs($0.x) <= 1e7 && abs($0.y) <= 1e7 }) else {
                    try invalid("every point must be a pair of finite numbers")
                }
                for (offset, point) in path.enumerated() {
                    guard authority.windows.contains(where: { $0.contains(point) }), windowLimit.map({ $0.frame.contains(point) }) ?? true else {
                        try invalid("points[\(offset)] (\(point.x), \(point.y)) is outside the observed app windows", code: "outside_app_window")
                    }
                }
            } else {
                for key in ["x", "y", "to_x", "to_y"] { guard try number(key, -1e7...1e7) != nil else { try invalid("drag needs points, or x, y, to_x and to_y") } }
            }
        case "move":
            guard targets == 1 else { try invalid("move needs exactly one target: elementId, or x and y") }
            _ = try number("durationMs", 0...10000)
            if step["pointerRoute"] != nil && !(step["pointerRoute"] is String) { try invalid("pointerRoute must be a string") }
        default: break
        }
        step["operation"] = type
        if step["textId"] != nil || step["markId"] != nil {
            var resolved = step
            resolved["observationId"] = authority.id
            do { resolved = try resolveTextTarget(resolveMarkTarget(resolved)) } catch let failure as Failure { throw Failure(code: failure.code, message: "steps[\(index)]: \(failure.message)", details: ["index": index]) }
            resolved.removeValue(forKey: "observationId")
            step = resolved
        }
        if let id = step["elementId"] {
            guard let id = id as? String, authority.targets[id] != nil else { try invalid("element \(step["elementId"] ?? "") is not in the observation that authorizes this batch", code: "unknown_element") }
        }
        for prefix in ["", "to_"] where step[prefix + "x"] != nil || step[prefix + "y"] != nil {
            guard let x = try number(prefix + "x", -1e7...1e7), let y = try number(prefix + "y", -1e7...1e7) else { try invalid("\(prefix)x and \(prefix)y go together") }
            let point = CGPoint(x: x, y: y)
            guard authority.windows.contains(where: { $0.contains(point) }) else { try invalid("(\(x), \(y)) is outside the observed app windows", code: "outside_app_window") }
            if let limit = windowLimit, !limit.frame.contains(point) { try invalid("(\(x), \(y)) is outside window \(limit.id)", code: "outside_app_window") }
        }
        do { _ = try Expectation.parse(step["expect"], reference: authority, worker: self) }
        catch let failure as Failure { throw Failure(code: failure.code, message: "steps[\(index)]: \(failure.message) Nothing was sent.", details: ["index": index]) }
        return BatchStep(index: index, type: type, input: step)
    }

    func batchCheck(_ authority: Snapshot) throws {
        try feedback.check()
        if isCancelled() { try fail("cancelled", "The client disconnected during the batch; later steps were not executed.") }
        guard let app = runningApplication(authority.pid), !app.isTerminated else { try fail("app_terminated", "The app terminated during the batch; later steps were not executed.") }
        try interventions.check(pid: authority.pid, owner: sessionID, token: authority.interventionToken, checkControl: feedback.check)
    }

    static func sameFrame(_ a: CGRect, _ b: CGRect) -> Bool {
        abs(a.minX - b.minX) <= 1 && abs(a.minY - b.minY) <= 1 && abs(a.width - b.width) <= 1 && abs(a.height - b.height) <= 1
    }

    /// The app's accessibility-backed windows in front-to-back order.
    func batchWindows(_ pid: pid_t) -> [(id: Int, frame: CGRect)] {
        let backed = Set(windowInfo(pid).compactMap { $0["windowId"] as? Int })
        let rows = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        return rows.compactMap { row in
            guard (row[kCGWindowOwnerPID as String] as? Int) == Int(pid), (row[kCGWindowLayer as String] as? Int) == 0,
                  let id = row[kCGWindowNumber as String] as? Int, backed.contains(id),
                  let bounds = (row[kCGWindowBounds as String] as? [String: Any]).flatMap({ CGRect(dictionaryRepresentation: $0 as CFDictionary) }) else { return nil }
            return (id, bounds)
        }
    }

    /// Re-validates the step's targets against the authorizing observation with fresh reads and returns
    /// the act input with a one-step internal authorization.
    private func batchStepInput(_ step: BatchStep, authority: Snapshot) throws -> [String: Any] {
        var input = step.input
        func stale(_ reason: String, _ message: String, _ extra: [String: Any] = [:]) throws -> Never {
            var details: [String: Any] = ["index": step.index, "reason": reason]
            details.merge(extra) { current, _ in current }
            throw Failure(code: "stale_target", message: "steps[\(step.index)] (\(step.type)): \(message) Nothing was sent for this step; later steps were not executed. Observe again.", details: details)
        }
        var targets: [String: Target] = [:]
        if let id = input["elementId"] as? String, let item = authority.targets[id] {
            let (code, roleValue) = EffectRead.copy(item.element, kAXRoleAttribute)
            if code == .cannotComplete { try fail("accessibility_error", "steps[\(step.index)]: the app did not answer while its target was checked. Nothing was sent for this step.") }
            let role = EffectRead.string(roleValue as AnyObject?) ?? ""
            let attached = EffectRead.element(EffectRead.copy(item.element, kAXParentAttribute).1) != nil ||
                EffectRead.element(EffectRead.copy(item.element, kAXWindowAttribute).1) != nil
            let observed: [String: Any] = ["elementId": id, "role": item.role, "title": item.title]
            guard code == .success, !role.isEmpty, attached else { try stale("vanished", "element \(id) (\(item.role) \"\(item.title)\") no longer exists.", ["observed": observed]) }
            let title = EffectRead.text(item.element, kAXTitleAttribute)
            guard role == item.role, title == item.title else {
                try stale("changed", "element \(id) changed from \(item.role) \"\(item.title)\" to \(role) \"\(title)\".", ["observed": observed, "current": ["role": role, "title": title]])
            }
            let now = frame(item.element)
            if let before = item.frame {
                guard let now = now else { try stale("vanished", "element \(id) no longer has a frame (hidden or removed).", ["observed": observed]) }
                // A target that kept its corner and changed only its size (Chrome's address field
                // narrowing as toolbar icons appear; round 2, beec16eb) is still where the click
                // goes: its current center. One whose origin moved means the layout shifted.
                let resizedInPlace = abs(before.minX - now.minX) <= 1 && abs(before.minY - now.minY) <= 1 && now.width >= 1 && now.height >= 1
                guard Self.sameFrame(before, now) || resizedInPlace else {
                    try stale("moved", "element \(id) moved from \(Int(before.minX)),\(Int(before.minY)) \(Int(before.width))×\(Int(before.height)) to \(Int(now.minX)),\(Int(now.minY)) \(Int(now.width))×\(Int(now.height)).",
                        ["observed": observed, "observedFrame": rectJSON(before), "currentFrame": rectJSON(now)])
                }
            }
            let value = secure(item.element) ? "[REDACTED]" : textAttribute(item.element, kAXValueAttribute)
            targets[id] = Target(element: item.element, role: role, title: title, value: value, frame: now)
        }
        let current = batchWindows(authority.pid)
        var points = ["", "to_"].compactMap { prefix -> CGPoint? in
            guard let x = input[prefix + "x"] as? Double, let y = input[prefix + "y"] as? Double else { return nil }
            return CGPoint(x: x, y: y)
        }
        points += rawDragPoints(input)
        for point in points {
            let (x, y) = (point.x, point.y)
            let observed = authority.windows.filter { $0.contains(point) }
            guard let front = current.first(where: { $0.frame.contains(point) }) else {
                try stale("window_closed", "no window of the app is at (\(x), \(y)) any more.")
            }
            if !observed.contains(where: { Self.sameFrame($0, front.frame) }) {
                if observed.contains(where: { window in current.contains { Self.sameFrame($0.frame, window) } }) {
                    try stale("window_covered", "window \(front.id) of the app now covers (\(x), \(y)).", ["windowId": front.id])
                }
                try stale("window_moved", "the window at (\(x), \(y)) moved, resized or closed since the observation.", ["windowId": front.id, "currentFrame": rectJSON(front.frame)])
            }
        }
        let id = UUID().uuidString
        let unchanged = authority.windows.filter { window in current.contains { Self.sameFrame($0.frame, window) } }
        snapshots[id] = Snapshot(id: id, pid: authority.pid, bundle: authority.bundle, created: Date(), targets: targets,
            windows: unchanged, interventionToken: authority.interventionToken)
        input["observationId"] = id
        return input
    }

    /// A paired observation and image with the existing coherence validation. The read is retried
    /// once after 150 ms when the UI changed during it (a read, not a replay of input).
    private func batchCapture(_ options: [String: Any], authority: Snapshot, windowLimit: (id: Int, frame: CGRect)?) throws -> [String: Any] {
        var input: [String: Any] = ["app": String(authority.pid)]
        if let window = options["windowId"] { input["windowId"] = window } else if let limit = windowLimit { input["windowId"] = limit.id }
        for key in ["limit", "depth"] { if let value = options[key] { input[key] = value } }
        func capture() throws -> [String: Any] {
            try Consent.shared.authorize(self, input.merging(["method": "observe"]) { _, new in new })
            return try observeWithScreenshot(input)
        }
        do { return try capture() }
        catch let failure as Failure where failure.code == "observation_changed" {
            try hold(150)
            try batchCheck(authority)
            return try capture()
        }
    }
}
