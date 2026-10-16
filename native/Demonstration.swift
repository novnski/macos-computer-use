import AppKit
import ApplicationServices

/// Records the user's own steps in one chosen app (docs/features/workflows.md, items 35–41).
///
/// Sources, all within the existing Accessibility grant:
/// - AX notifications: focus, value, selected children and rows, menu item selection, windows.
/// - A process-scoped `defaultTap` (the same kind as the intervention monitor) that subscribes to
///   mouse button presses only. Key events are never in its mask, so no keystroke is ever seen; a
///   `listenOnly` tap would need Input Monitoring and is not used. The callback returns every event
///   unchanged and keeps the point; the element under it is read after the callback returns.
/// Typed text is read through AX from the field (coalesced per element), never from key events.
/// Secure fields are never read. Main thread only.
final class Demonstration {
    let id = UUID().uuidString
    let session: String
    let pid: pid_t
    let app: [String: Any]
    let started = Date()
    var teachId: String?
    var observer: AXObserver?
    var tap: CFMachPort?
    var tapSource: CFRunLoopSource?
    var events: [[String: Any]] = []
    var notes: [String] = []
    var registered = Set<CFHashCode>()
    var registrations = 0
    /// The text element being edited and when it last changed; flushed when focus or clicks move on.
    var editing: (element: AXUIElement, last: Date)?
    var lastNotification: (hash: CFHashCode, name: String, at: Date)?
    /// Last known values of the fields and labels registered in registerTree. Not every app posts
    /// AXValueChanged, so clicks, menu choices, pauses and Done also compare these values.
    var known: [(element: AXUIElement, value: String)] = []
    /// When each element last received focus, to order typed values found by comparison.
    var focusedAt: [CFHashCode: Int] = [:]
    static let editableRoles: Set<String> = [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole, "AXSearchField"]
    var state = "recording"
    var abandonedAt: Date?
    var finishing = false
    static let eventLimit = 500

    init(session: String, app: NSRunningApplication, worker: Worker) {
        self.session = session
        pid = app.processIdentifier
        self.app = worker.appJSON(app)
    }

    var elapsedMs: Int { Int(Date().timeIntervalSince(started) * 1000) }

