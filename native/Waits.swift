import AppKit
import ApplicationServices
import CoreMedia
import Darwin
import ScreenCaptureKit

/// Event-driven waits (docs/features/waits.md). A wait blocks a thread of its own, never the main run
/// loop or the connection's reader, so the same client and other clients keep being answered and two
/// waits never nest. Main-thread state
/// (Feedback, the intervention monitor, observers' run-loop sources) is touched only through
/// `Waits.onMain`; evaluation and blocking happen on the wait thread with an NSCondition.
enum Waits {
    fileprivate static let lock = NSLock()
    fileprivate static var waiters: [String: Waiter] = [:]
    private static var precancelled: [String: (at: Date, reason: String)] = [:]
    private static var live: [String: Int] = [:]
    private static var totals: [String: Int] = [:]
    static let resourceKeys = ["axObservers", "axRegistrations", "workspaceObservers", "screenStreams", "fileSources"]
    static let pausedMessage = "Computer use was paused from the menu bar. The user can resume it there."

    static func adjust(_ key: String, _ delta: Int) { lock.lock(); live[key, default: 0] += delta; lock.unlock() }
    static func tally(_ key: String) { lock.lock(); totals[key, default: 0] += 1; lock.unlock() }
    /// Waits in progress on any client; an app-less wait registers no Feedback task.
    static var activeCount: Int { lock.lock(); defer { lock.unlock() }; return waiters.count }

    /// Live wait resources across every client of this worker, for leak checks in macos_feedback.
    static func status(session: String) -> [String: Any] {
        lock.lock(); defer { lock.unlock() }
        var result: [String: Any] = ["active": waiters.count, "sessionActive": waiters.values.filter { $0.session == session }.count, "totals": totals]
        for key in resourceKeys { result[key] = live[key, default: 0] }
        return result
    }
    fileprivate static func register(_ waiter: Waiter) throws {
        lock.lock(); defer { lock.unlock() }
        precancelled = precancelled.filter { Date().timeIntervalSince($0.value.at) < 120 }
        if let entry = precancelled.removeValue(forKey: waiter.id) {
            throw Failure(code: "wait_cancelled", message: "The wait was cancelled (\(entry.reason)) before it started. Observe before deciding what to do.")
        }
        guard waiters[waiter.id] == nil else { throw Failure(code: "invalid_condition", message: "waitId is already in use by another wait") }
        guard waiters.count < 64 else { throw Failure(code: "wait_limit", message: "Too many concurrent waits (64). Let one finish first.") }
        waiters[waiter.id] = waiter
    }
    fileprivate static func unregister(_ waiter: Waiter) {
        lock.lock(); if waiters[waiter.id] === waiter { waiters.removeValue(forKey: waiter.id) }; lock.unlock()
    }
    /// Feedback stop handlers (operator Pause/Stop, per-app Stop) end matching waits immediately.
    static func cancel(session: String, pid: pid_t? = nil, failure: Failure) {
        lock.lock(); let targets = waiters.values.filter { $0.session == session && (pid == nil || $0.pid == pid) }; lock.unlock()
        for waiter in targets { waiter.cancel(failure) }
    }
    /// `wait_cancel` arrives on a separate connection. Unknown IDs are remembered briefly so a wait
    /// still queued behind the client's previous request is refused when it arrives.
    static func cancelRequest(_ input: [String: Any]) throws -> [String: Any] {
        guard let ids = input["waitIds"] as? [String], !ids.isEmpty, ids.count <= 64, ids.allSatisfy({ !$0.isEmpty && $0.count <= 100 }) else {
            try fail("invalid_input", "waitIds must list 1-64 wait IDs")
        }
        let reason = String((input["reason"] as? String ?? "cancelled").prefix(100))
        lock.lock()
        let found = ids.compactMap { waiters[$0] }
        var remembered = 0
        for id in ids where waiters[id] == nil && precancelled.count < 256 { precancelled[id] = (Date(), reason); remembered += 1 }
        lock.unlock()
        for waiter in found {
            waiter.cancel(Failure(code: "wait_cancelled", message: "The wait was cancelled (\(reason)); its observers were removed. Observe before deciding what to do."))
        }
        return ["cancelled": found.count, "precancelled": remembered]
    }
    /// Whether a request line is a `wait` (not `wait_cancel`); transports run it on its own thread.
    static func isWait(_ line: String) -> Bool {
        guard line.contains("\"wait\""), line.utf8.count <= 1_000_000, let data = line.data(using: .utf8),
              let input = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return false }
        return input["method"] as? String == "wait"
    }
    /// The connection ended: its waits have no reply to send. Cancels them (again for one that
    /// registers meanwhile) and returns once every wait thread of the connection has finished, so
    /// the caller can close the socket no wait thread still writes to.
    static func endConnection(_ worker: Worker, _ waits: DispatchGroup) {
        let failure = Failure(code: "cancelled", message: "The client disconnected during the wait; its observers were removed.")
        repeat { cancel(session: worker.sessionID, failure: failure) } while waits.wait(timeout: .now() + 0.2) == .timedOut
    }
    /// Handles `wait` and `wait_cancel` on the calling thread; nil for other methods.
    static func response(_ line: String, worker: Worker) -> Data? {
        guard line.contains("\"wait") else { return nil }
        return autoreleasepool { () -> Data? in
            guard line.utf8.count <= 1_000_000, let data = line.data(using: .utf8),
                  let input = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  let method = input["method"] as? String, method == "wait" || method == "wait_cancel" else { return nil }
            let id = input["id"] ?? NSNull()
            var result: [String: Any]
            do {
                let value = method == "wait" ? try Waiter(input, worker: worker).run() : try cancelRequest(input)
                result = ["id": id, "ok": true, "result": value]
            } catch let error as Failure {
                var failure: [String: Any] = ["code": error.code, "message": error.message]
                if let details = error.details, JSONSerialization.isValidJSONObject(details) { failure["details"] = details }
                result = ["id": id, "ok": false, "error": failure]
            } catch {
                result = ["id": id, "ok": false, "error": ["code": "native_error", "message": String(describing: error)]]
            }
            return (try? JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])) ?? Data("{}".utf8)
        }
    }
    /// Runs on the main run loop in common modes, like the daemon's own requests, so it is answered
    /// while another client's action spins a nested run loop.
    static func onMain<T>(_ body: @escaping () throws -> T) throws -> T {
        if Thread.isMainThread { return try body() }
        let done = DispatchSemaphore(value: 0)
        let box = ResultBox<T>()
        RunLoop.main.perform(inModes: [.common]) { box.set(Result { try autoreleasepool { try body() } }); done.signal() }
        CFRunLoopWakeUp(CFRunLoopGetMain())
        done.wait()
        return try box.get()!.get()
    }
}

fileprivate final class ResultBox<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: Result<T, Error>?
    func set(_ value: Result<T, Error>) { lock.lock(); stored = value; lock.unlock() }
    func get() -> Result<T, Error>? { lock.lock(); defer { lock.unlock() }; return stored }
}

// MARK: - Accessibility reads on the wait thread

/// Own AX helpers: Worker.attribute() records read failures in UIChanges' main-thread registry,
/// which must not be touched from a wait thread. Every element gets a 1 s messaging timeout.
fileprivate struct AXNode {
    let element: AXUIElement
    let role: String, subrole: String, title: String, identifier: String, description: String
    let value: String?
    let enabled: Bool?, focused: Bool?
    let secure: Bool
    let depth: Int
    let root: Int
    var json: [String: Any] {
        var row: [String: Any] = ["role": role, "title": String(title.prefix(200))]
        if !subrole.isEmpty { row["subrole"] = subrole }
        if !identifier.isEmpty { row["identifier"] = String(identifier.prefix(200)) }
        if !description.isEmpty { row["description"] = String(description.prefix(200)) }
        if secure { row["value"] = "[REDACTED]" } else if let value = value { row["value"] = String(value.prefix(200)) }
        if let enabled = enabled { row["enabled"] = enabled }
        if let focused = focused { row["focused"] = focused }
        return row
    }
}

fileprivate struct AXSnapshot {
    var nodes: [AXNode] = []
    var focused: AXUIElement?
    var complete = true
    var truncated = false
    var problem: String?
    var durationMs = 0
    var surfaces: [AXNode] { nodes.filter { $0.depth == 0 || $0.role == kAXSheetRole } }
}

