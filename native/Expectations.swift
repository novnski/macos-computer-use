import AppKit
import ApplicationServices

// `expect` on native actions (docs/features/batch.md): an observed element's value/title/presence, a
// window that appears, or any macos_wait condition. Baselines are taken before the action; the
// result is met, unmet (checked once after the settle, timeoutMs 0) or timeout. Never retries input.

fileprivate final class ExpectationBox: @unchecked Sendable {
    private let lock = NSLock()
    private var isReady = false
    private var outcome: Result<[String: Any], Error>?
    func ready() { lock.lock(); isReady = true; lock.unlock() }
    func finish(_ value: Result<[String: Any], Error>) { lock.lock(); outcome = value; lock.unlock() }
    var isReadyNow: Bool { lock.lock(); defer { lock.unlock() }; return isReady }
    var result: Result<[String: Any], Error>? { lock.lock(); defer { lock.unlock() }; return outcome }
}

final class Expectation {
    enum Form {
        case element(id: String, element: AXUIElement, value: String?, title: String?, state: String?, exact: Bool)
        case window(title: String?, type: String, exact: Bool)
        case wait([String: Any])
    }
    let form: Form
    let timeoutMs: Double
    private var baseline: [AXUIElement] = []
    private var waiter: Waiter?
    private let box = ExpectationBox()
    private var finished = false

    private init(form: Form, timeoutMs: Double) { self.form = form; self.timeoutMs = timeoutMs }

    static func invalid(_ message: String) throws -> Never { try fail("invalid_expectation", message) }

    /// Validates the expectation against the observation that authorizes the action. No side effects.
    static func parse(_ raw: Any?, reference: Snapshot, worker: Worker) throws -> Expectation? {
        guard let raw = raw, !(raw is NSNull) else { return nil }
        guard let object = raw as? [String: Any] else { try invalid("expect must be an object") }
        let timeoutMs = object["timeoutMs"] as? Double ?? 0
        guard timeoutMs.isFinite, timeoutMs >= 0, timeoutMs <= 10000 else { try invalid("expect.timeoutMs must be between 0 and 10000") }
        let forms = ["elementId", "window", "wait"].filter { object[$0] != nil && !(object[$0] is NSNull) }
        guard forms.count == 1 else { try invalid("expect needs exactly one of elementId, window or wait") }
        let known: Set<String> = ["elementId", "value", "title", "state", "exact", "window", "wait", "timeoutMs"]
        if let unknown = object.keys.first(where: { !known.contains($0) }) { try invalid("expect.\(unknown) is not supported") }
        switch forms[0] {
        case "elementId":
            guard let id = object["elementId"] as? String, !id.isEmpty else { try invalid("expect.elementId must be an element ID from the observation") }
            guard let item = reference.targets[id] else { try invalid("expect.elementId \(id) is not in the observation that authorizes this action") }
            let value = object["value"] as? String
            let title = object["title"] as? String
            let state = object["state"] as? String
            if object["value"] != nil && value == nil || object["title"] != nil && title == nil { try invalid("expect.value and expect.title must be strings") }
            if let state = state, !["exists", "gone"].contains(state) { try invalid("expect.state must be exists or gone") }
            if object["state"] != nil && state == nil { try invalid("expect.state must be exists or gone") }
            guard value != nil || title != nil || state != nil else { try invalid("expect with elementId needs value, title or state") }
            if state == "gone" && (value != nil || title != nil) { try invalid("expect.state gone cannot be combined with value or title") }
            if value != nil && (item.value == "[REDACTED]" || secure(item.element)) { try invalid("A secure field's value is never read, so it cannot be expected") }
            return Expectation(form: .element(id: id, element: item.element, value: value, title: title, state: state, exact: object["exact"] as? Bool ?? true), timeoutMs: timeoutMs)
        case "window":
            if object["value"] != nil || object["title"] != nil || object["state"] != nil { try invalid("expect.value/title/state belong to the elementId form; use window.title") }
            let window = object["window"] as? [String: Any] ?? (object["window"] as? Bool == true ? [:] : nil)
            guard let spec = window else { try invalid("expect.window must be an object {title?, type?, exact?}") }
            if let unknown = spec.keys.first(where: { !["title", "type", "exact"].contains($0) }) { try invalid("expect.window.\(unknown) is not supported") }
            let type = spec["type"] as? String ?? "any"
            guard ["any", "window", "sheet", "dialog"].contains(type) else { try invalid("expect.window.type must be any, window, sheet or dialog") }
            if spec["title"] != nil && !(spec["title"] is String) { try invalid("expect.window.title must be a string") }
            return Expectation(form: .window(title: spec["title"] as? String, type: type, exact: spec["exact"] as? Bool ?? false), timeoutMs: timeoutMs)
        default:
            if object["value"] != nil || object["title"] != nil || object["state"] != nil { try invalid("expect.value/title/state belong to the elementId form") }
            guard let condition = object["wait"] as? [String: Any] else { try invalid("expect.wait must be one macos_wait condition object") }
            let input = waitInput(condition, pid: reference.pid, timeoutMs: timeoutMs)
            do { _ = try Waiter(input, worker: worker, client: nil) }
            catch let failure as Failure { try invalid("expect.wait: \(failure.message)") }
            return Expectation(form: .wait(input), timeoutMs: timeoutMs)
        }
    }

