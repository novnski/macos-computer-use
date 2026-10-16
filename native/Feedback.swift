import AppKit

final class CursorPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

final class CursorDrawing: NSView {
    var pressed = false { didSet { needsDisplay = true } }
    var busy = false { didSet { needsDisplay = true } }
    override var isFlipped: Bool { true }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.clear.setFill()
        dirtyRect.fill(using: .copy)
        NSGraphicsContext.saveGraphicsState()
        let shadow = NSShadow()
        shadow.shadowColor = .black.withAlphaComponent(0.35)
        shadow.shadowBlurRadius = 4
        shadow.shadowOffset = NSSize(width: 0, height: 2)
        shadow.set()
        let path = NSBezierPath()
        let scale: CGFloat = pressed ? 0.86 : 1
        // Normalized geometry recovered from AgentCursor.path, with provenance
        // recorded in docs/REVERSE-ENGINEERING.md. Runtime is independent.
        func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: 9 + x * 31 * scale, y: 7 + y * 31 * scale) }
        path.move(to: p(0.00599, 0.15864))
        path.curve(to: p(0.15158, 0.00627), controlPoint1: p(-0.02364, 0.06456), controlPoint2: p(0.06169, -0.02474))
        path.line(to: p(0.87634, 0.25652))
        path.curve(to: p(0.88794, 0.48095), controlPoint1: p(0.97594, 0.29096), controlPoint2: p(0.9834, 0.43547))
        path.line(to: p(0.59343, 0.62108))
        path.line(to: p(0.45955, 0.92925))
        path.curve(to: p(0.2451, 0.91717), controlPoint1: p(0.41611, 1.02925), controlPoint2: p(0.27801, 1.02146))
        path.line(to: p(0.00599, 0.15864))
        path.close()
        (pressed ? NSColor(white: 0.8, alpha: 1) : NSColor.white).setFill()
        path.fill()
        NSColor.black.withAlphaComponent(0.85).setStroke()
        path.lineWidth = 1.4
        path.lineJoinStyle = .round
        path.stroke()
        NSGraphicsContext.restoreGraphicsState()
        if busy {
            NSColor.systemBlue.withAlphaComponent(0.3).setStroke()
            let halo = NSBezierPath(ovalIn: NSRect(x: 2, y: 0, width: 24, height: 24))
            halo.lineWidth = 2
            halo.stroke()
        }
    }
}

/// A menu row with an app icon. Menu item images are not drawn on every macOS release (macOS 27
/// omits them), so rows that identify an app draw their own icon, title and status.
final class MenuRowView: NSView {
    let icon = NSImageView()
    let title = NSTextField(labelWithString: "")
    let subtitle = NSTextField(labelWithString: "")
    private let chevron = NSImageView()
    private let selectable: Bool
    init(height: CGFloat, iconSize: CGFloat, selectable: Bool, submenu: Bool, bold: Bool = false) {
        self.selectable = selectable
        super.init(frame: NSRect(x: 0, y: 0, width: 286, height: height))
        icon.imageScaling = .scaleProportionallyUpOrDown
        title.font = .menuFont(ofSize: 0)
        if bold { title.font = .systemFont(ofSize: NSFont.systemFontSize, weight: .semibold) }
        subtitle.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        for label in [title, subtitle] { label.lineBreakMode = .byTruncatingTail; label.maximumNumberOfLines = 1 }
        chevron.image = NSImage(systemSymbolName: "chevron.right", accessibilityDescription: nil)
        chevron.symbolConfiguration = .init(pointSize: 11, weight: .semibold)
        chevron.isHidden = !submenu
        let text = NSStackView(views: [title, subtitle]); text.orientation = .vertical; text.alignment = .leading; text.spacing = 1
        for view in [icon, text, chevron] { view.translatesAutoresizingMaskIntoConstraints = false; addSubview(view) }
        NSLayoutConstraint.activate([
            icon.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 14), icon.centerYAnchor.constraint(equalTo: centerYAnchor),
            icon.widthAnchor.constraint(equalToConstant: iconSize), icon.heightAnchor.constraint(equalToConstant: iconSize),
            text.leadingAnchor.constraint(equalTo: icon.trailingAnchor, constant: 9), text.centerYAnchor.constraint(equalTo: centerYAnchor),
            text.trailingAnchor.constraint(lessThanOrEqualTo: chevron.leadingAnchor, constant: -8),
            chevron.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -16), chevron.centerYAnchor.constraint(equalTo: centerYAnchor),
            widthAnchor.constraint(greaterThanOrEqualToConstant: 286), heightAnchor.constraint(equalToConstant: height),
        ])
    }
    required init?(coder: NSCoder) { nil }
    private var highlighted: Bool { selectable && enclosingMenuItem?.isHighlighted == true }
    override func viewWillDraw() {
        super.viewWillDraw()
        let enabled = enclosingMenuItem?.isEnabled ?? true
        title.textColor = highlighted ? .selectedMenuItemTextColor : enabled || !selectable ? .labelColor : .disabledControlTextColor
        subtitle.textColor = highlighted ? .selectedMenuItemTextColor.withAlphaComponent(0.85) : .secondaryLabelColor
        chevron.contentTintColor = highlighted ? .selectedMenuItemTextColor : .secondaryLabelColor
        icon.alphaValue = enabled || !selectable ? 1 : 0.45
    }
    override func draw(_ dirtyRect: NSRect) {
        guard highlighted else { return }
        NSColor.selectedContentBackgroundColor.setFill()
        NSBezierPath(roundedRect: bounds.insetBy(dx: 5, dy: 0.5), xRadius: 5, yRadius: 5).fill()
    }
}

