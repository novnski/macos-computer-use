import AppKit
import ApplicationServices
import Darwin

/// An explicit, caller-requested foreground lease around one existing action (`foreground: "lease"`).
/// Some input only works for the frontmost app: formatted paste, key equivalents without a menu
/// item, canvas/game views that filter per-process events. The lease waits until the user is
/// idle, snapshots the foreground, activates the target, runs the unchanged action, and restores
/// the previous app, its key window, its focused element, the pointer and the Space. User input
/// during the lease aborts the action at its next checkpoint (held input is released by the
/// action's own cleanup). Never used unless the caller passes the option.
enum ForegroundLease {
    struct Options {
        let idle: TimeInterval
        let timeout: TimeInterval
    }
    struct Foreground {
        let app: NSRunningApplication?
        let window: AXUIElement?
        let element: AXUIElement?
        let pointer: CGPoint
        let space: UInt64?
    }

    static let pointerTypes: [CGEventType] = [.mouseMoved, .leftMouseDown, .leftMouseUp, .rightMouseDown,
        .rightMouseUp, .otherMouseDown, .otherMouseUp, .leftMouseDragged, .rightMouseDragged,
        .otherMouseDragged, .scrollWheel]
    static let keyTypes: [CGEventType] = [.keyDown, .keyUp, .flagsChanged]
    static var uptime: TimeInterval { ProcessInfo.processInfo.systemUptime }
    static func ms(_ seconds: TimeInterval) -> Int { Int((seconds * 1000).rounded()) }

