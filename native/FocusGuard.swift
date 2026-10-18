import AppKit
import ApplicationServices
import Darwin

/// Private SkyLight front-process call. Provenance: yabai and AeroSpace call
/// _SLPSSetFrontProcessWithOptions(psn, 0, kCPSUserGenerated = 0x200); dlsym resolves it and the
/// deprecated GetProcessForPID on macOS 27.0.1. Used only to give the user's app back the
/// foreground after macOS ignored both the public activation request and the AX frontmost attribute.
enum FrontProcess {
    typealias ProcessFor = @convention(c) (pid_t, UnsafeMutablePointer<ProcessSerialNumber>) -> OSStatus
    typealias SetFront = @convention(c) (UnsafeMutablePointer<ProcessSerialNumber>, UInt32, UInt32) -> Int32
    static let functions: (ProcessFor, SetFront)? = {
        guard let handle = dlopen(nil, RTLD_LAZY), let lookup = dlsym(handle, "GetProcessForPID"),
              let front = dlsym(handle, "_SLPSSetFrontProcessWithOptions") else { return nil }
        return (unsafeBitCast(lookup, to: ProcessFor.self), unsafeBitCast(front, to: SetFront.self))
    }()
    /// `window` names the window to bring forward with the process (0: the process alone).
    static func activate(_ pid: pid_t, window: UInt32 = 0) -> Bool {
        guard let (lookup, front) = functions else { return false }
        var psn = ProcessSerialNumber()
        guard lookup(pid, &psn) == noErr else { return false }
        return front(&psn, window, 0x200) == 0
    }
    typealias GetFront = @convention(c) (UnsafeMutablePointer<ProcessSerialNumber>) -> Int32
    typealias PidFor = @convention(c) (UnsafePointer<ProcessSerialNumber>, UnsafeMutablePointer<pid_t>) -> OSStatus
    /// Provenance: _SLPSGetFrontProcess is SkyLight's front-process read (yabai uses it);
    /// GetProcessPID is the deprecated Process Manager call. Absent, callers fall back.
    static let frontFunctions: (GetFront, PidFor)? = {
        guard let handle = dlopen(nil, RTLD_LAZY), let front = dlsym(handle, "_SLPSGetFrontProcess"),
              let pid = dlsym(handle, "GetProcessPID") else { return nil }
        return (unsafeBitCast(front, to: GetFront.self), unsafeBitCast(pid, to: PidFor.self))
    }()
    /// The window server's front process: the app System Events reports frontmost and the keyboard
    /// follows (docs/features/tool-loop.md, section 12c).
    static func frontPid() -> pid_t? {
        guard let (front, pidFor) = frontFunctions else { return nil }
        var psn = ProcessSerialNumber()
        guard front(&psn) == 0 else { return nil }
        var pid: pid_t = 0
        guard pidFor(&psn, &pid) == noErr, pid > 0 else { return nil }
        return pid
    }
}