/// An app or browser that computer use acted on during a running task. Rows are keyed by bundle ID
/// (pid without one, display name when the app cannot be identified), so several sessions using the
/// same app share one row and one "Stop using" action.
struct FeedbackTarget {
    let key: String
    var name: String
    var bundleId: String?
    var pid: pid_t?
    /// Every process seen for this bundle (two Chrome instances share one row and one stop).
    var pids: Set<pid_t> = []
    var bundleURL: URL?
    /// "browser" once any browser activity reported this target; native reads never demote it.
    var kind: String
    var operation = "idle"
    /// Session → browser task IDs reported for this target (empty for native apps).
    var sessions: [String: Set<String>] = [:]
    func json(busy: Bool) -> [String: Any] {
        var row: [String: Any] = ["key": key, "name": name, "kind": kind, "operation": operation, "busy": busy, "sessions": Array(sessions.keys).sorted(), "taskIds": Array(sessions.values.joined()).sorted()]
        if let bundleId = bundleId { row["bundleId"] = bundleId }
        if let pid = pid { row["pid"] = Int(pid) }
        row["pids"] = pids.map { Int($0) }.sorted()
        return row
    }
}

final class Feedback: NSObject, NSMenuItemValidation, NSMenuDelegate {
    /// The process's feedback, for setup to avoid restarting while tasks are active.
    private(set) static weak var current: Feedback?
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let panel = CursorPanel(contentRect: NSRect(x: 0, y: 0, width: 54, height: 54), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    private let drawing = CursorDrawing(frame: NSRect(x: 0, y: 0, width: 54, height: 54))
    private let header = NSMenuItem(title: "macOS Computer Use", action: nil, keyEquivalent: "")
    private let headerView = MenuRowView(height: 48, iconSize: 30, selectable: false, submenu: false, bold: true)
    // e2e/browser.ts presses these exact titles through Accessibility.
    private let pauseItem = NSMenuItem(title: "Pause computer use", action: #selector(togglePause), keyEquivalent: "")
    private let stopItem = NSMenuItem(title: "Stop all computer use", action: #selector(stopSession), keyEquivalent: "")
    private var dynamicItems: [NSMenuItem] = []
    private var renderedStructure: [String] = []
    private var menuOpen = false
    private var liveTimer: Timer?
    private var terminationObserver: NSObjectProtocol?
    private var fadeTimer: Timer?
    private var position: CGPoint?
    private(set) var paused = false
    private var stoppedAll = false
    private(set) var activeApp = ""
    private(set) var operation = "idle"
    private var recent: [String] = []
    private var activeSessions: [String: String] = [:]
    private var stopHandlers: [String: () -> Void] = [:]
    private var targetStopHandlers: [String: (pid_t?) -> Void] = [:]
    private var targets: [String: FeedbackTarget] = [:]
    private var order: [String] = []
    /// Targets the user stopped from the menu, blocked only for the sessions running at that moment.
    private var stopped: [String: FeedbackTarget] = [:]
    /// In-flight actions as (session, target key), innermost last. Requests from other clients can
    /// run inside an action's nested run loop, so begin/finish nest strictly.
    private var frames: [(session: String, key: String)] = []

    override init() {
        super.init()
        Feedback.current = self
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.ignoresMouseEvents = true
        panel.hidesOnDeactivate = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        panel.contentView = drawing
        panel.level = .normal
        // A Space change (for example into a full-screen video) must not carry the cursor along.
        NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.activeSpaceDidChangeNotification, object: nil, queue: .main) { [weak self] _ in
            self?.hideCursor()
        }
        let menu = NSMenu()
        menu.autoenablesItems = true
        menu.delegate = self
        header.isEnabled = false
        headerView.icon.image = NSWorkspace.shared.icon(forFile: Bundle.main.bundlePath)
        headerView.title.stringValue = "macOS Computer Use"
        header.view = headerView
        menu.addItem(header)
        menu.addItem(.separator())
        pauseItem.target = self
        pauseItem.image = symbol("pause.fill")
        menu.addItem(pauseItem)
        stopItem.target = self
        stopItem.image = symbol("stop.fill")
        if #available(macOS 14.4, *) { stopItem.subtitle = "Ends every task and pauses until you resume" }
        menu.addItem(stopItem)
        menu.addItem(.separator())
        let setup = NSMenuItem(title: "Permissions and setup…", action: #selector(PermissionSetup.show), keyEquivalent: "")
        setup.target = PermissionSetup.shared
        setup.image = symbol("checklist")
        menu.addItem(setup)
        menu.addItem(ForegroundPolicy.shared.makeMenuItem())
        menu.addItem(ConsentApps.shared.makeMenuItem())
        item.menu = menu
        item.button?.setAccessibilityTitle("macOS Computer Use")
        item.isVisible = false
        terminationObserver = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didTerminateApplicationNotification, object: nil, queue: .main) { [weak self] note in
            guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
            self?.targetExited(app)
        }
        updateVisibility()
    }
    private func symbol(_ name: String) -> NSImage? {
        let image = NSImage(systemSymbolName: name, accessibilityDescription: nil)
        image?.isTemplate = true
        return image
    }

    // MARK: Target identity

    private func identify(_ name: String, pid: pid_t?, kind: String) -> FeedbackTarget {
        var app = pid.flatMap { pid in NSRunningApplication(processIdentifier: pid) ?? NSWorkspace.shared.runningApplications.first { $0.processIdentifier == pid } }
        if app == nil, pid == nil {
            let running = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }
            let exact = running.filter { $0.localizedName == name }
            // The browser bridge reports "Chrome"; the app is "Google Chrome".
            let suffix = running.filter { $0.localizedName?.hasSuffix(" \(name)") == true }
            app = exact.count == 1 ? exact[0] : exact.isEmpty && suffix.count == 1 ? suffix[0] : nil
        }
        let bundleId = app?.bundleIdentifier
        let key = bundleId ?? pid.map { "pid:\($0)" } ?? "name:\(name)"
        let resolved = app?.processIdentifier ?? pid
        return FeedbackTarget(key: key, name: app?.localizedName ?? name, bundleId: bundleId, pid: resolved, pids: resolved.map { [$0] } ?? [], bundleURL: app?.bundleURL, kind: kind)
    }
    private func targetExited(_ app: NSRunningApplication) {
        let affected = targets.filter { $0.value.pids.contains(app.processIdentifier) }.map(\.key)
        guard !affected.isEmpty else { return }
        for key in affected {
            guard var target = targets[key] else { continue }
            target.pids.remove(app.processIdentifier)
            if target.pid == app.processIdentifier { target.pid = target.pids.first }
            targets[key] = target.pids.isEmpty ? nil : target
        }
        order.removeAll { !targets.keys.contains($0) }
        syncMenu()
    }

    // MARK: Controls

    /// The menu-bar item is shown only while computer use is active (as in the reference app, which
    /// creates its status item hidden): for the whole task, from its first action until it ends
    /// (turn_ended, client exit or Stop), and while paused.
    private func updateVisibility() {
        item.isVisible = paused || drawing.busy || !activeSessions.isEmpty
        let image = NSImage(systemSymbolName: paused ? "pause.circle" : "cursorarrow.rays", accessibilityDescription: paused ? "macOS Computer Use paused" : "macOS Computer Use active")
        image?.isTemplate = true
        item.button?.image = image
        item.button?.appearsDisabled = paused
        item.button?.toolTip = "macOS Computer Use — \(headerStatus())"
    }
    @objc private func togglePause() {
        paused.toggle()
        if !paused { stoppedAll = false }
        if paused { hideCursor(); for handler in stopHandlers.values { handler() } }
        updateVisibility(); syncMenu()
    }
    /// Stops every running task: input pauses until the user resumes, and the agent must start a new
    /// task (its sessions end) instead of continuing where it was.
    @objc private func stopSession() {
        paused = true; stoppedAll = true; hideCursor()
        for handler in stopHandlers.values { handler() }
        activeSessions.removeAll(); activeApp = ""; drawing.busy = false; operation = "idle"
        targets.removeAll(); order.removeAll(); stopped.removeAll(); frames.removeAll()
        updateVisibility(); syncMenu()
    }
    @objc private func stopUsing(_ sender: NSMenuItem) {
        if let key = sender.representedObject as? String { stopTarget(key) }
    }
    /// Stops one app: every session running now is refused that app (in-flight and later actions)
    /// until its task ends. Other apps and sessions continue. Window captures for the app end; an
    /// affected session's other captures restart on its next screenshot when it has no
    /// target-specific handler.
    func stopTarget(_ key: String) {
        guard let target = targets.removeValue(forKey: key) else { return }
        order.removeAll { $0 == key }
        var entry = stopped[key] ?? target
        entry.name = target.name; entry.pid = target.pid ?? entry.pid; entry.pids.formUnion(target.pids)
        if target.kind == "browser" { entry.kind = "browser" }
        for session in Set(activeSessions.keys).union(target.sessions.keys) {
            entry.sessions[session, default: []].formUnion(target.sessions[session] ?? [])
        }
        if entry.sessions.isEmpty { stopped.removeValue(forKey: key) } else { stopped[key] = entry }
        // Every process of the row: older browser processes' captures must not stay behind.
        let pids: [pid_t?] = target.pids.isEmpty ? [target.pid] : target.pids.sorted().map { $0 }
        for session in target.sessions.keys {
            if let handler = targetStopHandlers[session] { for pid in pids { handler(pid) } } else { stopHandlers[session]?() }
        }
        if frames.last?.key == key || frames.isEmpty { hideCursor() }
        updateVisibility(); syncMenu()
    }
    func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
        if menuItem === stopItem { return !activeSessions.isEmpty || !targets.isEmpty }
        if menuItem.action == #selector(stopUsing(_:)) { return (menuItem.representedObject as? String).map { targets[$0] != nil } ?? false }
        return true
    }
    func registerStop(_ session: String, handler: @escaping () -> Void) { stopHandlers[session] = handler }
    func unregisterStop(_ session: String) { stopHandlers.removeValue(forKey: session); targetStopHandlers.removeValue(forKey: session) }
    /// Optional: stop only the stopped app's captures (called with its pid) instead of the session's.
    func registerTargetStop(_ session: String, handler: @escaping (pid_t?) -> Void) { targetStopHandlers[session] = handler }
    func captureStoppedByUser() { stopSession() }