fileprivate enum AXRead {
    static let names = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXIdentifierAttribute,
        kAXDescriptionAttribute, kAXEnabledAttribute, kAXFocusedAttribute, kAXChildrenAttribute] as CFArray
    static func isError(_ value: AnyObject) -> Bool {
        CFGetTypeID(value) == AXValueGetTypeID() && AXValueGetType(unsafeBitCast(value, to: AXValue.self)) == .axError
    }
    static func string(_ value: AnyObject?) -> String? {
        guard let value = value, !isError(value) else { return nil }
        if let text = value as? String { return text }
        if let number = value as? NSNumber { return number.stringValue }
        return nil
    }
    static func bool(_ value: AnyObject?) -> Bool? {
        guard let value = value, !isError(value), CFGetTypeID(value) == CFBooleanGetTypeID() || value is NSNumber else { return nil }
        return (value as? NSNumber)?.boolValue
    }
    static func elements(_ value: AnyObject?) -> [AXUIElement] {
        guard let value = value, !isError(value), let array = value as? [AnyObject] else { return [] }
        return array.compactMap { CFGetTypeID($0) == AXUIElementGetTypeID() ? unsafeBitCast($0, to: AXUIElement.self) : nil }
    }
    static func element(_ value: CFTypeRef?) -> AXUIElement? {
        guard let value = value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return unsafeBitCast(value, to: AXUIElement.self)
    }
    static func copy(_ element: AXUIElement, _ name: String) -> (AXError, CFTypeRef?) {
        var value: CFTypeRef?
        let code = AXUIElementCopyAttributeValue(element, name as CFString, &value)
        return (code, value)
    }
    /// One IPC round trip for the identifying attributes; the value is read separately and never for
    /// secure fields.
    static func node(_ element: AXUIElement, depth: Int, root: Int, needValue: Bool) -> (AXNode?, [AXUIElement], AXError) {
        AXUIElementSetMessagingTimeout(element, 1)
        var raw: CFArray?
        let code = AXUIElementCopyMultipleAttributeValues(element, names, [], &raw)
        guard code == .success, let values = raw as? [AnyObject], values.count == 8 else { return (nil, [], code) }
        if isError(values[0]) {
            var raw: Int32 = 0
            let decoded = AXValueGetValue(unsafeBitCast(values[0], to: AXValue.self), .axError, &raw)
            return (nil, [], decoded ? AXError(rawValue: raw) ?? .failure : .failure)
        }
        let role = string(values[0]) ?? ""
        let subrole = string(values[1]) ?? ""
        let secure = subrole == kAXSecureTextFieldSubrole
        var value: String?
        if needValue && !secure {
            let (valueCode, rawValue) = copy(element, kAXValueAttribute)
            if valueCode == .success { value = string(rawValue as AnyObject?).map { String($0.prefix(100_000)) } }
        }
        let node = AXNode(element: element, role: role, subrole: subrole, title: string(values[2]) ?? "",
            identifier: string(values[3]) ?? "", description: string(values[4]) ?? "", value: value,
            enabled: bool(values[5]), focused: bool(values[6]), secure: secure, depth: depth, root: root)
        return (node, elements(values[7]), .success)
    }
    /// Breadth-first so windows and sheets are always read before deep content exhausts the budget.
    static func snapshot(pid: pid_t, needValue: Bool, limit: Int = 4000, budget: TimeInterval = 1.5) -> AXSnapshot {
        let started = Date()
        var snap = AXSnapshot()
        defer { snap.durationMs = Int(Date().timeIntervalSince(started) * 1000) }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 1)
        let (focusCode, focusValue) = copy(app, kAXFocusedUIElementAttribute)
        if focusCode == .cannotComplete { snap.complete = false; snap.problem = "app_unresponsive"; return snap }
        if focusCode == .apiDisabled { snap.complete = false; snap.problem = "accessibility_disabled"; return snap }
        var roots: [AXUIElement] = []
        func add(_ element: AXUIElement?) {
            guard let element = element, !roots.contains(where: { CFEqual($0, element) }) else { return }
            roots.append(element)
        }
        add(element(copy(app, kAXMainWindowAttribute).1))
        add(element(copy(app, kAXFocusedWindowAttribute).1))
        let (windowsCode, windowsValue) = copy(app, kAXWindowsAttribute)
        if windowsCode == .cannotComplete { snap.complete = false; snap.problem = "app_unresponsive"; return snap }
        if windowsCode != .success && windowsCode != .noValue && windowsCode != .attributeUnsupported { snap.complete = false; snap.problem = "windows_unreadable_\(windowsCode.rawValue)" }
        for window in elements(windowsValue as AnyObject?) { add(window) }
        var queue: [(AXUIElement, Int, Int)] = roots.enumerated().map { ($0.element, 0, $0.offset) }
        var index = 0
        var seen = Set<CFHashCode>()
        while index < queue.count {
            let (element, depth, root) = queue[index]; index += 1
            guard snap.nodes.count < limit, Date().timeIntervalSince(started) < budget else { snap.truncated = true; break }
            guard depth <= 40, seen.insert(CFHash(element)).inserted else { continue }
            let (node, children, code) = node(element, depth: depth, root: root, needValue: needValue)
            if code == .cannotComplete { snap.complete = false; snap.problem = "app_unresponsive"; break }
            guard let read = node else { continue }
            snap.nodes.append(read)
            if !read.secure { for child in children { queue.append((child, depth + 1, root)) } }
        }
        // The macOS screen-sharing indicator that a capture attaches to the app is not app content.
        let indicators = Set(snap.nodes.filter { $0.depth == 1 && ($0.title == "WindowSharingSessionButton" || $0.identifier == "WindowSharingSessionButton") }.map(\.root))
        if !indicators.isEmpty { snap.nodes.removeAll { indicators.contains($0.root) } }
        if let focused = element(focusValue), let node = snap.nodes.first(where: { CFEqual($0.element, focused) }) ?? AXRead.node(focused, depth: 0, root: -1, needValue: false).0,
           node.role != kAXWindowRole, node.role != kAXApplicationRole {
            snap.focused = focused
        } else {
            // Background Chromium/Electron (and some AppKit states) report no app-level focus; the
            // focused element still reports AXFocused.
            snap.focused = snap.nodes.first { $0.focused == true && $0.depth > 0 }?.element
        }
        return snap
    }
}

// MARK: - Conditions

fileprivate struct ElementMatch {
    var fields: [(String, String)] = []
    var exact = false
    static let keys = ["role", "subrole", "title", "identifier", "value", "description"]
    static func parse(_ raw: Any?, label: String) throws -> ElementMatch? {
        guard let raw = raw else { return nil }
        guard let object = raw as? [String: Any] else { try fail("invalid_condition", "\(label).match must be an object") }
        var match = ElementMatch()
        match.exact = object["exact"] as? Bool ?? false
        for key in keys {
            guard let value = object[key] else { continue }
            guard let text = value as? String, text.count <= (key == "value" ? 100_000 : 4000), !text.isEmpty || match.exact else {
                try fail("invalid_condition", "\(label).match.\(key) must be a non-empty string (empty only with exact)")
            }
            match.fields.append((key, text))
        }
        for key in object.keys where !keys.contains(key) && key != "exact" { try fail("invalid_condition", "\(label).match.\(key) is not a supported field") }
        guard !match.fields.isEmpty else { try fail("invalid_condition", "\(label).match needs at least one of \(keys.joined(separator: ", "))") }
        return match
    }
    var needsValue: Bool { fields.contains { $0.0 == "value" } }
    func matches(_ node: AXNode) -> Bool {
        fields.allSatisfy { key, needle in
            switch key {
            case "role": return node.role == needle
            case "subrole": return node.subrole == needle
            case "value":
                guard !node.secure, let value = node.value else { return false }
                return exact ? value == needle : value.contains(needle)
            default:
                let hay = key == "title" ? node.title : key == "identifier" ? node.identifier : node.description
                return exact ? hay == needle : hay.contains(needle)
            }
        }
    }
    var json: [String: Any] {
        var row: [String: Any] = Dictionary(uniqueKeysWithValues: fields.map { ($0.0, String($0.1.prefix(200))) })
        row["exact"] = exact
        return row
    }
}