    func start() throws {
        var created: AXObserver?
        let code = AXObserverCreate(pid, demonstrationNotification, &created)
        guard code == .success, let observer = created else {
            try fail("demonstration_unavailable", "Cannot observe accessibility notifications of this app (AX \(code.rawValue)); nothing is recorded.")
        }
        self.observer = observer
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes)
        let root = AXUIElementCreateApplication(pid)
        let context = Unmanaged.passUnretained(self).toOpaque()
        for name in [kAXFocusedUIElementChangedNotification, kAXWindowCreatedNotification, kAXSheetCreatedNotification,
                     kAXMenuItemSelectedNotification, kAXValueChangedNotification, kAXSelectedChildrenChangedNotification,
                     kAXSelectedRowsChangedNotification] {
            if AXObserverAddNotification(observer, root, name as CFString, context) == .success { registrations += 1 }
        }
        guard registrations > 0 else {
            stop()
            try fail("demonstration_unavailable", "The app accepts no accessibility notifications; nothing is recorded.")
        }
        registerTree()
        let types: [CGEventType] = [.leftMouseDown, .rightMouseDown]
        let mask = types.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
        tap = CGEvent.tapCreateForPid(pid: pid, place: .headInsertEventTap, options: .defaultTap, eventsOfInterest: mask,
            callback: { _, type, event, context in
                guard let context = context else { return Unmanaged.passUnretained(event) }
                let recorder = Unmanaged<Demonstration>.fromOpaque(context).takeUnretainedValue()
                if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
                    if let tap = recorder.tap { CGEvent.tapEnable(tap: tap, enable: true) }
                    recorder.note("event_tap_gap")
                } else if event.getIntegerValueField(.eventSourceUnixProcessID) != Int64(getpid()) {
                    let point = event.location
                    let button = type == .rightMouseDown ? "right" : "left"
                    let count = Int(event.getIntegerValueField(.mouseEventClickState))
                    // Read the element after the event is passed on, never inside the tap callback.
                    DispatchQueue.main.async { recorder.click(at: point, button: button, count: count) }
                }
                return Unmanaged.passUnretained(event)
            }, userInfo: context)
        guard let tap = tap, let source = CFMachPortCreateRunLoopSource(nil, tap, 0) else {
            stop()
            try fail("demonstration_unavailable", "Cannot observe clicks in this app with the Accessibility grant; nothing is recorded.")
        }
        tapSource = source
        CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
    }

    /// Per-element value registrations (some apps post value changes only to observers of the element).
    func registerTree() {
        guard let observer = observer else { return }
        let context = Unmanaged.passUnretained(self).toOpaque()
        var budget = 800
        func visit(_ element: AXUIElement, _ depth: Int) {
            guard budget > 0, depth < 30 else { return }
            budget -= 1
            let role = WorkflowAX.role(element)
            if [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole, kAXCheckBoxRole, kAXRadioButtonRole, kAXPopUpButtonRole,
                kAXSliderRole, kAXStaticTextRole, "AXSearchField"].contains(role), registered.insert(CFHash(element)).inserted {
                if AXObserverAddNotification(observer, element, kAXValueChangedNotification as CFString, context) == .success { registrations += 1 }
                if !secure(element) { known.append((element, textAttribute(element, kAXValueAttribute))) }
            }
            if secure(element) { return }
            for child in WorkflowAX.children(element) { visit(child, depth + 1) }
        }
        let root = AXUIElementCreateApplication(pid)
        for window in attribute(root, kAXWindowsAttribute) as? [AXUIElement] ?? [] { visit(window, 0) }
    }

    func note(_ text: String) { if notes.count < 50, !notes.contains(text) { notes.append(text) } }

    /// The last reads after the user pressed Done (or the app went away), then stop observing.
    func finish() {
        guard observer != nil else { return }
        finishing = true
        flushEditing()
        sweep(fieldsOnly: false)
        finishing = false
        stop()
    }

    func append(_ event: [String: Any]) {
        guard state == "recording" || finishing else { return }
        guard events.count < Self.eventLimit else { note("too_many_events"); return }
        var row = event
        row["t"] = elapsedMs
        events.append(row)
    }

    func describe(_ element: AXUIElement) -> [String: Any] {
        var described = WorkflowAX.describe(element)
        described["app"] = app
        described["found"] = true
        return described
    }

    /// Typing is one step per field: the final value, read when the user moves on.
    func flushEditing() {
        guard let (element, _) = editing else { return }
        editing = nil
        var row: [String: Any] = ["kind": "input", "target": describe(element)]
        if secure(element) { row["secret"] = true } else {
            let value = textAttribute(element, kAXValueAttribute)
            row["value"] = value
            remember(element, value)
        }
        append(row)
    }
    func remember(_ element: AXUIElement, _ value: String) {
        if let index = known.firstIndex(where: { CFEqual($0.element, element) }) { known[index].value = value }
    }

    /// Values that changed without a notification: typed fields become inputs (in the order the
    /// user focused them), other elements become changes. Never reads secure fields.
    func sweep(fieldsOnly: Bool) {
        var inputs: [(order: Int, element: AXUIElement, value: String)] = []
        for (index, entry) in known.enumerated() {
            if let current = editing?.element, CFEqual(current, entry.element) { continue }
            let editable = Self.editableRoles.contains(WorkflowAX.role(entry.element))
            if fieldsOnly && !editable { continue }
            let value = textAttribute(entry.element, kAXValueAttribute)
            guard value != entry.value else { continue }
            known[index].value = value
            if editable { inputs.append((focusedAt[CFHash(entry.element)] ?? Int.max, entry.element, value)) }
            else { append(["kind": "change", "target": describe(entry.element), "value": String(value.prefix(500))]) }
        }
        for input in inputs.sorted(by: { $0.order < $1.order }) {
            append(["kind": "input", "target": describe(input.element), "value": input.value])
        }
    }

    func click(at point: CGPoint, button: String, count: Int) {
        guard state == "recording" else { return }
        var found: AXUIElement?
        var row: [String: Any] = ["kind": "click", "button": button, "count": max(count, 1), "point": ["x": point.x, "y": point.y]]
        if AXUIElementCopyElementAtPosition(AXUIElementCreateApplication(pid), Float(point.x), Float(point.y), &found) == .success, let element = found {
            var owner: pid_t = 0
            guard AXUIElementGetPid(element, &owner) == .success, owner == pid else { return }
            let role = WorkflowAX.role(element)
            // Menu selections are recorded from AXMenuItemSelected with their full path.
            if [kAXMenuItemRole, kAXMenuBarItemRole, kAXMenuRole].contains(role) { return }
            if let current = editing?.element, !CFEqual(current, element) { flushEditing() }
            sweep(fieldsOnly: true)
            row["target"] = describe(element)
            if let window = WorkflowAX.window(of: element), let windowFrame = frame(window) {
                row["relativePoint"] = ["x": point.x - windowFrame.minX, "y": point.y - windowFrame.minY]
            }
        } else { flushEditing(); sweep(fieldsOnly: true) }
        append(row)
        // What the click changed elsewhere (labels, check boxes) once the app has reacted.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
            guard let self = self, self.state == "recording" else { return }
            self.sweep(fieldsOnly: false)
        }
    }

    func notification(_ element: AXUIElement, _ name: String) {
        guard state == "recording" else { return }
        let hash = CFHash(element)
        if let last = lastNotification, last.hash == hash, last.name == name, Date().timeIntervalSince(last.at) < 0.05 { return }
        lastNotification = (hash, name, Date())
        switch name {
        case kAXFocusedUIElementChangedNotification:
            if let current = editing?.element, !CFEqual(current, element) { flushEditing() }
            focusedAt[CFHash(element)] = elapsedMs
            append(["kind": "focus", "target": describe(element)])
        case kAXValueChangedNotification:
            let role = WorkflowAX.role(element)
            if [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole, "AXSearchField"].contains(role) {
                if let current = editing?.element, !CFEqual(current, element) { flushEditing() }
                editing = (element, Date())
            } else {
                var row: [String: Any] = ["kind": "change", "target": describe(element)]
                if !secure(element) {
                    let value = textAttribute(element, kAXValueAttribute)
                    // Already reported by a comparison sweep, or unchanged.
                    if let entry = known.first(where: { CFEqual($0.element, element) }), entry.value == value { break }
                    remember(element, value)
                    row["value"] = String(value.prefix(500))
                }
                append(row)
            }
        case kAXSelectedChildrenChangedNotification, kAXSelectedRowsChangedNotification:
            append(["kind": "selection", "target": describe(element)])
        case kAXMenuItemSelectedNotification:
            var path: [String] = []
            var current: AXUIElement? = element
            for _ in 0..<12 {
                guard let item = current else { break }
                let role = WorkflowAX.role(item)
                if [kAXMenuItemRole, kAXMenuBarItemRole].contains(role) {
                    let title = textAttribute(item, kAXTitleAttribute)
                    if !title.isEmpty { path.insert(title, at: 0) }
                }
                if role == kAXMenuBarRole { break }
                current = AXActionSupport.element(attribute(item, kAXParentAttribute))
            }
            flushEditing()
            sweep(fieldsOnly: true)
            if !path.isEmpty { append(["kind": "menu", "path": path]) }
        case kAXWindowCreatedNotification, kAXSheetCreatedNotification:
            append(["kind": "window", "window": WorkflowAX.windowJSON(element)])
            registerTree()
        default: break
        }
    }

    func stop() {
        if let tap = tap { CFMachPortInvalidate(tap) }
        if let source = tapSource { CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes) }
        if let observer = observer { CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes) }
        tap = nil; tapSource = nil; observer = nil
    }
}