    // MARK: Action lifecycle

    private func checkPaused() throws {
        if paused { throw Failure(code: "operator_paused", message: "Computer use was paused from the menu bar. The user can resume it there.") }
    }
    private func stoppedFailure(_ name: String) -> Failure {
        Failure(code: "app_stopped_by_user", message: "The user stopped computer use in \(name) from the menu bar. Do not retry it in this task; ask the user before using it again.")
    }
    /// Refuses input while paused, and while the innermost in-flight action targets an app the user
    /// stopped for that action's session.
    func check() throws {
        try checkPaused()
        if let frame = frames.last, let entry = stopped[frame.key], entry.sessions[frame.session] != nil { throw stoppedFailure(entry.name) }
    }
    func begin(app: String, operation: String, session: String = "default", pid: pid_t? = nil, taskId: String? = nil) throws {
        try checkPaused()
        let identity = identify(app, pid: pid, kind: operation == "browser" ? "browser" : "app")
        if stopped[identity.key]?.sessions[session] != nil {
            if let taskId = taskId { stopped[identity.key]?.sessions[session]?.insert(taskId) }
            throw stoppedFailure(identity.name)
        }
        fadeTimer?.invalidate()
        activeApp = app
        activeSessions[session] = app
        var target = targets[identity.key] ?? identity
        target.operation = operation
        target.pid = identity.pid ?? target.pid
        target.pids.formUnion(identity.pids)
        if identity.kind == "browser" { target.kind = "browser" }
        if target.bundleURL == nil { target.bundleURL = identity.bundleURL }
        target.sessions[session, default: []].formUnion(taskId.map { [$0] } ?? [])
        targets[identity.key] = target
        FocusGuard.shared.noteTarget(pids: target.pids.union(target.pid.map { [$0] } ?? []), bundleId: target.bundleId, name: target.name, session: session, operation: operation, feedback: self)
        if !order.contains(identity.key) { order.append(identity.key) }
        frames.append((session, identity.key))
        self.operation = operation
        drawing.busy = true
        if recent.last != app { recent.append(app); recent = Array(recent.suffix(8)) }
        updateVisibility(); syncMenu()
    }
    func move(to point: CGPoint, above windowId: Int?, pressed: Bool = false) throws {
        try check()
        fadeTimer?.invalidate()
        // The panel joins every Space, so it is drawn only above a target window the user can see
        // right now. A target on another Space (for example behind the user's full-screen video) or
        // without a known window gets no cursor instead of one drawn over whatever the user watches.
        guard let windowId = windowId, Feedback.isOnScreen(windowId) else {
            hideCursor()
            position = point
            return
        }
        let start = position ?? point
        let top = NSScreen.screens.first?.frame.maxY ?? 0
        drawing.pressed = pressed
        panel.alphaValue = 1
        panel.order(.above, relativeTo: windowId)
        for step in 1...12 {
            try check()
            let t = Double(step) / 12
            let eased = t * t * (3 - 2 * t)
            let location = CGPoint(x: start.x + (point.x - start.x) * eased, y: start.y + (point.y - start.y) * eased)
            panel.setFrameOrigin(CGPoint(x: location.x - 9, y: top - location.y - 47))
            RunLoop.current.run(until: Date().addingTimeInterval(0.008))
        }
        position = point
    }
    func press() throws {
        try check()
        drawing.pressed = true
        RunLoop.current.run(until: Date().addingTimeInterval(0.08))
        drawing.pressed = false
    }
    func finish() {
        if !frames.isEmpty { frames.removeLast() }
        settle()
    }
    private func settle() {
        drawing.busy = !frames.isEmpty
        operation = frames.last.flatMap { targets[$0.key]?.operation } ?? (activeApp.isEmpty ? "idle" : "waiting")
        fadeTimer?.invalidate()
        fadeTimer = Timer.scheduledTimer(withTimeInterval: 2.5, repeats: false) { [weak self] _ in self?.hideCursor() }
        updateVisibility(); syncMenu()
    }
    func hideCursor() { panel.orderOut(nil); fadeTimer?.invalidate() }
    static func isOnScreen(_ windowId: Int) -> Bool {
        let rows = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(windowId)) as? [[String: Any]]
        return rows?.first?[kCGWindowIsOnscreen as String] as? Bool ?? false
    }
    func endTurn(session: String = "default") {
        activeSessions.removeValue(forKey: session)
        frames.removeAll { $0.session == session }
        for key in Array(targets.keys) {
            targets[key]?.sessions.removeValue(forKey: session)
            if targets[key]?.sessions.isEmpty == true { targets.removeValue(forKey: key) }
        }
        order.removeAll { targets[$0] == nil }
        for key in Array(stopped.keys) {
            stopped[key]?.sessions.removeValue(forKey: session)
            if stopped[key]?.sessions.isEmpty == true { stopped.removeValue(forKey: key) }
        }
        // The cursor is shared; keep it for other clients that are still working.
        if activeSessions.isEmpty { hideCursor() }
        activeApp = activeSessions.values.first ?? ""
        if activeSessions.isEmpty { drawing.busy = false; operation = "idle"; updateVisibility(); syncMenu() } else { settle() }
    }
    var hasActiveTasks: Bool { !activeSessions.isEmpty }

    // MARK: Menu

    private static let targetRow = 1, stoppedRow = 2
    private static let verbs = ["observing": "Looking", "click": "Clicking", "secondary_action": "Using a control", "set_value": "Entering a value", "select_text": "Selecting text", "type_text": "Typing", "paste": "Pasting", "press_key": "Pressing keys", "scroll": "Scrolling", "drag": "Dragging", "browser": "Opening a tab"]
    private func busy(_ key: String) -> Bool { frames.contains { $0.key == key } }
    private func headerStatus() -> String {
        if stoppedAll && paused { return "Stopped · resume to allow new tasks" }
        if paused { return "Paused · no input until you resume" }
        if let frame = frames.last, let target = targets[frame.key] { return "Working in \(target.name)" }
        if !activeSessions.isEmpty { return activeSessions.count == 1 ? "1 task active" : "\(activeSessions.count) tasks active" }
        return "Idle"
    }
    private func tasks(_ count: Int) -> String { count == 1 ? "1 task" : "\(count) tasks" }
    private func rowStatus(_ target: FeedbackTarget) -> String {
        let activity = paused ? "Paused" : busy(target.key) ? "\(Feedback.verbs[target.operation] ?? "Working")…" : "Idle"
        return "\(activity) · \(tasks(target.sessions.count))"
    }
    private func icon(_ target: FeedbackTarget, size: CGFloat) -> NSImage? {
        let image: NSImage?
        if let url = target.bundleURL { image = NSWorkspace.shared.icon(forFile: url.path).copy() as? NSImage }
        else { image = NSImage(systemSymbolName: target.kind == "browser" ? "globe" : "app.dashed", accessibilityDescription: nil) }
        image?.size = NSSize(width: size, height: size)
        return image
    }
    private func text(_ item: NSMenuItem, _ title: String, _ subtitle: String) {
        if #available(macOS 14.4, *) { item.title = title; item.subtitle = subtitle }
        else { item.title = "\(title) — \(subtitle)" }
    }
    private func row(_ target: FeedbackTarget) -> NSMenuItem {
        let row = NSMenuItem(title: target.name, action: nil, keyEquivalent: "")
        let view = MenuRowView(height: 40, iconSize: 24, selectable: true, submenu: true)
        view.icon.image = icon(target, size: 24)
        view.title.stringValue = target.name
        row.view = view
        row.representedObject = target.key
        row.tag = Feedback.targetRow
        let submenu = NSMenu()
        submenu.autoenablesItems = true
        let detail = NSMenuItem(title: "", action: nil, keyEquivalent: "")
        detail.isEnabled = false
        submenu.addItem(detail)
        submenu.addItem(.separator())
        let stop = NSMenuItem(title: "Stop using \(target.name)", action: #selector(stopUsing(_:)), keyEquivalent: "")
        stop.target = self
        stop.representedObject = target.key
        stop.image = symbol("xmark.circle")
        submenu.addItem(stop)
        row.submenu = submenu
        return row
    }
    /// Rebuilds the target rows when the set of rows changes and updates text in place otherwise, so
    /// the open menu stays live without closing an open submenu.
    private func syncMenu() {
        guard let menu = item.menu else { return }
        let structure = order.map { "t:\($0)" } + stopped.keys.sorted().map { "s:\($0)" }
        if structure != renderedStructure {
            for old in dynamicItems { menu.removeItem(old) }
            var items: [NSMenuItem] = []
            if !order.isEmpty {
                items.append(NSMenuItem.sectionHeader(title: "In use"))
                items += order.compactMap { targets[$0] }.map(row)
            }
            if !stopped.isEmpty {
                items.append(NSMenuItem.sectionHeader(title: "Stopped by you"))
                for entry in stopped.keys.sorted().compactMap({ stopped[$0] }) {
                    let row = NSMenuItem(title: entry.name, action: nil, keyEquivalent: "")
                    let view = MenuRowView(height: 40, iconSize: 24, selectable: false, submenu: false)
                    view.icon.image = icon(entry, size: 24)
                    view.icon.alphaValue = 0.45
                    view.title.stringValue = entry.name
                    view.title.textColor = .secondaryLabelColor
                    row.view = view
                    row.representedObject = entry.key
                    row.tag = Feedback.stoppedRow
                    row.isEnabled = false
                    items.append(row)
                }
            }
            if !items.isEmpty { items.append(.separator()) }
            for (offset, entry) in items.enumerated() { menu.insertItem(entry, at: 2 + offset) }
            dynamicItems = items
            renderedStructure = structure
        }
        text(header, "macOS Computer Use", headerStatus())
        headerView.subtitle.stringValue = headerStatus()
        pauseItem.title = paused ? "Resume computer use" : "Pause computer use"
        pauseItem.image = symbol(paused ? "play.fill" : "pause.fill")
        for entry in dynamicItems {
            guard let key = entry.representedObject as? String else { continue }
            let view = entry.view as? MenuRowView
            // The view draws the status; the item title stays the app name for Accessibility.
            if entry.tag == Feedback.targetRow, let target = targets[key] {
                entry.title = target.name
                entry.toolTip = rowStatus(target)
                view?.subtitle.stringValue = rowStatus(target)
                entry.submenu?.items.first?.title = rowStatus(target)
            } else if entry.tag == Feedback.stoppedRow, let target = stopped[key] {
                let status = target.sessions.count == 1 ? "Stopped for its running task" : "Stopped for \(target.sessions.count) running tasks"
                entry.title = target.name
                entry.toolTip = status
                view?.subtitle.stringValue = status
            }
            view?.needsDisplay = true
        }
    }
    func menuWillOpen(_ menu: NSMenu) {
        guard menu === item.menu else { return }
        menuOpen = true
        syncMenu()
        liveTimer?.invalidate()
        let timer = Timer(timeInterval: 0.5, repeats: true) { [weak self] _ in self?.syncMenu() }
        RunLoop.main.add(timer, forMode: .common)
        liveTimer = timer
    }
    func menuDidClose(_ menu: NSMenu) {
        guard menu === item.menu else { return }
        menuOpen = false
        liveTimer?.invalidate(); liveTimer = nil
    }
    private func menuJSON(_ menu: NSMenu) -> [[String: Any]] {
        menu.items.map { entry in
            var row: [String: Any] = ["title": entry.title, "enabled": entry.isSeparatorItem ? false : entry.target === self && entry.action != nil ? validateMenuItem(entry) : entry.isEnabled]
            if entry.isSeparatorItem { row["separator"] = true }
            if entry.isSectionHeader { row["sectionHeader"] = true }
            if #available(macOS 14.4, *), let subtitle = entry.subtitle { row["subtitle"] = subtitle }
            if entry.image != nil { row["hasImage"] = true }
            if let submenu = entry.submenu { row["submenu"] = menuJSON(submenu) }
            return row
        }
    }
    func state() -> [String: Any] {
        syncMenu()
        return ["paused": paused, "activeApp": activeApp, "activeApps": Array(Set(activeSessions.values)), "activeSessions": activeSessions.count, "operation": operation, "cursorVisible": panel.isVisible, "cursorWindowId": panel.windowNumber, "statusItemVisible": item.isVisible, "recentApps": recent, "realPointerWarping": false,
                "targets": order.compactMap { targets[$0]?.json(busy: busy($0)) }, "stoppedTargets": stopped.keys.sorted().compactMap { stopped[$0]?.json(busy: false) }, "menu": item.menu.map(menuJSON) ?? []]
    }
    deinit {
        if let observer = terminationObserver { NSWorkspace.shared.notificationCenter.removeObserver(observer) }
        NSStatusBar.system.removeStatusItem(item)
    }
}