fileprivate final class Condition {
    let index: Int
    let kind: String
    var state = ""
    var match: ElementMatch?
    var fromValue: String?
    var baselineValue: String?
    var windowType = "any"
    var windowTitle: String?
    var windowExact = false
    var baselineSurfaces: [AXUIElement] = []
    /// A created-window condition right after macos_start_app compares with the app's windows at
    /// the start, not at the wait (fbb548ca waited 60 s for a window that opened in between).
    var sinceStart = false
    var baselineFocus: AXUIElement?
    var bundleId: String?
    var baselinePids = Set<pid_t>()
    var threshold: TimeInterval = 2
    var quiet: TimeInterval = 0.5
    var windowId: Int?
    var path = ""
    var stable: TimeInterval = 1
    var lastSignature: String?
    var lastChangeAt: Date?
    var holds = false
    var latched = false
    var matchedAt: Date?
    var trigger: String?
    var detail: [String: Any] = [:]

    init(index: Int, kind: String) { self.index = index; self.kind = kind }
    var usesAXTree: Bool { kind == "element" || kind == "window" || kind == "focusChanged" }
    var latches: Bool {
        (kind == "element" && state == "valueChanged") || kind == "window" || kind == "focusChanged"
            || (kind == "app" && (state == "launched" || state == "notResponding"))
    }
    func update(holds now: Bool, trigger: String, detail: [String: Any], at time: Date) {
        self.detail = detail
        if latches {
            if now && !latched { latched = true; matchedAt = time; self.trigger = trigger }
            holds = latched
        } else {
            if now && !holds { matchedAt = time; self.trigger = trigger }
            if !now { matchedAt = nil; self.trigger = nil }
            holds = now
        }
    }
    func json(started: Date) -> [String: Any] {
        var row: [String: Any] = ["index": index, "kind": kind, "holds": holds, "detail": detail]
        if !state.isEmpty { row[kind == "element" || kind == "file" ? "state" : "event"] = state }
        if let match = match { row["match"] = match.json }
        if let matchedAt = matchedAt { row["matchedAtMs"] = Int(matchedAt.timeIntervalSince(started) * 1000) }
        if let trigger = trigger { row["trigger"] = trigger }
        return row
    }
    func surfaceType(_ node: AXNode) -> String {
        node.role == kAXSheetRole ? "sheet" : [kAXDialogSubrole, kAXSystemDialogSubrole].contains(node.subrole) ? "dialog" : "window"
    }
    func surfaceMatches(_ node: AXNode) -> Bool {
        guard windowType == "any" || windowType == surfaceType(node) else { return false }
        guard let title = windowTitle else { return true }
        return windowExact ? node.title == title : node.title.contains(title)
    }

    static func parse(_ raw: Any, index: Int, hasApp: Bool) throws -> Condition {
        let label = "conditions[\(index)]"
        guard let object = raw as? [String: Any], let kind = object["kind"] as? String else { try fail("invalid_condition", "\(label).kind is required: element, window, focusChanged, app, visualSettle or file") }
        let condition = Condition(index: index, kind: kind)
        func number(_ key: String, default value: Double, min: Double, max: Double) throws -> Double {
            guard let raw = object[key] else { return value }
            guard let number = raw as? Double, number.isFinite, number >= min, number <= max else { try fail("invalid_condition", "\(label).\(key) must be between \(Int(min)) and \(Int(max))") }
            return number
        }
        func requireApp() throws { if !hasApp { try fail("invalid_condition", "\(label) (kind \(kind)) watches the wait's app: pass app (a name or bundle ID)") } }
        switch kind {
        case "element":
            try requireApp()
            condition.state = object["state"] as? String ?? ""
            guard ["appears", "disappears", "enabled", "focused", "valueChanged"].contains(condition.state) else {
                try fail("invalid_condition", "\(label).state must be appears, disappears, enabled, focused or valueChanged")
            }
            condition.match = try ElementMatch.parse(object["match"], label: label)
            guard condition.match != nil else { try fail("invalid_condition", "\(label).match is required for kind element") }
            if let from = object["fromValue"] {
                guard let text = from as? String, condition.state == "valueChanged" else { try fail("invalid_condition", "\(label).fromValue is a string for valueChanged only") }
                condition.fromValue = text
            }
        case "window":
            try requireApp()
            condition.state = object["event"] as? String ?? ""
            guard ["created", "closed"].contains(condition.state) else { try fail("invalid_condition", "\(label).event must be created or closed") }
            condition.windowType = object["type"] as? String ?? "any"
            guard ["any", "window", "sheet", "dialog"].contains(condition.windowType) else { try fail("invalid_condition", "\(label).type must be any, window, sheet or dialog") }
            if let title = object["title"] {
                guard let text = title as? String, !text.isEmpty, text.count <= 4000 else { try fail("invalid_condition", "\(label).title must be a non-empty string") }
                condition.windowTitle = text
            }
            condition.windowExact = object["exact"] as? Bool ?? false
        case "focusChanged":
            try requireApp()
            condition.match = try ElementMatch.parse(object["match"], label: label)
        case "app":
            condition.state = object["event"] as? String ?? ""
            guard ["launched", "terminated", "notResponding"].contains(condition.state) else { try fail("invalid_condition", "\(label).event must be launched, terminated or notResponding") }
            if let bundle = object["bundleId"] {
                guard let text = bundle as? String, !text.isEmpty, text.count <= 1024 else { try fail("invalid_condition", "\(label).bundleId must be a non-empty string") }
                condition.bundleId = text
            }
            if condition.state == "launched", condition.bundleId == nil {
                try fail("invalid_condition", "\(label).bundleId is required with event launched: the bundle ID of the app to wait for, e.g. \"com.apple.Safari\" (the wait's own app is already running)")
            }
            if condition.state == "terminated", condition.bundleId == nil { try requireApp() }
            if condition.state == "notResponding" {
                guard condition.bundleId == nil else { try fail("invalid_condition", "\(label).bundleId is not used with event notResponding, which watches the wait's app; omit it") }
                try requireApp()
                condition.threshold = try number("thresholdMs", default: 2000, min: 250, max: 10000) / 1000
            }
        case "visualSettle":
            try requireApp()
            condition.quiet = try number("quietMs", default: 500, min: 100, max: 10000) / 1000
            if let raw = object["windowId"] {
                guard let id = raw as? Int, id > 0 else { try fail("invalid_condition", "\(label).windowId must be a positive integer") }
                condition.windowId = id
            }
        case "file":
            guard let path = object["path"] as? String, path.hasPrefix("/"), !path.contains("\0"), path.utf8.count <= 1024 else {
                try fail("invalid_condition", "\(label).path must be an absolute path under 1024 bytes")
            }
            condition.path = (path as NSString).standardizingPath
            condition.state = object["state"] as? String ?? ""
            guard ["exists", "stable"].contains(condition.state) else { try fail("invalid_condition", "\(label).state must be exists or stable") }
            condition.stable = try number("stableMs", default: 1000, min: 100, max: 60000) / 1000
        default:
            try fail("invalid_condition", "\(label).kind must be element, window, focusChanged, app, visualSettle or file")
        }
        return condition
    }
}

// MARK: - Event sources