/// Always-on focus guard. While any agent session is active (from its first native operation on an
/// app until turn_ended, disconnect, Stop or Pause), every app the agent has touched is a target.
/// It never undoes the user's own switch: it reverts only when a target becomes frontmost, or the
/// active Space changes, while the worker is dispatching a launch/input/AX action to that target or
/// within `agentCausalSeconds` after it, and the user gave no deliberate input (click, modifier key,
/// gesture, Return/Enter/Space) in the last second. It then activates the app that was in front
/// before (which also returns the user to a full-screen Space), and the next result of the affected
/// sessions reports `target_self_activated` or `space_switch_reverted`. Outside that window the
/// activation is recorded as the user's. Agent-requested activation (macos_activate_app) is
/// allowed. Input comes from HID-state counters and key-state polling: no event tap, no new
/// permission, no key identity retained. Main thread only. See docs/features/focus-guard.md.
final class FocusGuard {
    static let shared = FocusGuard()
    /// A click, modifier key or trackpad gesture this recent means the user switched on purpose.
    static let userInputSeconds: TimeInterval = 1.0
    static let allowSeconds: TimeInterval = 3
    /// Only activations and Space switches this soon after the worker dispatched a launch, input
    /// or AX action to the target (or while one is in flight) can be the agent's doing.
    static let agentCausalSeconds: TimeInterval = 3
    /// Operations that only read an app; they cannot make it activate itself. A wait can last up to
    /// two minutes, and the user switching to the app meanwhile must not be undone.
    static let readingOperation = "reading"
    static let readOperations: Set<String> = ["observing", "capturing", "capturing state", "reading menus", "checking blockers", "reading text", "waiting", "recording", readingOperation]
    /// Return, keypad Enter and Space: confirming a launcher (Spotlight, Raycast, Alfred,
    /// Terminal `open -a`) or a dialog.
    static let confirmKeys: [CGKeyCode] = [36, 76, 49]
    /// After this many reverts of one target within the window, stop fighting it and report it.
    static let loopLimit = 3, loopSeconds: TimeInterval = 10

    struct Target {
        var pids: Set<pid_t>
        let bundleId: String
        let name: String
        var sessions: Set<String>
        var inFlight = 0
        var lastAction = Date.distantPast
    }
    private var targets: [String: Target] = [:]
    private var events: [String: [[String: Any]]] = [:]
    private var observers: [NSObjectProtocol] = []
    /// The app that was in front before the latest activation we accepted.
    private var lastFront: NSRunningApplication?
    private var allowed: [pid_t: Date] = [:]
    /// Per session, the app the agent brought to the front with a confirmed macos_activate_app: its
    /// own activations are not reverted for 10 minutes, until any other app comes to the front, the
    /// session ends or the guard stops.
    private var explicit: [String: (pid: pid_t, until: Date)] = [:]
    private var incidentUntil = Date.distantPast
    private var incident: [String: Any]?
    /// Target keys with an action in the request each session is running.
    private var requestTargets: [String: Set<String>] = [:]
    private var keyTimer: Timer?
    private var lastConfirmKey = Date.distantPast
    private var reverts: [pid_t: [Date]] = [:]
    private var counts: [String: Int] = [:]
    private var lastEvent: [String: Any]?
    private weak var feedback: Feedback?

    var active: Bool { !observers.isEmpty }
    private var sessions: Set<String> { Set(targets.values.flatMap(\.sessions)) }

    // MARK: Lifecycle hooks

