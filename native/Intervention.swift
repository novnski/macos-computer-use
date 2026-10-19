import AppKit
import ApplicationServices

/// Observe input routed to an app this worker is using. The callback ALWAYS returns the original
/// event unmodified; no keystrokes or text are retained. All access is on the main run loop.
final class InterventionMonitor {
    static let shared = InterventionMonitor()
    static let quietSeconds: TimeInterval = 0.75

    final class Target {
        let pid: pid_t
        let launchDate: Date?
        let identity = UUID().uuidString
        var generation: UInt64 = 0
        var deadline: TimeInterval = 0
        var owners: [String: UInt64] = [:]
        var tap: CFMachPort?
        var source: CFRunLoopSource?
        var lastSource = "none"
        var lastEvent: UInt32?
        var token: String { "\(identity):\(generation)" }
        var remaining: Double { max(0, deadline - ProcessInfo.processInfo.systemUptime) }
        var available: Bool { tap.map { CFMachPortIsValid($0) && CGEvent.tapIsEnabled(tap: $0) } ?? false }

        init(_ app: NSRunningApplication) {
            pid = app.processIdentifier
            launchDate = app.launchDate
            let types: [CGEventType] = [.keyDown, .keyUp, .flagsChanged, .leftMouseDown,
                .leftMouseUp, .rightMouseDown, .rightMouseUp, .otherMouseDown, .otherMouseUp,
                .leftMouseDragged, .rightMouseDragged, .otherMouseDragged, .mouseMoved, .scrollWheel]
            let mask = types.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
            // The worker already needs Accessibility for automation. Apple's defaultTap uses
            // that grant; listenOnly instead needs the separate Input Monitoring grant. See
            // https://developer.apple.com/videos/play/wwdc2019/701/ (automation segment).
            tap = CGEvent.tapCreateForPid(pid: pid, place: .headInsertEventTap, options: .defaultTap,
                eventsOfInterest: mask, callback: { _, type, event, context in
                    guard let context = context else { return Unmanaged.passUnretained(event) }
                    let target = Unmanaged<Target>.fromOpaque(context).takeUnretainedValue()
                    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
                        target.invalidate(source: "monitor_gap", type: type)
                        if let tap = target.tap { CGEvent.tapEnable(tap: tap, enable: true) }
                    } else if event.getIntegerValueField(.eventSourceUnixProcessID) != Int64(getpid()) {
                        target.invalidate(source: event.getIntegerValueField(.eventSourceUnixProcessID) == 0 ? "hardware_or_system" : "external_process", type: type)
                    }
                    return Unmanaged.passUnretained(event)
                }, userInfo: Unmanaged.passUnretained(self).toOpaque())
            if let tap = tap, let source = CFMachPortCreateRunLoopSource(nil, tap, 0) {
                self.source = source
                CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
            }
        }
        func invalidate(source: String, type: CGEventType) {
            generation &+= 1
            deadline = ProcessInfo.processInfo.systemUptime + InterventionMonitor.quietSeconds
            lastSource = source
            lastEvent = type.rawValue
        }
        func stop() {
            if let tap = tap { CFMachPortInvalidate(tap) }
            if let source = source { CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes) }
            tap = nil; source = nil
        }
        func status(_ owner: String) -> [String: Any] {
            var result: [String: Any] = ["pid": Int(pid), "available": available,
                "tapCreated": tap != nil, "tapValid": tap.map(CFMachPortIsValid) ?? false,
                "listenAccess": CGPreflightListenEventAccess(),
                "generation": token, "requiresRequery": owners[owner] != generation,
                "quietRemainingMs": Int(ceil(remaining * 1000)), "lastSource": lastSource]
            if let lastEvent = lastEvent { result["lastEventType"] = lastEvent }
            return result
        }
    }
    struct Read {
        let target: Target
        let token: String
        let startedQuiet: Bool
    }
    private var targets: [pid_t: Target] = [:]

    func drain() { _ = CFRunLoopRunInMode(.defaultMode, 0.001, false) }

    func begin(_ app: NSRunningApplication, owner: String) -> Read {
        if let old = targets[app.processIdentifier], old.launchDate != app.launchDate {
            old.stop(); targets.removeValue(forKey: app.processIdentifier)
        }
        if let old = targets[app.processIdentifier], !old.available {
            // An explicit state read may recover a revoked/restored grant or a dead tap. A new
            // monitor has a distinct identity and invalidates every old owner's observation.
            old.stop()
            let replacement = Target(app)
            replacement.owners = old.owners
            replacement.generation = old.generation &+ 1
            replacement.deadline = ProcessInfo.processInfo.systemUptime + Self.quietSeconds
            replacement.lastSource = "monitor_gap"
            targets[app.processIdentifier] = replacement
        }
        let target = targets[app.processIdentifier] ?? Target(app)
        targets[app.processIdentifier] = target
        if target.owners[owner] == nil {
            // Joining an already interrupted target requires a deliberate state read too.
            target.owners[owner] = 0
        }
        drain()
        return Read(target: target, token: target.token, startedQuiet: target.remaining == 0 && target.available)
    }
    func finish(_ read: Read, owner: String, acknowledge: Bool) -> [String: Any] {
        drain()
        if acknowledge, read.startedQuiet, read.target.available, read.token == read.target.token,
           read.target.owners[owner] != nil {
            read.target.owners[owner] = read.target.generation
        }
        return read.target.status(owner)
    }
    func check(pid: pid_t, owner: String, token: String, checkControl: () throws -> Void) throws {
        drain()
        // Draining can deliver Stop/Pause, whose handlers release this monitor. Preserve that
        // explicit control reason before interpreting a removed monitor as lost permission.
        try checkControl()
        // The app quit (during the action, smoke-2 2c38b942): say so, not that the monitor broke.
        if kill(pid, 0) != 0, errno == ESRCH { try InterventionMonitor.terminated(pid) }
        // A tap macOS disabled because its callback waited on a busy main thread (a long typing
        // batch in LibreOffice, round 4 035f41ba): on again, and the gap counts as possible outside
        // input, which only a fresh read may clear.
        if let target = targets[pid], let tap = target.tap, CFMachPortIsValid(tap), !CGEvent.tapIsEnabled(tap: tap) {
            CGEvent.tapEnable(tap: tap, enable: true)
            target.invalidate(source: "monitor_gap", type: .tapDisabledByTimeout)
        }
        guard let target = targets[pid], target.owners[owner] != nil, target.available else {
            if Self.quitting(pid) { try Self.terminated(pid) }
            try fail("intervention_monitor_unavailable", "The app input monitor is unavailable. Further input is blocked; an in-flight action may have partially completed. Restore Accessibility access and observe again without replaying the action.")
        }
        if target.remaining > 0 {
            if target.lastSource == "monitor_gap" {
                try fail("user_interaction_active", "The app's input monitor was briefly off while the worker was busy, so input in that gap could not be seen. Wait at least \(Int(ceil(target.remaining * 1000))) ms, then explicitly read its state before acting.")
            }
            try fail("user_interaction_active", "External input interrupted this app. Wait at least \(Int(ceil(target.remaining * 1000))) ms, then explicitly read its state before acting.")
        }
        guard target.token == token, target.owners[owner] == target.generation else {
            try fail("user_intervention_requires_observation", "External input invalidated this session's observation. Call getAXState, getScreenshot, or macos_observe before deciding on another action; do not replay the interrupted action.")
        }
    }
    /// The process is gone or on its way out (in exit(), or a zombie). A quitting app's input tap
    /// goes away with its window server connection, before the process ends, so a lost tap is
    /// checked against the process for up to `seconds` (native-actions, quit during a click).
    static func quitting(_ pid: pid_t, within seconds: TimeInterval = 1) -> Bool {
        let deadline = ProcessInfo.processInfo.systemUptime + seconds
        repeat {
            if kill(pid, 0) != 0, errno == ESRCH { return true }
            var info = proc_bsdinfo()
            let size = Int32(MemoryLayout<proc_bsdinfo>.size)
            if proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size,
               info.pbi_status == UInt32(SZOMB) || info.pbi_flags & UInt32(PROC_FLAG_INEXIT) != 0 { return true }
            usleep(10_000)
        } while ProcessInfo.processInfo.systemUptime < deadline
        return false
    }
    /// The app is gone: whatever the action did before it quit may have happened.
    static func terminated(_ pid: pid_t) throws -> Never {
        throw Failure(code: "app_terminated", message: "The app (pid \(pid)) quit during the action. What it did before quitting may have happened. Start it again (macos_start_app) and observe before deciding what to do; do not replay the action.")
    }
    func release(owner: String, pid: pid_t? = nil) {
        for (key, target) in Array(targets) where pid == nil || pid == key {
            target.owners.removeValue(forKey: owner)
            if target.owners.isEmpty { target.stop(); targets.removeValue(forKey: key) }
        }
    }
    func status(owner: String) -> [[String: Any]] {
        drain()
        return targets.values.filter { $0.owners[owner] != nil }.sorted { $0.pid < $1.pid }.map { $0.status(owner) }
    }
}