/// Frame listener for visual settle: frame status, dirty rects and in-memory pixel hashes (never
/// stored), plus on-demand captures while another window overlaps the target.
fileprivate final class SettleStream: NSObject, SCStreamOutput, SCStreamDelegate {
    struct State {
        var frames = 0, changes = 0, idles = 0, others = 0
        /// Complete frames whose pixels did not change, and dirty-rect metadata seen on complete frames.
        var unchangedCompletes = 0, dirtyNil = 0, dirtyEmpty = 0, dirtyNonEmpty = 0
        var firstFrameAt: Date?
        var lastChangeAt: Date?
        var lastStatus = "none"
        var stopError: String?
        /// Another app's window overlaps the target; on-demand captures taken meanwhile and how many changed.
        var overlapped = false, captures = 0, captureChanges = 0
    }
    private let lock = NSLock()
    private var current = State()
    private var stream: SCStream?
    private var abandoned = false
    private var lastHash: UInt64?
    // The window server composites only what is visible. While other windows overlap the target,
    // ScreenCaptureKit's stream can repeat the window's last pixels until something visible on
    // screen changes: on macOS 27 the waits suite's background fixture, under the user's browser,
    // settled 2 s into a 2 s animation once nothing else on screen animated (d31278d removed the
    // worker's menu-bar pulse, which had kept the compositor busy). While the target is
    // overlapped, an on-demand capture every 100 ms renders the window itself and its pixels are
    // compared too; a fully visible window never pays for it.
    private var captureWindow: SCWindow?
    private var sampler: DispatchSourceTimer?
    private var capturing = false
    private var lastCaptureHash: UInt64?
    private weak var waiter: Waiter?
    let windowId: Int
    private(set) var startedAt = Date()
    init(waiter: Waiter, windowId: Int) { self.waiter = waiter; self.windowId = windowId }
    var state: State { lock.lock(); defer { lock.unlock() }; return current }

    func start(queue: DispatchQueue) throws {
        let box = ResultBox<SCStream>()
        let done = DispatchSemaphore(value: 0)
        let windowId = windowId
        Task.detached { [self] in
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
                guard let window = content.windows.first(where: { $0.windowID == UInt32(windowId) }) else {
                    throw Failure(code: "window_not_found", message: "Window \(windowId) is unavailable to ScreenCaptureKit")
                }
                let filter = SCContentFilter(desktopIndependentWindow: window)
                let configuration = SCStreamConfiguration()
                // Change detection only: a quarter-resolution stream still reports dirty regions.
                let scale = CGFloat(filter.pointPixelScale) / 4
                configuration.width = max(2, Int(window.frame.width * scale))
                configuration.height = max(2, Int(window.frame.height * scale))
                configuration.minimumFrameInterval = CMTime(value: 1, timescale: 30)
                configuration.queueDepth = 3
                configuration.pixelFormat = kCVPixelFormatType_32BGRA
                configuration.showsCursor = false
                configuration.capturesAudio = false
                let stream = SCStream(filter: filter, configuration: configuration, delegate: self)
                try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
                try await stream.startCapture()
                Waits.adjust("screenStreams", 1)
                if !self.adopt(stream, window: window) { try? await stream.stopCapture(); Waits.adjust("screenStreams", -1) }
                else { self.startSampler(queue: queue) }
                box.set(.success(stream))
            } catch { box.set(.failure(error)) }
            done.signal()
        }
        if done.wait(timeout: .now() + 10) == .timedOut {
            lock.lock(); abandoned = true; lock.unlock()
            try fail("capture_timeout", "ScreenCaptureKit did not start the settle stream within 10 seconds")
        }
        do { _ = try box.get()!.get(); try? Waits.onMain { ScreenCaptureConsent.shared.record(nil) } }
        catch {
            try? Waits.onMain { ScreenCaptureConsent.shared.record(error) }
            if ScreenCaptureConsent.isDeclined(error) { throw ScreenCaptureConsent.failure }
            if let failure = error as? Failure { throw failure }
            try fail("visual_settle_unavailable", "ScreenCaptureKit could not watch window \(windowId): \((error as NSError).localizedDescription)")
        }
    }
    /// Keeps a stream that started in time; one that started after the caller gave up is stopped.
    private func adopt(_ started: SCStream, window: SCWindow) -> Bool {
        lock.lock(); defer { lock.unlock() }
        if abandoned { return false }
        stream = started; captureWindow = window; startedAt = Date()
        return true
    }
    private func startSampler(queue: DispatchQueue) {
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now(), repeating: 0.1, leeway: .milliseconds(20))
        timer.setEventHandler { [weak self] in self?.sample() }
        lock.lock()
        if abandoned { lock.unlock(); return }
        sampler = timer
        lock.unlock()
        timer.resume()
    }
    /// One tick: window metadata decides whether the target is overlapped; only then is it captured.
    private func sample() {
        lock.lock()
        guard !abandoned, !capturing, let window = captureWindow else { lock.unlock(); return }
        lock.unlock()
        let overlapped = SettleStream.overlapped(windowId)
        lock.lock()
        current.overlapped = overlapped
        capturing = overlapped
        lock.unlock()
        guard overlapped else { return }
        Task.detached { [weak self] in
            let filter = SCContentFilter(desktopIndependentWindow: window)
            let configuration = SCStreamConfiguration()
            let scale = CGFloat(filter.pointPixelScale) / 4
            configuration.width = max(2, Int(window.frame.width * scale))
            configuration.height = max(2, Int(window.frame.height * scale))
            configuration.showsCursor = false
            configuration.capturesAudio = false
            configuration.ignoreShadowsSingleWindow = true
            let image = try? await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
            self?.record(capture: image)
        }
    }
    private func record(capture image: CGImage?) {
        let hash = image.flatMap(SettleStream.hash(image:))
        let now = Date()
        lock.lock()
        capturing = false
        var first = false
        if let hash = hash, !abandoned {
            current.captures += 1
            if let previous = lastCaptureHash, previous != hash { current.changes += 1; current.captureChanges += 1; current.lastChangeAt = now }
            lastCaptureHash = hash
            if current.firstFrameAt == nil { current.firstFrameAt = now; current.lastChangeAt = now; first = true }
            if current.lastStatus == "none" { current.lastStatus = "complete" }
        }
        lock.unlock()
        if first { waiter?.notify("frame") }
    }
    /// Whether an on-screen window of another process overlaps the target (window metadata only).
    /// The worker's own cursor and shadow are translucent and ignored.
    static func overlapped(_ windowId: Int) -> Bool {
        func bounds(_ row: [String: Any]) -> CGRect? { (row[kCGWindowBounds as String] as? [String: Any]).flatMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) } }
        guard let target = (CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(windowId)) as? [[String: Any]])?.first,
              let frame = bounds(target) else { return false }
        let above = CGWindowListCopyWindowInfo([.optionOnScreenAboveWindow, .excludeDesktopElements], CGWindowID(windowId)) as? [[String: Any]] ?? []
        let own = Int(getpid()), owner = target[kCGWindowOwnerPID as String] as? Int
        return above.contains { row in
            let pid = row[kCGWindowOwnerPID as String] as? Int
            guard pid != own, pid != owner, (row[kCGWindowAlpha as String] as? Double ?? 1) > 0.01, let rect = bounds(row) else { return false }
            return rect.intersects(frame)
        }
    }
    /// FNV-1a over a capture drawn into a small BGRA bitmap (quarter resolution, in memory, never stored).
    static func hash(image: CGImage) -> UInt64? {
        let width = image.width, height = image.height
        guard width > 0, height > 0,
              let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                                      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue) else { return nil }
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        guard let base = context.data else { return nil }
        let words = base.assumingMemoryBound(to: UInt64.self)
        var value: UInt64 = 0xcbf29ce484222325
        for index in 0..<(width * height * 4 / 8) { value = (value ^ words[index]) &* 0x100000001b3 }
        return value
    }
    /// Stops and waits (bounded) for ScreenCaptureKit to confirm, so live counts are accurate.
    func stop() {
        lock.lock(); let stream = self.stream; self.stream = nil; abandoned = true; let sampler = self.sampler; self.sampler = nil; lock.unlock()
        sampler?.cancel()
        guard let stream = stream else { return }
        let done = DispatchSemaphore(value: 0)
        Task.detached { try? await stream.stopCapture(); Waits.adjust("screenStreams", -1); done.signal() }
        _ = done.wait(timeout: .now() + 3)
        try? stream.removeStreamOutput(self, type: .screen)
    }
    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen,
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let info = attachments.first, let raw = info[.status] as? Int, let status = SCFrameStatus(rawValue: raw) else { return }
        let now = Date()
        let name: String
        lock.lock()
        current.frames += 1
        switch status {
        case .complete, .started:
            name = status == .started ? "started" : "complete"
            let dirty = info[.dirtyRects] as? [Any]
            if dirty == nil { current.dirtyNil += 1 } else if dirty!.isEmpty { current.dirtyEmpty += 1 } else { current.dirtyNonEmpty += 1 }
            // ScreenCaptureKit marked every frame of a static background window complete with dirty
            // rects on macOS 27 (artifacts/waits-1792155233563), so compare the pixels themselves
            // (hashed in memory, never stored); dirty rects decide only when no image is attached.
            let changed: Bool
            if let hash = SettleStream.hash(sampleBuffer) { changed = hash != lastHash; lastHash = hash }
            else { changed = dirty == nil || dirty?.isEmpty == false }
            if changed || current.firstFrameAt == nil { current.changes += 1; current.lastChangeAt = now } else { current.unchangedCompletes += 1 }
        case .idle: name = "idle"; current.idles += 1
        case .blank: name = "blank"; current.others += 1
        case .suspended: name = "suspended"; current.others += 1
        case .stopped: name = "stopped"; current.others += 1
        @unknown default: name = "unknown"; current.others += 1
        }
        let rendering: Set<String> = ["complete", "started", "idle"]
        // Wake the waiter only for the first frame and for rendering/not-rendering transitions; the
        // settle deadline is computed from lastChangeAt, so frames never cause busy wakeups.
        let wake = current.firstFrameAt == nil || rendering.contains(name) != rendering.contains(current.lastStatus)
        if current.firstFrameAt == nil { current.firstFrameAt = now }
        current.lastStatus = name
        lock.unlock()
        if wake { waiter?.notify("frame") }
    }
    /// FNV-1a over the visible bytes of each row of the (quarter-resolution) BGRA frame.
    static func hash(_ buffer: CMSampleBuffer) -> UInt64? {
        guard let pixels = CMSampleBufferGetImageBuffer(buffer), !CVPixelBufferIsPlanar(pixels) else { return nil }
        CVPixelBufferLockBaseAddress(pixels, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pixels, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(pixels) else { return nil }
        let rowBytes = CVPixelBufferGetBytesPerRow(pixels)
        let words = min(rowBytes, CVPixelBufferGetWidth(pixels) * 4) / 8
        var value: UInt64 = 0xcbf29ce484222325
        for row in 0..<CVPixelBufferGetHeight(pixels) {
            let line = base.advanced(by: row * rowBytes).assumingMemoryBound(to: UInt64.self)
            for index in 0..<words { value = (value ^ line[index]) &* 0x100000001b3 }
        }
        return value
    }
    func stream(_ stream: SCStream, didStopWithError error: Error) {
        lock.lock(); current.stopError = (error as NSError).localizedDescription; lock.unlock()
        waiter?.notify("frame")
    }
}

/// vnode watchers on the file (writes, growth, replacement) and its directory (creation).
fileprivate final class FileWatch {
    let path: String
    private let queue: DispatchQueue
    private weak var waiter: Waiter?
    private var fileSource: DispatchSourceFileSystemObject?
    private var directorySource: DispatchSourceFileSystemObject?
    private var inode: ino_t = 0
    private let lock = NSLock()
    private var eventAt: Date?
    init(path: String, queue: DispatchQueue, waiter: Waiter) { self.path = path; self.queue = queue; self.waiter = waiter }
    var lastEventAt: Date? { lock.lock(); defer { lock.unlock() }; return eventAt }
    private func event() { lock.lock(); eventAt = Date(); lock.unlock(); waiter?.notify("file") }
    private func source(_ target: String, mask: DispatchSource.FileSystemEvent) -> DispatchSourceFileSystemObject? {
        let fd = open(target, O_EVTONLY)
        guard fd >= 0 else { return nil }
        let source = DispatchSource.makeFileSystemObjectSource(fileDescriptor: fd, eventMask: mask, queue: queue)
        source.setEventHandler { [weak self] in self?.event() }
        source.setCancelHandler { close(fd) }
        source.resume()
        Waits.adjust("fileSources", 1)
        return source
    }
    func start() {
        directorySource = source((path as NSString).deletingLastPathComponent, mask: [.write, .link, .rename, .delete])
    }
    /// Re-arms on the current inode after creation, deletion or an atomic replacement.
    func rearm(exists: Bool, inode current: ino_t) {
        if !exists || current != inode { cancelFile() }
        if exists && fileSource == nil { fileSource = source(path, mask: [.write, .extend, .attrib, .delete, .rename, .revoke, .link]); inode = current }
    }
    private func cancelFile() { if let source = fileSource { source.cancel(); Waits.adjust("fileSources", -1) }; fileSource = nil; inode = 0 }
    var count: Int { (fileSource == nil ? 0 : 1) + (directorySource == nil ? 0 : 1) }
    func stop() {
        cancelFile()
        if let source = directorySource { source.cancel(); Waits.adjust("fileSources", -1) }
        directorySource = nil
    }
}