    /// Called by Feedback.begin for every agent operation on an app (observe, act, capture, start,
    /// activate, browser and Agent Desk operations).
    func noteTarget(pids: Set<pid_t>, bundleId: String?, name: String, session: String, operation: String, feedback: Feedback) {
        let pids = pids.filter { $0 > 0 && $0 != getpid() }
        guard let first = pids.min() else { return }
        let key = bundleId.flatMap { $0.isEmpty ? nil : $0 } ?? "pid:\(first)"
        var target = targets[key] ?? Target(pids: [], bundleId: bundleId ?? "", name: name, sessions: [])
        target.pids.formUnion(pids)
        target.sessions.insert(session)
        if !Self.readOperations.contains(operation) {
            target.lastAction = Date()
            if requestTargets[session, default: []].insert(key).inserted { target.inFlight += 1 }
        }
        targets[key] = target
        if self.feedback !== feedback {
            self.feedback = feedback
            feedback.registerStop("focus-guard") { [weak self] in self?.clear(reason: "operator_stop") }
        }
        if !active { start() }
    }
    /// Called after every native request: actions it dispatched are no longer in flight, and the
    /// causal window starts from their end.
    func requestFinished(_ session: String) {
        guard let keys = requestTargets.removeValue(forKey: session) else { return }
        for key in keys where targets[key] != nil {
            targets[key]!.inFlight = max(0, targets[key]!.inFlight - 1)
            targets[key]!.lastAction = Date()
        }
    }
    func sessionEnded(_ session: String) {
        events[session] = nil
        requestTargets[session] = nil
        explicit[session] = nil
        guard active else { return }
        for key in Array(targets.keys) {
            targets[key]?.sessions.remove(session)
            if targets[key]?.sessions.isEmpty == true { targets.removeValue(forKey: key) }
        }
        if targets.isEmpty { stop() }
    }
    func targetStopped(_ pid: pid_t?) {
        guard let pid = pid else { return }
        for key in Array(targets.keys) where targets[key]?.pids.contains(pid) == true { targets.removeValue(forKey: key) }
        if targets.isEmpty { stop() }
    }
    /// The agent asked for this app in front (macos_activate_app or a foreground lease).
    func allowActivation(_ pid: pid_t, seconds: TimeInterval = FocusGuard.allowSeconds) {
        // Extends, never shortens: a lease allows 10 s, and its activation routes ask for 3 s each.
        allowed[pid] = max(allowed[pid] ?? .distantPast, Date().addingTimeInterval(seconds))
    }
    /// A confirmed macos_activate_app: the agent chose this app for the front
    /// (docs/features/focus-guard.md, item 15). Called only once the app stayed in front, so an
    /// unconfirmed activation grants nothing beyond the usual 3 s allowance.
    func confirmExplicitActivation(_ pid: pid_t, session: String) {
        explicit[session] = (pid, Date().addingTimeInterval(600))
    }
    private func isExplicit(_ pid: pid_t) -> Bool { explicit.values.contains { $0.pid == pid && $0.until > Date() } }
    /// Drops this app's pending `target_self_activated` events from before an explicit activation
    /// that superseded them: the model read them as the activation having failed (4fb31f99).
    func discardSelfActivations(_ pid: pid_t, before: Date, session: String) {
        let stamp = ISO8601DateFormatter()
        events[session] = events[session]?.filter { row in
            guard row["type"] as? String == "target_self_activated", row["pid"] as? Int == Int(pid),
                  let at = (row["at"] as? String).flatMap(stamp.date(from:)) else { return true }
            return at > before.addingTimeInterval(1)
        }
    }
    /// Native method `focus_guard`: `status`, or `allow` {app, seconds?} before an intended
    /// foreground operation (for example a browser layer bringing a tab's window to the front).
    func handle(_ input: [String: Any], worker: Worker) throws -> [String: Any] {
        switch input["action"] as? String ?? "status" {
        case "status": return status()
        case "allow":
            let app = try worker.resolve(string(input, "app"))
            let seconds = min(max(input["seconds"] as? Double ?? Self.allowSeconds, 0.5), 30)
            allowActivation(app.processIdentifier, seconds: seconds)
            return ["allowed": Int(app.processIdentifier), "seconds": seconds]
        default: try fail("invalid_input", "action must be status or allow")
        }
    }
    func annotate(_ result: [String: Any], method: String?, session: String) -> [String: Any] {
        guard method != "screenshot", let pending = events[session], !pending.isEmpty else { return result }
        events[session] = nil
        var copy = result
        copy["focusGuardEvents"] = pending
        return copy
    }
    func status() -> [String: Any] {
        var row: [String: Any] = ["active": active, "sessions": sessions.count, "userInputSeconds": Self.userInputSeconds,
            "agentCausalSeconds": Self.agentCausalSeconds, "frontProcessFallback": FrontProcess.functions != nil, "counts": counts,
            "listenEventAccess": CGPreflightListenEventAccess(),
            "targets": targets.values.map { ["bundleId": $0.bundleId, "name": $0.name, "pids": $0.pids.sorted().map { Int($0) },
                "inFlight": $0.inFlight > 0, "agentCausal": agentCaused($0)] as [String: Any] }]
        if let front = lastFront { row["previousApp"] = ["pid": Int(front.processIdentifier), "bundleId": front.bundleIdentifier ?? ""] }
        if let event = lastEvent { row["lastEvent"] = event }
        return row
    }