private func demonstrationNotification(_ observer: AXObserver, _ element: AXUIElement, _ name: CFString, _ context: UnsafeMutableRawPointer?) {
    guard let context = context else { return }
    Unmanaged<Demonstration>.fromOpaque(context).takeUnretainedValue().notification(element, name as String)
}

enum Demonstrations {
    private static var active: [String: Demonstration] = [:]

    static func handle(_ method: String, _ input: [String: Any], worker: Worker) throws -> [String: Any] {
        switch method {
        case "demonstration_start": return try start(input, worker: worker)
        case "demonstration_poll", "demonstration_stop":
            guard let id = input["demonstrationId"] as? String, let recorder = active[id], recorder.session == worker.sessionID else {
                try fail("demonstration_not_found", "No demonstration with that id in this session")
            }
            if recorder.state == "recording" {
                if worker.feedback.paused { recorder.state = "operator_paused" }
                else if let app = worker.runningApplication(recorder.pid), app.isTerminated { recorder.state = "app_terminated" }
                else if worker.runningApplication(recorder.pid) == nil { recorder.state = "app_terminated" }
                else if let teachId = recorder.teachId, let answer = Teach.answer(teachId, renew: true) {
                    recorder.state = answer == "next" ? "done" : answer == "exit" ? "cancelled" : answer
                }
            }
            if method == "demonstration_poll" {
                // The user's typing pauses: an idle field is final for now (later edits update it).
                if recorder.state == "recording", let editing = recorder.editing, Date().timeIntervalSince(editing.last) > 1.5 { recorder.flushEditing() }
                // An ended demonstration stops observing at once but keeps its events for stop.
                if recorder.state != "recording" {
                    if recorder.state == "cancelled" { recorder.stop() } else { recorder.finish() }
                    if let teachId = recorder.teachId { Teach.close(teachId) }
                }
                return ["demonstrationId": id, "state": recorder.state, "events": recorder.events.count, "elapsedMs": recorder.elapsedMs]
            }
            if recorder.state == "recording" { recorder.state = input["cancel"] as? Bool == true ? "cancelled" : "done" }
            if recorder.state == "cancelled" { recorder.stop() } else { recorder.finish() }
            if let teachId = recorder.teachId { Teach.close(teachId) }
            active.removeValue(forKey: id)
            var result: [String: Any] = ["demonstrationId": id, "state": recorder.state, "app": recorder.app, "elapsedMs": recorder.elapsedMs,
                                         "notes": recorder.notes, "registrations": recorder.registrations]
            // Cancel discards everything the user did.
            result["events"] = recorder.state == "cancelled" ? [] : recorder.events
            return result
        default: try fail("unknown_method", "Unknown demonstration method")
        }
    }