// MARK: - Waiter

final class Waiter {
    let id: String
    let session: String
    private(set) var pid: pid_t?
    private let worker: Worker
    private let input: [String: Any]
    fileprivate var conditions: [Condition] = []
    private let mode: String
    private let timeout: TimeInterval
    private let recheck: TimeInterval
    private let observeAtEnd: Bool
    private var targetName = ""
    private var targetLaunch: Date?
    /// The app's start record (Worker.takeStart), when this wait follows its macos_start_app.
    private var startRecord: (wasRunning: Bool, windows: Set<Int>)?
    private let queue: DispatchQueue
    // Signalling state, guarded by `signal`.
    private let signal = NSCondition()
    private var dirty = Set<String>()
    private var failure: Failure?
    private var axNotifications: [String: Int] = [:]
    private var lastAXName = ""
    private var eventCounts: [String: Int] = [:]
    private var launchedPids: [(String, pid_t)] = []
    // Resources.
    private var axObserver: AXObserver?
    private var axRegistrations = 0
    private var axProblem: String?
    private var workspaceTokens: [NSObjectProtocol] = []
    private var settle: SettleStream?
    private var files: [Int: FileWatch] = [:]
    private var tornDown = false
    private var framesSeen: Int?
    private var peak: [String: Any] = [:]
    // Evaluation counters.
    private var evaluations = 0, traversals = 0, rechecks = 0, probes = 0
    private var lastSnapshot: [String: Any] = [:]
    private var lastProbe: [String: Any] = [:]
    // Expectations (Expectations.swift): baselines are taken before an action, but the wait can only
    // match once the action was dispatched and arm() called. Guarded by `signal`.
    private var armed = true
    private var armMatched: Bool?
    /// Called on the wait thread once baselines and the first evaluation are done.
    var onReady: (() -> Void)?
    func holdUntilArmed() { signal.lock(); armed = false; signal.unlock() }
    func arm() { signal.lock(); armed = true; signal.unlock(); notify("arm") }
    /// Whether the evaluation that arm() triggered matched; nil until it ran.
    var matchedWhenArmed: Bool? { signal.lock(); defer { signal.unlock() }; return armMatched }
    private var isArmed: Bool { signal.lock(); defer { signal.unlock() }; return armed }

    init(_ input: [String: Any], worker: Worker) throws {
        self.input = input
        self.worker = worker
        session = worker.sessionID
        if let given = input["waitId"] {
            guard let text = given as? String, !text.isEmpty, text.count <= 100 else { try fail("invalid_condition", "waitId must be a short string") }
            id = text
        } else { id = UUID().uuidString }
        queue = DispatchQueue(label: "macos-computer-use.wait.\(id)")
        mode = input["mode"] as? String ?? "any"
        guard ["any", "all"].contains(mode) else { try fail("invalid_condition", "mode must be any or all") }
        let timeoutMs = input["timeoutMs"] as? Double ?? 10000
        guard timeoutMs.isFinite, timeoutMs >= 0, timeoutMs <= 120000 else { try fail("invalid_condition", "timeoutMs must be between 0 and 120000") }
        timeout = timeoutMs / 1000
        let recheckMs = input["recheckMs"] as? Double ?? 1000
        guard recheckMs.isFinite, recheckMs >= 250, recheckMs <= 5000 else { try fail("invalid_condition", "recheckMs must be between 250 and 5000") }
        recheck = recheckMs / 1000
        let hasApp = (input["app"] as? String).map { !$0.isEmpty } ?? false
        if input["app"] != nil && !hasApp { try fail("invalid_condition", "app must be a non-empty string") }
        observeAtEnd = hasApp && (input["observe"] as? Bool ?? true)
        guard let raw = input["conditions"] as? [Any], !raw.isEmpty, raw.count <= 16 else { try fail("invalid_condition", "conditions must list 1-16 conditions") }
        conditions = try raw.enumerated().map { try Condition.parse($0.element, index: $0.offset, hasApp: hasApp) }
        let visual = Set(conditions.filter { $0.kind == "visualSettle" }.map { $0.windowId ?? 0 })
        if visual.count > 1 { try fail("invalid_condition", "All visualSettle conditions in one wait must watch the same window") }
    }

    // MARK: Signals

    func notify(_ group: String, detail: String? = nil) {
        signal.lock()
        dirty.insert(group)
        eventCounts[group, default: 0] += 1
        if group == "ax", let detail = detail { axNotifications[detail, default: 0] += 1; lastAXName = detail }
        signal.signal()
        signal.unlock()
    }
    func cancel(_ reason: Failure) {
        signal.lock(); if failure == nil { failure = reason }; signal.signal(); signal.unlock()
    }
    private func recordLaunch(bundle: String, pid: pid_t) {
        signal.lock(); launchedPids.append((bundle, pid)); signal.unlock()
    }
    private func waitForSignals(until date: Date) throws -> (Set<String>, String) {
        signal.lock(); defer { signal.unlock() }
        while dirty.isEmpty, failure == nil, Date() < date { _ = signal.wait(until: date) }
        if let failure = failure { throw failure }
        let groups = dirty
        dirty.removeAll()
        return (groups, lastAXName)
    }
    private func sleep(until date: Date) throws {
        signal.lock(); defer { signal.unlock() }
        while failure == nil, Date() < date { _ = signal.wait(until: date) }
        if let failure = failure { throw failure }
    }
    private func checkCancelled() throws {
        signal.lock(); let failure = self.failure; signal.unlock()
        if let failure = failure { throw failure }
    }

    // MARK: Lifecycle

    func run() throws -> [String: Any] {
        let started = Date()
        let deadline = started.addingTimeInterval(timeout)
        Waits.tally("started")
        defer { teardown(); Waits.unregister(self) }
        try setupOnMain()
        try Waits.register(self)
        do {
            try setupSources()
            try establishBaselines()
            try evaluate(trigger: "initial", ax: true, probe: true)
            onReady?()
            var nextRecheck = Date().addingTimeInterval(recheck)
            let probeInterval = min(0.5, recheck)
            var nextProbe = Date().addingTimeInterval(probeInterval)
            let probing = conditions.contains { $0.kind == "app" && $0.state == "notResponding" }
            while !(matched && isArmed) {
                let now = Date()
                if now >= deadline { throw timeoutFailure(started: started) }
                var wake = min(deadline, nextRecheck)
                if probing { wake = min(wake, nextProbe) }
                if let timer = nextTimer() { wake = min(wake, max(timer, now.addingTimeInterval(0.005))) }
                let (groups, axName) = try waitForSignals(until: wake)
                let current = Date()
                let recheckDue = current >= nextRecheck
                if recheckDue {
                    rechecks += 1
                    nextRecheck = current.addingTimeInterval(recheck)
                    try safetyChecks()
                }
                let probeDue = probing && current >= nextProbe
                if probeDue { nextProbe = current.addingTimeInterval(probeInterval) }
                let armTrigger = groups.contains("arm")
                let trigger = armTrigger ? "arm" : groups.contains("ax") ? "ax:\(axName)" : groups.contains("workspace") ? "workspace"
                    : groups.contains("file") ? "file" : groups.contains("frame") ? "frame" : recheckDue ? "recheck" : probeDue ? "probe" : "timer"
                try evaluate(trigger: trigger, ax: groups.contains("ax") || recheckDue || armTrigger, probe: probeDue, workspace: groups.contains("workspace") || recheckDue || armTrigger)
                if armTrigger { signal.lock(); armMatched = matched; signal.unlock() }
            }
        } catch let error as Failure {
            Waits.tally(error.code == "wait_timeout" ? "timedOut" : ["cancelled", "wait_cancelled", "operator_paused", "app_stopped_by_user"].contains(error.code) ? "cancelled" : "failed")
            throw error
        }
        let matchedAt = Date()
        Waits.tally("matched")
        let resources = peak
        teardown()
        let winner = conditions.filter { $0.holds }.max { ($0.matchedAt ?? started) < ($1.matchedAt ?? started) }
        var result: [String: Any] = [
            "waitId": id, "matched": true, "mode": mode,
            "elapsedMs": Int(matchedAt.timeIntervalSince(started) * 1000),
            "startedAtEpochMs": Int64(started.timeIntervalSince1970 * 1000),
            "matchedAtEpochMs": Int64(matchedAt.timeIntervalSince1970 * 1000),
            "matchedConditions": conditions.filter { $0.holds }.map { $0.index },
            "trigger": winner?.trigger ?? "initial",
            "conditions": conditions.map { $0.json(started: started) },
            "events": eventSummary(), "resources": resources,
        ]
        if !lastSnapshot.isEmpty { result["lastTraversal"] = lastSnapshot }
        if let pid = pid, observeAtEnd {
            let unresponsive = conditions.contains { $0.kind == "app" && $0.state == "notResponding" && $0.holds }
            if !processAlive(pid) { result["observation"] = NSNull(); result["observationSkipped"] = "app_not_running" }
            else if unresponsive { result["observation"] = NSNull(); result["observationSkipped"] = "app_not_responding" }
            else {
                do { result["observation"] = try finalObservation(pid: pid, deadline: deadline) }
                catch let error as Failure {
                    result["observation"] = NSNull()
                    result["observationError"] = ["code": error.code, "message": error.message]
                }
            }
        }
        return result
    }