    /// Seconds since the last HID-level input of these types. Events posted through the session
    /// tap (this worker's foreground ⌘V and shortcuts) update these counters as well; per-process
    /// posts do not (both measured on macOS 27.0.1).
    static func idle(_ types: [CGEventType], includeAny: Bool = false) -> TimeInterval {
        var values = types.map { CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: $0) }
        // kCGAnyInputEventType (~0) also covers gestures and tablet input.
        if includeAny, let any = CGEventType(rawValue: ~0) { values.append(CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: any)) }
        return values.min() ?? 0
    }
    static var userIdle: TimeInterval { idle(pointerTypes + keyTypes, includeAny: true) }

    static func options(_ input: [String: Any]) throws -> Options? {
        guard let mode = input["foreground"], !(mode is NSNull) else { return nil }
        guard mode as? String == "lease" else { try fail("invalid_input", "foreground accepts only \"lease\" (an explicit foreground lease for one action)") }
        let idleMs = input["leaseIdleMs"] as? Double ?? 2000
        let timeoutMs = input["leaseTimeoutMs"] as? Double ?? 15000
        guard idleMs.isFinite, idleMs >= 250, idleMs <= 60000 else { try fail("invalid_input", "leaseIdleMs must be between 250 and 60000") }
        guard timeoutMs.isFinite, timeoutMs >= 0, timeoutMs <= 30000 else { try fail("invalid_input", "leaseTimeoutMs must be between 0 and 30000") }
        return Options(idle: idleMs / 1000, timeout: timeoutMs / 1000)
    }

    /// Detects user input after the lease started. Pointer, button and scroll input is checked for
    /// the whole lease. Keyboard input only until the action starts: from then on the action's own
    /// session-tap keys reset the keyboard counters, and keys reach the leased target, whose
    /// intervention monitor (Intervention.swift) already refuses hardware and external input.
    final class InputGuard {
        let start: TimeInterval
        var operationStarted = false
        private(set) var pointerInput = false
        private(set) var keyboardInput = false
        init(start: TimeInterval) { self.start = start }
        /// 10 ms of tolerance for the counters' granularity.
        func pointerMoved() -> Bool { ForegroundLease.idle(ForegroundLease.pointerTypes) + 0.01 < ForegroundLease.uptime - start }
        func check() throws {
            try ForegroundPolicy.shared.checkDuringLease()
            if pointerMoved() {
                pointerInput = true
                try fail("user_input_during_lease", "The user used the pointer or scrolled during the foreground lease. The action stopped at its next checkpoint and released held input. Observe before deciding what to do; do not replay.")
            }
            if !operationStarted, ForegroundLease.idle(ForegroundLease.keyTypes, includeAny: true) + 0.01 < ForegroundLease.uptime - start {
                keyboardInput = true
                try fail("user_input_during_lease", "The user typed before the leased action started; nothing was sent.")
            }
        }
    }

    static func element(_ value: CFTypeRef?) -> AXUIElement? {
        guard let value = value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return unsafeBitCast(value, to: AXUIElement.self)
    }
    static func pointer() -> CGPoint { CGEvent(source: nil)?.location ?? .zero }
    static func capture() -> Foreground {
        let app = NSWorkspace.shared.frontmostApplication
        var window: AXUIElement?
        var focused: AXUIElement?
        if let app = app {
            let root = AXUIElementCreateApplication(app.processIdentifier)
            AXUIElementSetMessagingTimeout(root, 0.5)
            window = element(attribute(root, kAXFocusedWindowAttribute))
            focused = element(attribute(root, kAXFocusedUIElementAttribute))
        }
        return Foreground(app: app, window: window, element: focused, pointer: pointer(), space: LeaseSpaces.active())
    }
    /// Identity only (role, subrole, identifier); never titles or values, which can hold user data.
    static func describe(_ element: AXUIElement?) -> [String: Any] {
        guard let element = element else { return ["present": false] }
        var row: [String: Any] = ["present": true, "role": textAttribute(element, kAXRoleAttribute)]
        let subrole = textAttribute(element, kAXSubroleAttribute)
        if !subrole.isEmpty { row["subrole"] = subrole }
        let identifier = textAttribute(element, kAXIdentifierAttribute)
        if !identifier.isEmpty { row["identifier"] = identifier }
        return row
    }
    static func wait(_ seconds: TimeInterval, _ condition: () throws -> Bool) rethrows -> Bool {
        let deadline = uptime + seconds
        while true {
            if try condition() { return true }
            if uptime >= deadline { return false }
            RunLoop.current.run(until: Date().addingTimeInterval(0.01))
        }
    }
    /// In front for keyboard input too, not only in NSWorkspace (FrontApp.swift): a lease's keys go
    /// to the app with the keyboard focus.
    static func frontmost(_ app: NSRunningApplication) -> Bool { FrontApp.isFront(app.processIdentifier) }

    static func run(_ worker: Worker, _ input: [String: Any], operation: ([String: Any]) throws -> [String: Any]) throws -> [String: Any] {
        guard let options = try options(input) else { return try operation(input) }
        // The user's foreground policy first: "never" refuses before anything else happens.
        let idleRequired = try ForegroundPolicy.shared.leaseIdle(options.idle)
        let began = uptime
        // Fail fast on an expired observation or a missing process before waiting for the user.
        let snapshot = try worker.validSnapshot(input)
        guard let target = worker.runningApplication(snapshot.pid), !target.isTerminated else { try fail("app_terminated", "Observed process no longer exists") }
        // Never bring a protected or modal-blocked target to the front (Blockers.swift); the wrapped
        // act checks again after activation.
        try worker.enforceBlockers(snapshot, input, operation: try string(input, "operation"))
        let name = target.localizedName ?? snapshot.bundle
        var report: [String: Any] = ["mode": "lease", "idleThresholdMs": ms(idleRequired), "idleTimeoutMs": ms(options.timeout),
            "foregroundPolicy": ForegroundPolicy.shared.mode.rawValue]
        if frontmost(target) {
            report["activated"] = false
            report["reason"] = "target_already_frontmost"
            var result = try operation(input)
            result["lease"] = report
            return result
        }
        try worker.feedback.begin(app: name, operation: "foreground_lease", session: worker.sessionID, pid: target.processIdentifier)
        defer { worker.feedback.finish() }
        // 1. Wait, without holding the action lock, until the user has been idle long enough.
        let waitStart = uptime
        let policy = ForegroundPolicy.shared
        while userIdle < idleRequired || (policy.mode == .whenIdle && ForegroundPolicy.inputIdle < policy.idleSeconds) {
            try worker.feedback.check()
            if worker.isCancelled() { try fail("cancelled", "The client disconnected while the lease waited for the user to be idle; nothing was activated or sent.") }
            if uptime - waitStart >= options.timeout {
                try ForegroundPolicy.shared.authorizeLease()
                try fail("user_not_idle", "The user was active within \(ms(idleRequired)) ms throughout the \(ms(options.timeout)) ms wait (last input \(ms(userIdle)) ms ago). Nothing was activated or sent; try later or ask the user.")
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.05))
        }
        let idleWait = uptime - waitStart
        report["idleWaitMs"] = ms(idleWait)
        // 2. Hold the cross-process action lock from the snapshot to the restore.
        return try worker.withActionLock {
            try ForegroundPolicy.shared.authorizeLease()
            let idleAtStart = userIdle
            guard idleAtStart >= idleRequired else { try fail("user_not_idle", "The user became active before the lease started. Nothing was activated or sent.") }
            report["userIdleMsAtStart"] = ms(idleAtStart)
            let monitor = InputGuard(start: uptime)
            let before = capture()
            guard let previous = before.app, !previous.isTerminated else {
                try fail("lease_unavailable", "No frontmost app to restore after a lease; nothing was activated or sent. Use background delivery.")
            }
            let targetWasHidden = target.isHidden
            report["previous"] = ["pid": Int(previous.processIdentifier), "bundleId": previous.bundleIdentifier ?? "",
                "window": describe(before.window), "element": describe(before.element)]
            report["pointerBefore"] = ["x": before.pointer.x, "y": before.pointer.y]
            if let space = before.space { report["spaceBefore"] = space }
            let activationStart = uptime
            var activation: TimeInterval = 0
            var operationTime: TimeInterval = 0
            var outcome: Result<[String: Any], Error>
            do {
                try monitor.check()
                // Cooperative activation (macOS 14+) can refuse or delay; bounded wait.
                // The policy allowed this activation: FocusGuard must not revert it, nor the Space
                // change it may cause, while the lease runs (bounded).
                FocusGuard.shared.allowActivation(target.processIdentifier, seconds: 10)
                let brought = try FrontApp.bring(target, routes: FrontApp.briefRoutes, budget: 2.5) { try monitor.check(); try worker.feedback.check() }
                report["activationMethods"] = brought.methods
                guard brought.confirmed else {
                    try fail("lease_activation_failed", "macOS did not bring \(name) to the front for keyboard input within 2.5 s (tried \(brought.methods.joined(separator: ", "))); nothing was sent.")
                }
                // Let the app become key and validate its menus before the first event.
                _ = try wait(0.12, { try monitor.check(); return false })
                activation = uptime - activationStart
                monitor.operationStarted = true
                worker.actionGuard = { try monitor.check() }
                let operationStart = uptime
                defer { operationTime = uptime - operationStart }
                outcome = .success(try ForegroundPolicy.shared.withLease { try operation(input) })
            } catch { outcome = .failure(error) }
            worker.actionGuard = nil
            // Session-tap events are routed to the frontmost app when delivered: let the target take
            // the last ones (for example a modifier release) before another app is in front.
            // Pointer input from the user ends the wait at once.
            _ = wait(0.1) { monitor.pointerMoved() }
            // 3. Restore, whatever the action's outcome.
            let restoreStart = uptime
            let restored = restore(before, target: target, targetWasHidden: targetWasHidden, monitor: monitor)
            let end = uptime
            report["activated"] = true
            report["restored"] = restored
            report["timings"] = ["idleWaitMs": ms(idleWait), "activationMs": ms(activation), "operationMs": ms(operationTime),
                "restoreMs": ms(end - restoreStart), "foregroundMs": ms(end - activationStart), "totalMs": ms(end - began)]
            if let space = LeaseSpaces.active() { report["spaceAfter"] = space }
            let pointerAfter = pointer()
            report["pointerAfter"] = ["x": pointerAfter.x, "y": pointerAfter.y]
            switch outcome {
            case .success(var result):
                result["lease"] = report
                return result
            case .failure(let error):
                let summary = restored.keys.sorted().map { "\($0) \(restored[$0] ?? "")" }.joined(separator: ", ")
                let detail = "Foreground lease ended after \(ms(end - activationStart)) ms in front; restoration: \(summary)."
                if let failure = error as? Failure { throw Failure(code: failure.code, message: "\(failure.message) \(detail)", sentNothing: failure.sentNothing) }
                throw Failure(code: "native_error", message: "\(error) \(detail)")
            }
        }
    }

    /// Restores the snapshot. Each item reports "same" (back without help), "refocused"/"restored"
    /// (after an explicit call), "failed", "unchanged", "none_before" or "skipped".
    static func restore(_ before: Foreground, target: NSRunningApplication, targetWasHidden: Bool, monitor: InputGuard) -> [String: String] {
        var result: [String: String] = [:]
        var appBack = false
        if let previous = before.app, !previous.isTerminated {
            if frontmost(previous) { result["app"] = "same"; appBack = true }
            else if !frontmost(target) {
                // The user (or the system) chose another app during the lease: do not fight them.
                result["app"] = "skipped_foreground_changed"
            } else {
                // Giving the foreground back is not a target self-activation either.
                appBack = FrontApp.bring(previous, routes: FrontApp.briefRoutes, budget: 2) {}.confirmed
                result["app"] = appBack ? "restored" : "failed"
            }
        } else { result["app"] = "previous_app_gone" }
        if appBack, let previous = before.app {
            let root = AXUIElementCreateApplication(previous.processIdentifier)
            AXUIElementSetMessagingTimeout(root, 0.5)
            result["window"] = refocus(before.window, current: { element(attribute(root, kAXFocusedWindowAttribute)) }) { window in
                _ = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
                _ = AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
                _ = AXUIElementSetAttributeValue(root, kAXFocusedWindowAttribute as CFString, window)
            }
            result["element"] = refocus(before.element, current: { element(attribute(root, kAXFocusedUIElementAttribute)) }) { element in
                _ = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            }
        } else { result["window"] = "skipped"; result["element"] = "skipped" }
        if targetWasHidden, !target.isTerminated, !frontmost(target) { result["targetHidden"] = target.hide() ? "restored" : "failed" }
        // Warp only a pointer that moved without the user: user movement aborted the lease and wins.
        // A warped cursor lands on whole points (measured), so allow 1.5 points of difference.
        let distance = { (point: CGPoint) in hypot(point.x - before.pointer.x, point.y - before.pointer.y) }
        if distance(pointer()) <= 1.5 { result["pointer"] = "unchanged" }
        else if monitor.pointerInput || monitor.pointerMoved() { result["pointer"] = "left_user_moved" }
        else {
            CGWarpMouseCursorPosition(before.pointer)
            CGAssociateMouseAndMouseCursorPosition(1)
            result["pointer"] = wait(0.2, { distance(pointer()) <= 1.5 }) ? "restored" : "failed"
        }
        if let space = before.space, let current = LeaseSpaces.active() { result["space"] = space == current ? "same" : "changed" }
        else { result["space"] = "unavailable" }
        return result
    }
    static func refocus(_ expected: AXUIElement?, current: () -> AXUIElement?, apply: (AXUIElement) -> Void) -> String {
        guard let expected = expected else { return "none_before" }
        // AppKit restores the key window and first responder asynchronously after activation.
        if wait(0.5, { current().map { CFEqual($0, expected) } ?? false }) { return "same" }
        apply(expected)
        return wait(0.5, { current().map { CFEqual($0, expected) } ?? false }) ? "refocused" : "failed"
    }
}

/// Private, read-only: the active Space of this login session through SkyLight
/// (`SLSMainConnectionID` + `SLSGetActiveSpace`, older `CGS…` aliases). Long-standing symbols used
/// by window managers (yabai, Hammerspoon); resolved at runtime with dlsym and verified only on
/// macOS 27.0.1. When missing, the lease reports the Space as "unavailable" instead of guessing.
enum LeaseSpaces {
    typealias Connection = @convention(c) () -> Int32
    typealias ActiveSpace = @convention(c) (Int32) -> UInt64
    static let functions: (Connection, ActiveSpace)? = {
        guard let handle = dlopen(nil, RTLD_LAZY) else { return nil }
        for (connection, space) in [("SLSMainConnectionID", "SLSGetActiveSpace"), ("CGSMainConnectionID", "CGSGetActiveSpace")] {
            if let first = dlsym(handle, connection), let second = dlsym(handle, space) {
                return (unsafeBitCast(first, to: Connection.self), unsafeBitCast(second, to: ActiveSpace.self))
            }
        }
        return nil
    }()
    static func active() -> UInt64? {
        guard let (connection, space) = functions else { return nil }
        let id = space(connection())
        return id == 0 ? nil : id
    }
}