    private static func waitInput(_ condition: [String: Any], pid: pid_t, timeoutMs: Double) -> [String: Any] {
        // The wait outlives the action and its settle; finish() ends it at the expectation's own deadline.
        ["app": String(pid), "conditions": [condition], "mode": "any", "observe": false, "recheckMs": 250.0,
         "timeoutMs": min(120000, timeoutMs + EffectNotifications.defaultSettleMs * 5 + 15000)]
    }

    /// Before dispatch: window baselines, or a wait that has read its baselines and holds until armed.
    func prepare(worker: Worker, pid: pid_t) throws {
        switch form {
        case .window: baseline = Self.surfaces(worker, pid).map(\.element)
        case .element: break
        case .wait(let input):
            let waiter = try Waiter(input, worker: worker, client: nil)
            waiter.holdUntilArmed()
            let box = self.box
            waiter.onReady = { box.ready() }
            self.waiter = waiter
            DispatchQueue.global(qos: .userInitiated).async {
                let result = Result { try waiter.run() }
                box.finish(result)
            }
            // The wait's setup hops to the main run loop, which this thread keeps running.
            let deadline = Date().addingTimeInterval(5)
            while !box.isReadyNow, box.result == nil, Date() < deadline {
                RunLoop.current.run(until: Date().addingTimeInterval(0.005))
            }
            if case .failure(let error)? = box.result {
                finished = true
                if let failure = error as? Failure, ["invalid_condition", "wait_baseline_unavailable"].contains(failure.code) {
                    try fail("invalid_expectation", "expect.wait could not start: \(failure.message) Nothing was sent.")
                }
                throw error
            }
            guard box.isReadyNow else {
                cancel(worker: worker)
                try fail("expectation_unavailable", "The expectation's wait did not start within 5 s. Nothing was sent; observe again.")
            }
        }
    }

    /// After the settle. Returns {result, elapsedMs, detail} or {skipped: code} on Stop, Pause or disconnect.
    func finish(worker: Worker, pid: pid_t) -> [String: Any] {
        let started = Date()
        let deadline = started.addingTimeInterval(timeoutMs / 1000)
        func outcome(_ result: String, _ detail: [String: Any] = [:]) -> [String: Any] {
            ["result": result, "elapsedMs": Int(Date().timeIntervalSince(started) * 1000), "timeoutMs": Int(timeoutMs), "detail": detail]
        }
        func interrupted() -> String? {
            do {
                try worker.feedback.check()
                if worker.isCancelled() { return "cancelled" }
                return nil
            } catch let failure as Failure { return failure.code } catch { return "cancelled" }
        }
        switch form {
        case .element, .window:
            while true {
                let (holds, detail) = evaluate(worker, pid)
                if holds { return outcome("met", detail) }
                if Date() >= deadline { return outcome(timeoutMs == 0 ? "unmet" : "timeout", detail) }
                if let reason = interrupted() { return ["skipped": reason] }
                RunLoop.current.run(until: min(deadline, Date().addingTimeInterval(0.03)))
            }
        case .wait:
            guard let waiter = waiter else { return outcome("unmet", ["error": "wait_not_started"]) }
            waiter.arm()
            var result: String?
            var skipped: String?
            while result == nil, skipped == nil {
                if let done = box.result {
                    switch done {
                    case .success(let value):
                        finished = true
                        return outcome("met", ["trigger": value["trigger"] ?? NSNull(), "conditions": value["conditions"] ?? []])
                    case .failure(let error):
                        finished = true
                        let failure = error as? Failure
                        if let code = failure?.code, ["operator_paused", "app_stopped_by_user", "cancelled", "wait_cancelled"].contains(code) { return ["skipped": code] }
                        return outcome("unmet", ["error": ["code": failure?.code ?? "native_error", "message": failure?.message ?? String(describing: error)]])
                    }
                }
                if timeoutMs == 0, waiter.matchedWhenArmed == false { result = "unmet" }
                // A hung app can keep the arm evaluation from finishing: bounded either way.
                else if timeoutMs == 0, Date().timeIntervalSince(started) > 3 { result = "unmet" }
                else if timeoutMs > 0, Date() >= deadline { result = "timeout" }
                else if let reason = interrupted() { skipped = reason }
                else { RunLoop.current.run(until: Date().addingTimeInterval(0.005)) }
            }
            // A match found while arming wins over an unmet verdict taken at the same moment.
            cancel(worker: worker)
            if case .success(let value)? = box.result {
                return outcome("met", ["trigger": value["trigger"] ?? NSNull(), "conditions": value["conditions"] ?? []])
            }
            if let skipped = skipped { return ["skipped": skipped] }
            var detail: [String: Any] = [:]
            if case .failure(let error)? = box.result, let failure = error as? Failure, let conditions = failure.details?["conditions"] { detail["conditions"] = conditions }
            return outcome(result ?? "unmet", detail)
        }
    }