    private var matched: Bool { mode == "all" ? conditions.allSatisfy(\.holds) : conditions.contains(where: \.holds) }
    private var needsAX: Bool { conditions.contains { $0.usesAXTree || ($0.kind == "app" && $0.state == "notResponding") } }
    private var needsValues: Bool { conditions.contains { $0.kind != "file" && (($0.match?.needsValue ?? false) || $0.state == "valueChanged") } }

    private func timeoutFailure(started: Date) -> Failure {
        let summary = conditions.map { condition -> String in
            var text = "[\(condition.index)] \(condition.kind)\(condition.state.isEmpty ? "" : " \(condition.state)"): \(condition.holds ? "held" : "not met")"
            let keys = ["note", "matches", "frames", "changeFrames", "idleFrames", "unchangedCompleteFrames", "otherFrames", "overlapped", "captures", "captureChanges", "lastStatus", "quietForMs", "exists", "stableForMs", "axError", "probeMs"]
            let facts = keys.compactMap { key in condition.detail[key].map { "\(key)=\($0)" } }
            if !facts.isEmpty { text += " (\(facts.joined(separator: ", ")))" }
            return text
        }.joined(separator: "; ")
        return Failure(code: "wait_timeout", message: "No \(mode == "all" ? "complete set of conditions" : "condition") held within \(Int(timeout * 1000)) ms. \(summary). Nothing was changed; observe before deciding what to do.",
            details: ["waitId": id, "mode": mode, "elapsedMs": Int(Date().timeIntervalSince(started) * 1000),
                "conditions": conditions.map { $0.json(started: started) }, "events": eventSummary()])
    }

    private func setupOnMain() throws {
        let identity = input["app"] as? String
        let needsWorkspace = identity != nil || conditions.contains { $0.kind == "app" }
        let needsScreen = conditions.contains { $0.kind == "visualSettle" }
        try Waits.onMain { [self] in
            if worker.feedback.paused { throw Failure(code: "operator_paused", message: Waits.pausedMessage) }
            if needsAX { try worker.requireAX() }
            if needsScreen && !CGPreflightScreenCaptureAccess() {
                throw Failure(code: "screen_recording_permission_required", message: "visualSettle needs Screen Recording permission for macOS Computer Use Worker.")
            }
            if let identity = identity {
                let app = try worker.resolve(identity)
                pid = app.processIdentifier
                targetLaunch = app.launchDate
                targetName = app.localizedName ?? app.bundleIdentifier ?? identity
                if conditions.contains(where: { $0.kind == "window" && $0.state == "created" }) { startRecord = worker.takeStart(app.processIdentifier) }
                // Registers the app in the menu (so per-app Stop reaches this wait) and refuses a
                // paused worker or an app the user stopped for this session.
                try worker.feedback.begin(app: targetName, operation: "waiting", session: session, pid: app.processIdentifier)
                worker.feedback.finish()
                // Join the target's input monitor so external input during the wait is known when the
                // final observation decides whether it may acknowledge an interruption.
                if AXIsProcessTrusted() { _ = worker.interventions.begin(app, owner: session) }
            }
            if needsWorkspace {
                let center = NSWorkspace.shared.notificationCenter
                for name in [NSWorkspace.didLaunchApplicationNotification, NSWorkspace.didTerminateApplicationNotification] {
                    workspaceTokens.append(center.addObserver(forName: name, object: nil, queue: nil) { [weak self] note in
                        guard let self = self else { return }
                        if note.name == NSWorkspace.didLaunchApplicationNotification,
                           let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication {
                            self.recordLaunch(bundle: app.bundleIdentifier ?? "", pid: app.processIdentifier)
                        }
                        self.notify("workspace")
                    })
                }
                Waits.adjust("workspaceObservers", workspaceTokens.count)
            }
        }
    }

    private func setupSources() throws {
        if let pid = pid, conditions.contains(where: \.usesAXTree) { installAXObserver(pid: pid) }
        for condition in conditions where condition.kind == "file" {
            let watch = FileWatch(path: condition.path, queue: queue, waiter: self)
            watch.start()
            files[condition.index] = watch
        }
        if let visual = conditions.first(where: { $0.kind == "visualSettle" }), let pid = pid {
            try Waits.onMain { try CapturePrivacy.refuseExcluded(pid: pid) }
            let windowId = try selectWindow(pid: pid, requested: visual.windowId)
            let stream = SettleStream(waiter: self, windowId: windowId)
            settle = stream
            try stream.start(queue: queue)
        }
        peak = ["axObserver": axObserver != nil, "axRegistrations": axRegistrations, "workspaceObservers": workspaceTokens.count,
                "screenStream": settle != nil, "fileSources": files.values.reduce(0) { $0 + $1.count }]
        if let problem = axProblem { peak["axProblem"] = problem }
    }