    private func start() {
        if let front = NSWorkspace.shared.frontmostApplication, front.processIdentifier != getpid() { lastFront = front }
        let workspace = NSWorkspace.shared.notificationCenter
        // queue nil: delivered on the posting (main) thread, also inside nested run loops of a request.
        observers.append(workspace.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: nil) { [weak self] note in
            guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
            self?.onMain { self?.activated(app) }
        })
        observers.append(workspace.addObserver(forName: NSWorkspace.activeSpaceDidChangeNotification, object: nil, queue: nil) { [weak self] _ in
            self?.onMain { self?.spaceChanged() }
        })
        observers.append(workspace.addObserver(forName: NSWorkspace.didTerminateApplicationNotification, object: nil, queue: nil) { [weak self] note in
            guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
            self?.onMain { self?.terminated(app.processIdentifier) }
        })
        // Key state is polled (no tap): a confirm key held at any 20 ms sample counts as pressed.
        let timer = Timer(timeInterval: 0.02, repeats: true) { [weak self] _ in
            if Self.confirmKeys.contains(where: { CGEventSource.keyState(.hidSystemState, key: $0) }) { self?.lastConfirmKey = Date() }
        }
        RunLoop.main.add(timer, forMode: .common)
        keyTimer = timer
    }
    private func stop() {
        for observer in observers { NSWorkspace.shared.notificationCenter.removeObserver(observer) }
        observers.removeAll(); allowed.removeAll(); explicit.removeAll(); reverts.removeAll(); incident = nil; incidentUntil = .distantPast
        keyTimer?.invalidate(); keyTimer = nil
    }
    private func clear(reason: String) {
        targets.removeAll()
        stop()
    }
    private func terminated(_ pid: pid_t) {
        for key in Array(targets.keys) {
            targets[key]?.pids.remove(pid)
            if targets[key]?.pids.isEmpty == true { targets.removeValue(forKey: key) }
        }
        if lastFront?.processIdentifier == pid { lastFront = nil }
        if targets.isEmpty { stop() }
    }
    private func onMain(_ body: @escaping () -> Void) { if Thread.isMainThread { body() } else { DispatchQueue.main.async(execute: body) } }

    // MARK: Decisions

    private func target(_ pid: pid_t) -> Target? { targets.values.first { $0.pids.contains(pid) } }
    private func isAllowed(_ pid: pid_t) -> Bool { (allowed[pid] ?? .distantPast) > Date() }
    private func agentCaused(_ target: Target) -> Bool {
        target.inFlight > 0 || Date().timeIntervalSince(target.lastAction) < Self.agentCausalSeconds
    }
    /// The most recent physical input that signals a deliberate switch, if any: clicks, modifier
    /// keys (Command-Tab, Control-arrows, Spotlight), trackpad gestures and Return/Enter/Space.
    private func userInput() -> String? {
        if Date().timeIntervalSince(lastConfirmKey) < Self.userInputSeconds { return "confirm_key" }
        let kinds: [(String, UInt32)] = [("mouse_down", CGEventType.leftMouseDown.rawValue), ("mouse_down", CGEventType.rightMouseDown.rawValue),
            ("mouse_down", CGEventType.otherMouseDown.rawValue), ("modifier_key", CGEventType.flagsChanged.rawValue),
            ("gesture", 29), ("gesture", 30), ("gesture", 31), ("gesture", 32)]
        return kinds.first { kind in
            guard let type = CGEventType(rawValue: kind.1) else { return false }
            return CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: type) < Self.userInputSeconds
        }?.0
    }
    private func activated(_ app: NSRunningApplication) {
        let pid = app.processIdentifier
        guard active, pid != getpid() else { return }
        if Date() < incidentUntil {
            // Part of the incident being reverted (our own reactivation, or the target again).
            if let incident = incident, pid == pid_t(incident["pid"] as? Int ?? 0) { self.incident?["reactivated"] = true }
            return
        }
        // Any other app coming to the front, with or without input (a slow launch from the Dock, a
        // keyboard switch), ends the explicit activations of the others.
        explicit = explicit.filter { $0.value.pid == pid }
        guard let target = target(pid), lastFront?.processIdentifier != pid else { lastFront = app; return }
        if isAllowed(pid) || isExplicit(pid) { record(target, "target_activated", ["by": "agent", "pid": Int(pid)]); lastFront = app; return }
        if let input = userInput() { record(target, "target_activated_by_user", ["input": input, "pid": Int(pid)]); lastFront = app; return }
        // Never undo the user's own switch: without a recent agent action on this target, the
        // activation is the user's (keyboard-only switching, launchers, `open -a`).
        guard agentCaused(target) else {
            record(target, "target_activated_by_user", ["reason": "no_agent_action_in_window", "pid": Int(pid)]); lastFront = app; return
        }
        revert("target_self_activated", trigger: pid, target: target)
    }
    private func spaceChanged() {
        guard active else { return }
        if Date() < incidentUntil { incident?["spaceChanged"] = true; return }
        if userInput() != nil { return }
        guard let front = NSWorkspace.shared.frontmostApplication else { return }
        if let target = target(front.processIdentifier), !isAllowed(front.processIdentifier) {
            guard agentCaused(target) else {
                record(target, "space_switch_observed", ["reason": "no_agent_action_in_window", "pid": Int(front.processIdentifier)]); return
            }
            // A target in front on another Space: give the previous app (and its Space) back.
            if let previous = lastFront, previous.processIdentifier != front.processIdentifier {
                revert("space_switch_reverted", trigger: front.processIdentifier, target: target)
            } else { record(target, "space_switch_observed", ["reason": "the target was already the frontmost app", "pid": Int(front.processIdentifier)]) }
            return
        }
        // The user's app is still in front, but agent work just moved the Space away from its
        // focused window: raise that window, which returns to its Space. A window still on screen
        // means the switch did not hide the user's work, so nothing is done. A Space switch the
        // agent was allowed to make (full screen with allowSpaceSwitch, explicit activation) stays.
        guard targets.values.contains(where: agentCaused), front.processIdentifier != getpid(),
              !allowed.values.contains(where: { $0 > Date() }) else { return }
        let root = AXUIElementCreateApplication(front.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 1)
        guard let window = element(root, kAXFocusedWindowAttribute) ?? element(root, kAXMainWindowAttribute), !onScreen(window) else { return }
        revert("space_switch_reverted", trigger: nil, target: nil, raiseOnly: front)
    }
    private func revert(_ type: String, trigger: pid_t?, target: Target?, raiseOnly: NSRunningApplication? = nil) {
        guard let previous = raiseOnly ?? lastFront, !previous.isTerminated, previous.processIdentifier != trigger else {
            emit(type, target, ["restored": false, "reason": "no_previous_app", "pid": trigger.map { Int($0) } ?? NSNull()]); return
        }
        // The login window (in front while the screen is locked), the screen saver and security UI
        // are never brought back: the window server route would show the lock screen.
        if FrontApp.neverBring(previous) {
            emit(type, target, ["restored": false, "reason": "previous_is_system_ui", "pid": trigger.map { Int($0) } ?? NSNull()]); return
        }
        if let trigger = trigger {
            let recent = (reverts[trigger] ?? []).filter { Date().timeIntervalSince($0) < Self.loopSeconds }
            guard recent.count < Self.loopLimit else {
                emit("target_activation_loop", target, ["restored": false, "pid": Int(trigger), "reverts": recent.count,
                    "reason": "the target keeps activating itself; the guard stopped reverting it for now"])
                lastFront = NSRunningApplication(processIdentifier: trigger); return
            }
            reverts[trigger] = recent + [Date()]
        }
        incidentUntil = Date().addingTimeInterval(1.5)
        incident = ["pid": trigger.map { Int($0) } ?? NSNull()]
        let started = Date()
        let root = AXUIElementCreateApplication(previous.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 1)
        let window = element(root, kAXFocusedWindowAttribute) ?? element(root, kAXMainWindowAttribute)
        var method = raiseOnly == nil ? "activate" : "raise_window"
        if raiseOnly == nil { previous.activate(options: []) }
        if let window = window, raiseOnly != nil || !onScreen(window) { _ = AXUIElementPerformAction(window, kAXRaiseAction as CFString) }
        // Asynchronous follow-up through common-mode timers: never spin inside a notification.
        func verify(_ attempt: Int) {
            // In front for keyboard input too, not only in NSWorkspace (FrontApp.swift).
            let front = FrontApp.isFront(previous.processIdentifier)
            if !front, attempt < 2 {
                if attempt == 0 {
                    method = "accessibility_frontmost"
                    _ = AXUIElementSetAttributeValue(root, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
                } else if FrontProcess.activate(previous.processIdentifier) { method = "skylight_front_process" }
                later(0.25) { verify(attempt + 1) }
                return
            }
            var keyRestored: Any = NSNull()
            var windowOnScreen: Any = NSNull()
            if front, let window = window {
                if let focused = element(root, kAXFocusedWindowAttribute), CFEqual(focused, window) { keyRestored = true }
                else {
                    _ = AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
                    keyRestored = element(root, kAXFocusedWindowAttribute).map { CFEqual($0, window) } ?? false
                }
                windowOnScreen = onScreen(window)
            }
            var fields = incident ?? [:]
            fields.merge(["restored": front, "restoredPid": Int(previous.processIdentifier), "restoredBundleId": previous.bundleIdentifier ?? "",
                "method": method, "keyWindowRestored": keyRestored, "previousWindowOnScreen": windowOnScreen,
                "revertMs": Int(Date().timeIntervalSince(started) * 1000)]) { _, new in new }
            emit(type, target, fields)
            // The revert is done: a target activating itself again from here on (an app retrying
            // through another API) is a new incident, reverted again within the loop limit.
            if front { incidentUntil = Date(); incident = nil }
        }
        later(0.25) { verify(0) }
    }
    private func record(_ target: Target, _ type: String, _ fields: [String: Any]) { emit(type, target, fields) }
    private func emit(_ type: String, _ target: Target?, _ fields: [String: Any]) {
        var row = fields
        row["type"] = type; row["at"] = ISO8601DateFormatter().string(from: Date())
        if let target = target { row["bundleId"] = target.bundleId; row["name"] = target.name }
        counts[type, default: 0] += 1
        lastEvent = row
        for session in target?.sessions ?? sessions { events[session, default: []].append(row); events[session] = Array(events[session]!.suffix(50)) }
    }

    // MARK: Utilities

    private func element(_ root: AXUIElement, _ name: String) -> AXUIElement? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(root, name as CFString, &value) == .success, let value = value,
              CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return unsafeBitCast(value, to: AXUIElement.self)
    }
    /// Whether the window is on the active Space (and so visible to the user), from CGWindowList.
    private func onScreen(_ window: AXUIElement) -> Bool {
        guard let function = AXWindowNumber.function else { return true }
        var id: CGWindowID = 0
        guard function(window, &id) == .success, id != 0,
              let row = (CGWindowListCopyWindowInfo([.optionIncludingWindow], id) as? [[String: Any]])?.first else { return true }
        return row[kCGWindowIsOnscreen as String] as? Bool ?? false
    }
    private func later(_ seconds: TimeInterval, _ body: @escaping () -> Void) {
        RunLoop.main.add(Timer(timeInterval: seconds, repeats: false) { _ in body() }, forMode: .common)
    }
}