    /// Ends a running wait and waits (bounded) for its teardown, which hops to the main run loop.
    func cancel(worker: Worker) {
        guard let waiter = waiter, !finished else { return }
        finished = true
        waiter.cancel(Failure(code: "wait_cancelled", message: "The expectation ended its wait (deadline passed or the action failed)."))
        let deadline = Date().addingTimeInterval(3)
        while box.result == nil, Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.005)) }
    }

    private func evaluate(_ worker: Worker, _ pid: pid_t) -> (Bool, [String: Any]) {
        switch form {
        case let .element(id, element, value, title, state, exact):
            func matches(_ actual: String, _ expected: String) -> Bool { exact ? actual == expected : actual.contains(expected) }
            let (code, _) = EffectRead.copy(element, kAXRoleAttribute)
            let attached = code == .success && (EffectRead.element(EffectRead.copy(element, kAXParentAttribute).1) != nil ||
                EffectRead.element(EffectRead.copy(element, kAXWindowAttribute).1) != nil)
            var detail: [String: Any] = ["elementId": id, "exists": attached]
            if code == .cannotComplete { detail["problem"] = "app_unresponsive"; return (false, detail) }
            if state == "gone" { return (!attached, detail) }
            guard attached else { return (false, detail) }
            var holds = true
            if let value = value {
                let current = EffectRead.text(element, kAXValueAttribute)
                detail["value"] = EffectText.preview(current, 200)
                holds = holds && matches(current, value)
            }
            if let title = title {
                let current = EffectRead.text(element, kAXTitleAttribute)
                detail["title"] = EffectText.preview(current, 200)
                holds = holds && matches(current, title)
            }
            return (holds, detail)
        case let .window(title, type, exact):
            let fresh = Self.surfaces(worker, pid).filter { surface in !baseline.contains { CFEqual($0, surface.element) } }
            let matching = fresh.filter { surface in
                let typeMatches: Bool
                switch type {
                case "sheet": typeMatches = surface.role == kAXSheetRole
                case "dialog": typeMatches = ["AXDialog", "AXSystemDialog"].contains(surface.subrole)
                case "window": typeMatches = surface.role == kAXWindowRole && !["AXDialog", "AXSystemDialog"].contains(surface.subrole)
                default: typeMatches = true
                }
                guard typeMatches else { return false }
                guard let title = title else { return true }
                return exact ? surface.title == title : surface.title.contains(title)
            }
            return (!matching.isEmpty, ["newWindows": fresh.map { ["role": $0.role, "subrole": $0.subrole, "title": $0.title] }])
        case .wait:
            return (false, [:])
        }
    }

    /// The app's windows and their sheets.
    static func surfaces(_ worker: Worker, _ pid: pid_t) -> [(element: AXUIElement, role: String, subrole: String, title: String)] {
        var result: [(element: AXUIElement, role: String, subrole: String, title: String)] = []
        for window in worker.axWindows(pid) {
            result.append((window, EffectRead.text(window, kAXRoleAttribute), EffectRead.text(window, kAXSubroleAttribute), EffectRead.text(window, kAXTitleAttribute)))
            for child in (EffectRead.copy(window, kAXChildrenAttribute).1 as? [AnyObject] ?? []).compactMap({ EffectRead.element($0) })
            where EffectRead.text(child, kAXRoleAttribute) == kAXSheetRole {
                result.append((child, kAXSheetRole, EffectRead.text(child, kAXSubroleAttribute), EffectRead.text(child, kAXTitleAttribute)))
            }
        }
        return result
    }
}