    private func installAXObserver(pid: pid_t) {
        var created: AXObserver?
        let code = AXObserverCreate(pid, { _, _, name, refcon in
            guard let refcon = refcon else { return }
            Unmanaged<Waiter>.fromOpaque(refcon).takeUnretainedValue().notify("ax", detail: name as String)
        }, &created)
        guard code == .success, let observer = created else { axProblem = "observer_unavailable_\(code.rawValue)"; return }
        axObserver = observer
        Waits.adjust("axObservers", 1)
        // Callbacks run on the main run loop (common modes) and only set a flag; removal also happens
        // there, so no callback can race teardown.
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes)
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 1)
        let names = [kAXFocusedUIElementChangedNotification, kAXFocusedWindowChangedNotification, kAXMainWindowChangedNotification,
            kAXWindowCreatedNotification, kAXSheetCreatedNotification, kAXDrawerCreatedNotification, kAXCreatedNotification,
            kAXUIElementDestroyedNotification, kAXValueChangedNotification, kAXTitleChangedNotification, kAXLayoutChangedNotification,
            kAXRowCountChangedNotification, kAXSelectedChildrenChangedNotification, kAXWindowMiniaturizedNotification,
            kAXWindowDeminiaturizedNotification, kAXElementBusyChangedNotification]
        register(observer, app, names)
    }
    private func register(_ observer: AXObserver, _ element: AXUIElement, _ names: [String]) {
        let refcon = Unmanaged.passUnretained(self).toOpaque()
        var added = 0
        for name in names {
            let code = AXObserverAddNotification(observer, element, name as CFString, refcon)
            if code == .success { added += 1 } else if code == .cannotComplete { axProblem = "app_unresponsive"; break }
        }
        axRegistrations += added
        Waits.adjust("axRegistrations", added)
    }

    /// Idempotent; every exit path calls it before the reply is sent.
    private func teardown() {
        if tornDown { return }
        tornDown = true
        if let stream = settle { framesSeen = stream.state.frames; stream.stop() }
        settle = nil
        for watch in files.values { watch.stop() }
        files.removeAll()
        let observer = axObserver
        let tokens = workspaceTokens
        axObserver = nil
        workspaceTokens = []
        if observer != nil || !tokens.isEmpty {
            try? Waits.onMain {
                if let observer = observer { CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes) }
                for token in tokens { NSWorkspace.shared.notificationCenter.removeObserver(token) }
            }
        }
        // Releasing the observer removes its registrations in the target app.
        if observer != nil { Waits.adjust("axObservers", -1); Waits.adjust("axRegistrations", -axRegistrations); axRegistrations = 0 }
        if !tokens.isEmpty { Waits.adjust("workspaceObservers", -tokens.count) }
    }

    private func safetyChecks() throws {
        try checkCancelled()
        if worker.isCancelled() { throw Failure(code: "cancelled", message: "The client disconnected during the wait; its observers were removed.") }
        let paused = (try? Waits.onMain { [worker] in worker.feedback.paused }) ?? false
        if paused { throw Failure(code: "operator_paused", message: Waits.pausedMessage) }
    }

    // MARK: Baselines and evaluation

    private func establishBaselines() throws {
        let now = Date()
        if let pid = pid, conditions.contains(where: \.usesAXTree) {
            let snap = AXRead.snapshot(pid: pid, needValue: needsValues)
            traversals += 1
            record(snap)
            for condition in conditions where condition.usesAXTree {
                switch (condition.kind, condition.state) {
                case ("element", "valueChanged"):
                    if let from = condition.fromValue { condition.baselineValue = from; continue }
                    guard snap.complete else { try fail("wait_baseline_unavailable", "The app did not answer while reading the starting value (\(snap.problem ?? "incomplete")). Observe, then wait again.") }
                    guard let node = snap.nodes.first(where: { condition.match!.matches($0) }), !node.secure, let value = node.value else {
                        try fail("invalid_condition", "conditions[\(condition.index)] valueChanged found no matching element with a readable value at the start; pass fromValue or wait for it to appear first")
                    }
                    condition.baselineValue = value
                case ("window", _):
                    guard snap.complete else { try fail("wait_baseline_unavailable", "The app did not answer while reading its windows (\(snap.problem ?? "incomplete")). Observe, then wait again.") }
                    let surfaces = snap.surfaces
                    if condition.state == "created", let start = startRecord {
                        // Windows the app had before the start stay the baseline; any other one opened
                        // since. A surface without a window number (an AX-only one) counts as new only
                        // after a fresh launch.
                        condition.baselineSurfaces = surfaces.filter { surface in
                            guard start.wasRunning else { return false }
                            guard let id = TopologyPrivate.windowID(surface.element) else { return true }
                            return start.windows.contains(id)
                        }.map(\.element)
                        condition.sinceStart = true
                    } else if condition.state == "created" { condition.baselineSurfaces = surfaces.map(\.element) }
                    else {
                        condition.baselineSurfaces = surfaces.filter { condition.surfaceMatches($0) }.map(\.element)
                        guard !condition.baselineSurfaces.isEmpty else {
                            try fail("invalid_condition", "conditions[\(condition.index)] closed: no matching \(condition.windowType == "any" ? "window or sheet" : condition.windowType) is open at the start")
                        }
                        // Fast path for close: destruction notifications on the exact windows.
                        if let observer = axObserver { for surface in condition.baselineSurfaces.prefix(20) { register(observer, surface, [kAXUIElementDestroyedNotification]) } }
                    }
                case ("focusChanged", _):
                    guard snap.complete else { try fail("wait_baseline_unavailable", "The app did not answer while reading its focus (\(snap.problem ?? "incomplete")). Observe, then wait again.") }
                    condition.baselineFocus = snap.focused
                default: break
                }
            }
            lastBaseline = snap
        }
        for condition in conditions where condition.kind == "app" && condition.state == "launched" {
            let bundle = condition.bundleId!
            condition.baselinePids = Set((try? Waits.onMain { NSWorkspace.shared.runningApplications.filter { $0.bundleIdentifier == bundle && !$0.isTerminated }.map(\.processIdentifier) }) ?? [])
        }
        for condition in conditions where condition.kind == "file" { condition.lastChangeAt = now }
        peak["axRegistrations"] = axRegistrations
    }
    private var lastBaseline: AXSnapshot?

    private func record(_ snap: AXSnapshot) {
        lastSnapshot = ["nodes": snap.nodes.count, "complete": snap.complete, "truncated": snap.truncated, "durationMs": snap.durationMs]
        if let problem = snap.problem { lastSnapshot["problem"] = problem }
    }

    private func processAlive(_ pid: pid_t) -> Bool {
        if kill(pid, 0) != 0 && errno == ESRCH { return false }
        if let app = NSRunningApplication(processIdentifier: pid) { return !app.isTerminated && app.launchDate == targetLaunch }
        return true
    }

    private func evaluate(trigger: String, ax: Bool, probe: Bool, workspace: Bool = true) throws {
        evaluations += 1
        let now = Date()
        if let pid = pid, !processAlive(pid) {
            let expected = conditions.contains { $0.kind == "app" && $0.state == "terminated" && $0.bundleId == nil }
            if !expected { throw Failure(code: "app_terminated", message: "The target app \(targetName) terminated during the wait; no condition matched. Nothing was changed.") }
        }
        let alive = pid.map(processAlive) ?? false
        if ax, alive, let pid = pid, conditions.contains(where: \.usesAXTree) {
            let snap: AXSnapshot
            // The initial evaluation reuses the baseline traversal.
            if let baseline = lastBaseline { snap = baseline; lastBaseline = nil }
            else { snap = AXRead.snapshot(pid: pid, needValue: needsValues); traversals += 1 }
            record(snap)
            for condition in conditions where condition.usesAXTree { evaluateAX(condition, snap, trigger: trigger, at: now) }
        }
        if workspace || probe {
            for condition in conditions where condition.kind == "app" { try evaluateApp(condition, trigger: trigger, probe: probe, at: now) }
        }
        for condition in conditions where condition.kind == "visualSettle" { try evaluateVisual(condition, at: now) }
        for condition in conditions where condition.kind == "file" { evaluateFile(condition, trigger: trigger, at: now) }
    }

    private func evaluateAX(_ condition: Condition, _ snap: AXSnapshot, trigger: String, at now: Date) {
        let conclusive = snap.complete && !snap.truncated
        var detail: [String: Any] = ["traversalComplete": snap.complete, "truncated": snap.truncated, "nodes": snap.nodes.count]
        if let problem = snap.problem { detail["note"] = problem }
        // An incomplete read keeps the previous status instead of claiming an absence.
        guard snap.complete || condition.state == "appears" || condition.state == "enabled" || condition.state == "focused" else {
            condition.detail = detail; return
        }
        switch (condition.kind, condition.state) {
        case ("element", "appears"), ("element", "disappears"), ("element", "enabled"), ("element", "focused"), ("element", "valueChanged"):
            let match = condition.match!
            let found = snap.nodes.filter { match.matches($0) }
            detail["matches"] = found.count
            var holds = false
            var subject: AXNode?
            switch condition.state {
            case "appears": subject = found.first; holds = subject != nil
            case "disappears":
                holds = found.isEmpty && conclusive
                if found.isEmpty && !conclusive { detail["note"] = "absence inconclusive (\(snap.truncated ? "truncated" : snap.problem ?? "incomplete"))" }
            case "enabled": subject = found.first { $0.enabled == true } ?? found.first; holds = subject?.enabled == true
            case "focused":
                subject = found.first { node in node.focused == true || (snap.focused.map { CFEqual($0, node.element) } ?? false) } ?? found.first
                holds = subject.map { node in node.focused == true || (snap.focused.map { CFEqual($0, node.element) } ?? false) } ?? false
            default:
                subject = found.first
                if let node = subject, !node.secure, let value = node.value { holds = value != condition.baselineValue }
                detail["baselineValue"] = condition.baselineValue.map { String($0.prefix(200)) } ?? NSNull()
            }
            if let subject = subject { detail["element"] = subject.json }
            condition.update(holds: holds, trigger: trigger, detail: detail, at: now)
        case ("window", _):
            let surfaces = snap.surfaces
            detail["surfaces"] = surfaces.map { ["type": condition.surfaceType($0), "title": String($0.title.prefix(200)), "role": $0.role, "subrole": $0.subrole] }
            if condition.state == "created" {
                if condition.sinceStart { detail["since"] = "start_app" }
                let created = surfaces.first { node in condition.surfaceMatches(node) && !condition.baselineSurfaces.contains { CFEqual($0, node.element) } }
                if let created = created { detail["surface"] = ["type": condition.surfaceType(created), "title": created.title, "role": created.role, "subrole": created.subrole] }
                condition.update(holds: created != nil, trigger: trigger, detail: detail, at: now)
            } else {
                let gone = condition.baselineSurfaces.filter { old in !surfaces.contains { CFEqual($0.element, old) } }
                detail["closed"] = gone.count
                condition.update(holds: !gone.isEmpty, trigger: trigger, detail: detail, at: now)
            }
        case ("focusChanged", _):
            let current = snap.focused
            let changed: Bool
            switch (current, condition.baselineFocus) {
            case (nil, nil): changed = false
            case let (now?, before?): changed = !CFEqual(now, before)
            default: changed = true
            }
            var holds = changed
            if let current = current {
                let node = snap.nodes.first { CFEqual($0.element, current) } ?? AXRead.node(current, depth: 0, root: -1, needValue: condition.match?.needsValue ?? false).0
                if let node = node { detail["element"] = node.json }
                if let match = condition.match { holds = holds && (node.map { match.matches($0) } ?? false) }
            } else {
                detail["element"] = NSNull()
                if condition.match != nil { holds = false }
            }
            condition.update(holds: holds, trigger: trigger, detail: detail, at: now)
        default: break
        }
    }

    private func evaluateApp(_ condition: Condition, trigger: String, probe: Bool, at now: Date) throws {
        switch condition.state {
        case "launched":
            let bundle = condition.bundleId!
            signal.lock(); let launches = launchedPids; signal.unlock()
            let baseline = condition.baselinePids
            let running = try Waits.onMain {
                NSWorkspace.shared.runningApplications.filter { $0.bundleIdentifier == bundle && !$0.isTerminated && $0.isFinishedLaunching && !baseline.contains($0.processIdentifier) }.map(\.processIdentifier)
            }
            let launched = running.first ?? launches.first { $0.0 == bundle && !baseline.contains($0.1) && kill($0.1, 0) == 0 }?.1
            var detail: [String: Any] = ["baselinePids": baseline.map(Int.init).sorted()]
            if let launched = launched { detail["pid"] = Int(launched) }
            condition.update(holds: launched != nil, trigger: trigger, detail: detail, at: now)
        case "terminated":
            if let bundle = condition.bundleId {
                let running = try Waits.onMain { NSWorkspace.shared.runningApplications.filter { $0.bundleIdentifier == bundle && !$0.isTerminated }.map(\.processIdentifier) }
                condition.update(holds: running.isEmpty, trigger: trigger, detail: ["running": running.map(Int.init)], at: now)
            } else if let pid = pid {
                let alive = processAlive(pid)
                condition.update(holds: !alive, trigger: trigger, detail: ["pid": Int(pid)], at: now)
            }
        case "notResponding":
            guard probe, let pid = pid, processAlive(pid) else { return }
            probes += 1
            let element = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(element, Float(condition.threshold))
            let probeStart = Date()
            var value: CFTypeRef?
            let code = AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &value)
            let tookMs = Int(Date().timeIntervalSince(probeStart) * 1000)
            let unresponsive = code == .cannotComplete && processAlive(pid)
            lastProbe = ["axError": Int(code.rawValue), "tookMs": tookMs]
            condition.update(holds: unresponsive, trigger: "probe", detail: ["axError": Int(code.rawValue), "probeMs": tookMs, "thresholdMs": Int(condition.threshold * 1000)], at: now)
        default: break
        }
    }

    private func evaluateVisual(_ condition: Condition, at now: Date) throws {
        guard let stream = settle else { return }
        let state = stream.state
        var detail: [String: Any] = ["windowId": stream.windowId, "frames": state.frames, "changeFrames": state.changes,
            "idleFrames": state.idles, "otherFrames": state.others, "unchangedCompleteFrames": state.unchangedCompletes,
            "overlapped": state.overlapped, "captures": state.captures, "captureChanges": state.captureChanges,
            "dirtyRects": ["missing": state.dirtyNil, "empty": state.dirtyEmpty, "nonEmpty": state.dirtyNonEmpty],
            "lastStatus": state.lastStatus, "quietMs": Int(condition.quiet * 1000)]
        if let error = state.stopError { throw Failure(code: "visual_settle_unavailable", message: "The settle stream stopped: \(error)") }
        guard let first = state.firstFrameAt else {
            if now.timeIntervalSince(stream.startedAt) >= 3 {
                throw Failure(code: "visual_settle_unavailable", message: "ScreenCaptureKit delivered no frames for window \(stream.windowId) within 3 s; it may be minimized, hidden or on another display state.")
            }
            detail["note"] = "waiting for the first frame"
            condition.update(holds: false, trigger: "frame", detail: detail, at: now)
            return
        }
        let lastChange = max(state.lastChangeAt ?? first, first)
        let quietFor = now.timeIntervalSince(lastChange)
        detail["quietForMs"] = Int(quietFor * 1000)
        detail["lastChangeEpochMs"] = Int64(lastChange.timeIntervalSince1970 * 1000)
        let rendering = ["complete", "started", "idle"].contains(state.lastStatus)
        if !rendering { detail["note"] = "window not rendering (\(state.lastStatus))" }
        condition.update(holds: rendering && quietFor >= condition.quiet, trigger: "settle_timer", detail: detail, at: now)
    }

    private func evaluateFile(_ condition: Condition, trigger: String, at now: Date) {
        var info = stat()
        let exists = stat(condition.path, &info) == 0
        files[condition.index]?.rearm(exists: exists, inode: exists ? info.st_ino : 0)
        var detail: [String: Any] = ["exists": exists]
        guard exists else {
            condition.lastSignature = nil
            if condition.state == "stable" { detail["note"] = "file does not exist" }
            condition.update(holds: false, trigger: trigger, detail: detail, at: now)
            return
        }
        let modified = Date(timeIntervalSince1970: TimeInterval(info.st_mtimespec.tv_sec) + TimeInterval(info.st_mtimespec.tv_nsec) / 1e9)
        let signature = "\(info.st_ino):\(info.st_size):\(info.st_mtimespec.tv_sec):\(info.st_mtimespec.tv_nsec)"
        if condition.lastSignature != signature { condition.lastSignature = signature; condition.lastChangeAt = now }
        detail["size"] = Int64(info.st_size)
        if condition.state == "exists" { condition.update(holds: true, trigger: trigger, detail: detail, at: now); return }
        // A first sighting counts as a change: stability is observed by this wait, never inferred from
        // an old modification time alone.
        let lastChange = [condition.lastChangeAt ?? now, modified, files[condition.index]?.lastEventAt ?? .distantPast].max()!
        let quiet = now.timeIntervalSince(lastChange)
        detail["stableForMs"] = Int(max(0, quiet) * 1000)
        detail["stableMs"] = Int(condition.stable * 1000)
        detail["lastChangeEpochMs"] = Int64(lastChange.timeIntervalSince1970 * 1000)
        condition.update(holds: quiet >= condition.stable, trigger: trigger == "file" || trigger == "recheck" ? trigger : "stable_timer", detail: detail, at: now)
    }

    /// The earliest moment a time-based condition could start to hold.
    private func nextTimer() -> Date? {
        var dates: [Date] = []
        for condition in conditions where !condition.holds {
            if condition.kind == "visualSettle", let stream = settle {
                let state = stream.state
                if let first = state.firstFrameAt { dates.append(max(state.lastChangeAt ?? first, first).addingTimeInterval(condition.quiet)) }
                else { dates.append(stream.startedAt.addingTimeInterval(3)) }
            }
            if condition.kind == "file", condition.state == "stable", condition.lastSignature != nil {
                let last = [condition.lastChangeAt ?? Date(), files[condition.index]?.lastEventAt ?? .distantPast].max()!
                dates.append(last.addingTimeInterval(condition.stable))
            }
        }
        return dates.min()
    }

    private func eventSummary() -> [String: Any] {
        signal.lock(); defer { signal.unlock() }
        var events: [String: Any] = ["ax": eventCounts["ax", default: 0], "axNotifications": axNotifications,
            "workspace": eventCounts["workspace", default: 0], "frameWakeups": eventCounts["frame", default: 0],
            "file": eventCounts["file", default: 0], "evaluations": evaluations, "traversals": traversals,
            "rechecks": rechecks, "probes": probes]
        if let frames = settle?.state.frames ?? framesSeen { events["frames"] = frames }
        if !lastProbe.isEmpty { events["lastProbe"] = lastProbe }
        return events
    }

    // MARK: Window selection and final observation

    /// CoreGraphics window list plus a wait-thread AX read of the main window; no main-thread AX.
    private func selectWindow(pid: pid_t, requested: Int?) throws -> Int {
        let rows = (CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []).filter {
            ($0[kCGWindowOwnerPID as String] as? Int) == Int(pid) && ($0[kCGWindowLayer as String] as? Int) == 0
        }
        func bounds(_ row: [String: Any]) -> CGRect? { (row[kCGWindowBounds as String] as? [String: Any]).flatMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) } }
        if let requested = requested {
            guard rows.contains(where: { ($0[kCGWindowNumber as String] as? Int) == requested }) else { try fail("wrong_window", "Window \(requested) does not belong to the target app") }
            return requested
        }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 1)
        for name in [kAXMainWindowAttribute, kAXFocusedWindowAttribute] {
            guard let window = AXRead.element(AXRead.copy(app, name).1) else { continue }
            AXUIElementSetMessagingTimeout(window, 1)
            let position = AXRead.copy(window, kAXPositionAttribute).1, size = AXRead.copy(window, kAXSizeAttribute).1
            var point = CGPoint.zero, dimensions = CGSize.zero
            guard let position = position, let size = size, CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID(),
                  AXValueGetValue(unsafeBitCast(position, to: AXValue.self), .cgPoint, &point),
                  AXValueGetValue(unsafeBitCast(size, to: AXValue.self), .cgSize, &dimensions) else { continue }
            let rect = CGRect(origin: point, size: dimensions)
            if let row = rows.first(where: { row in
                guard let other = bounds(row) else { return false }
                return abs(rect.minX - other.minX) < 2 && abs(rect.minY - other.minY) < 2 && abs(rect.width - other.width) < 2 && abs(rect.height - other.height) < 2
            }), let id = row[kCGWindowNumber as String] as? Int { return id }
        }
        guard let row = rows.first(where: { ($0[kCGWindowIsOnscreen as String] as? Bool) == true && (bounds($0).map { $0.width >= 50 && $0.height >= 50 } ?? false) }),
              let id = row[kCGWindowNumber as String] as? Int else {
            try fail("visual_settle_unavailable", "The target app has no on-screen window to watch; pass windowId from macos_observe")
        }
        return id
    }

    /// Waits (within the deadline) for the intervention quiet period, then reads state through the
    /// same native observe as macos_observe, so the token follows the normal fresh-state rules.
    private func finalObservation(pid: pid_t, deadline: Date) throws -> [String: Any] {
        let owner = session
        for _ in 0..<3 {
            let remaining = (try? Waits.onMain { [worker] in
                worker.interventions.status(owner: owner).first { ($0["pid"] as? Int) == Int(pid) }?["quietRemainingMs"] as? Int
            }) ?? nil
            guard let quiet = remaining, quiet > 0 else { break }
            let until = min(deadline, Date().addingTimeInterval(Double(quiet) / 1000 + 0.02))
            guard until > Date() else { break }
            try sleep(until: until)
        }
        var args: [String: Any] = ["app": String(pid), "acknowledgeIntervention": true]
        if let limit = input["limit"] as? Int { args["limit"] = limit }
        if let depth = input["depth"] as? Int { args["depth"] = depth }
        return try Waits.onMain { [worker] in try worker.observe(args) }
    }
}