    static func start(_ input: [String: Any], worker: Worker) throws -> [String: Any] {
        try worker.requireAX()
        let app = try worker.resolve(string(input, "app"))
        if active.values.contains(where: { $0.session == worker.sessionID }) {
            try fail("demonstration_active", "A demonstration is already recording in this session")
        }
        let recorder = Demonstration(session: worker.sessionID, app: app, worker: worker)
        try recorder.start()
        let windows = worker.axWindows(app.processIdentifier)
        guard let window = windows.first, let windowFrame = frame(window) else {
            recorder.stop()
            try fail("window_not_found", "The app has no window to demonstrate in")
        }
        var show: [String: Any] = [
            "kind": "demonstration", "highlight": false,
            "anchor": rectJSON(windowFrame), "title": input["title"] as? String ?? "Show me in \(app.localizedName ?? "this app")",
            "explanation": input["explanation"] as? String ?? "Your clicks, field values and menu choices in \(app.localizedName ?? "this app") are being recorded. Keystrokes are not recorded, and password fields are never read. Press Done when you have finished.",
            "nextLabel": "Done", "exitLabel": "Cancel", "timeoutMs": input["timeoutMs"] as? Double ?? 600_000,
        ]
        if let id = TopologyPrivate.windowID(window) { show["windowId"] = id }
        let shown: [String: Any]
        do { shown = try Teach.show(show, worker: worker) } catch { recorder.stop(); throw error }
        recorder.teachId = shown["teachId"] as? String
        active[recorder.id] = recorder
        ensureSweeper()
        return ["demonstrationId": recorder.id, "app": recorder.app, "panel": shown, "registrations": recorder.registrations,
                "sources": ["accessibilityNotifications", "mouseButtonsOnly"], "keystrokesRecorded": false]
    }

    private static var sweeper: Timer?
    /// A demonstration whose driver stopped polling (its overlay lease lapsed) stops observing.
    private static func ensureSweeper() {
        guard sweeper == nil else { return }
        let tick = Timer(timeInterval: 1, repeats: true) { _ in
            for (id, recorder) in active {
                if recorder.state == "recording", let teachId = recorder.teachId, let answer = Teach.answer(teachId, renew: false), answer == "abandoned" || answer == "closed" {
                    recorder.state = "abandoned"; recorder.stop(); recorder.abandonedAt = Date()
                }
                if let at = recorder.abandonedAt, Date().timeIntervalSince(at) > 30 { active.removeValue(forKey: id) }
            }
        }
        RunLoop.main.add(tick, forMode: .common)
        sweeper = tick
    }

    static func sessionEnded(_ session: String) {
        for (id, recorder) in active where recorder.session == session {
            recorder.stop()
            if let teachId = recorder.teachId { Teach.close(teachId) }
            active.removeValue(forKey: id)
        }
    }
    static var status: [String: Any] { ["active": active.count] }
}
