import AppKit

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
    /// Session → its first action in this app, for the menu's durations.
    var started: [String: Date] = [:]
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
    /// One agent cursor per session (native/AgentCursors.swift).
    private let cursors = AgentCursors()
    // Design 6C (docs/features/interface.md). The header row only shows the state; every command is a
    // standard item, because Accessibility, VoiceOver and the keyboard press a view-based item without
    // running its action. Suites press these exact titles.
    private let headerView = MenuHeaderView()
    private let headerItem = NSMenuItem(title: "Computer Use", action: nil, keyEquivalent: "")
    private let pauseItem = NSMenuItem(title: "Pause computer use", action: #selector(togglePause), keyEquivalent: "")
    private let stopItem = NSMenuItem(title: "Stop all computer use", action: #selector(stopSession), keyEquivalent: ".")
    private let permissionItem = NSMenuItem(title: "Permissions and setup…", action: #selector(PermissionSetup.show), keyEquivalent: "")
    private var shownGlyph: MenuBarGlyph.State?
    private var statusPending = false
    /// Sessions in the order they started, and when (the menu's durations).
    private var sessionOrder: [String] = []
    private var sessionStarted: [String: Date] = [:]
    /// Session → app keys that already played the "started" sound in its current task.
    private var soundAnnounced: [String: Set<String>] = [:]
    private var dynamicItems: [NSMenuItem] = []
    private var renderedStructure: [String] = []
    private var menuOpen = false
    private var liveTimer: Timer?
    private var terminationObserver: NSObjectProtocol?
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
        cursors.state = { [unowned self] in (Set(self.frames.map(\.session)), Set(self.activeSessions.keys)) }
        // A Space change (for example into a full-screen video) must not carry the cursor along.
        NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.activeSpaceDidChangeNotification, object: nil, queue: .main) { [weak self] _ in
            self?.hideCursor()
        }
        let menu = NSMenu()
        menu.autoenablesItems = true
        menu.delegate = self
        headerItem.view = headerView
        menu.addItem(headerItem)
        pauseItem.target = self
        pauseItem.image = symbol("pause.fill")
        menu.addItem(pauseItem)
        menu.addItem(.separator())
        stopItem.target = self
        stopItem.keyEquivalentModifierMask = [.control, .option, .command]
        stopItem.image = symbol("stop.circle.fill")
        stopItem.toolTip = "Ends every task and pauses until you resume"
        menu.addItem(stopItem)
        menu.addItem(.separator())
        for entry in TimelineWindow.shared.makeMenuItems() { menu.addItem(entry) }
        menu.addItem(SettingsWindow.shared.makeMenuItem())
        menu.addItem(ConsentApps.shared.makeMenuItem())
        menu.addItem(.separator())
        permissionItem.target = PermissionSetup.shared
        menu.addItem(permissionItem)
        item.menu = menu
        item.button?.setAccessibilityTitle("macOS Computer Use")
        item.isVisible = false
        terminationObserver = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didTerminateApplicationNotification, object: nil, queue: .main) { [weak self] note in
            guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
            self?.targetExited(app)
        }
        NotificationCenter.default.addObserver(forName: UserSettings.changed, object: nil, queue: .main) { [weak self] _ in self?.updateVisibility() }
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
    /// Settings can keep the icon shown while idle. Only a change of state touches the status item.
    private func updateVisibility() {
        let active = !frames.isEmpty || !activeSessions.isEmpty
        // Visibility stays immediate: the action path reads it (StatusItemProbe's fallback cursor).
        let visible = paused || active || UserSettings.shared.values.menuBarAlways
        if item.isVisible != visible { item.isVisible = visible }
        KeepAwake.shared.update(active: !paused && !activeSessions.isEmpty, inFlight: !frames.isEmpty)
        if !cursors.cursors.isEmpty { cursors.refresh(busy: Set(frames.map(\.session)), active: Set(activeSessions.keys)) }
        // The glyph and tooltip change once after the reply (requests run on the main queue):
        // an action's begin and finish then leave them as they were, at no cost on its path.
        guard !statusPending else { return }
        statusPending = true
        DispatchQueue.main.async { [weak self] in self?.applyStatus() }
    }
    private func applyStatus() {
        statusPending = false
        let active = !frames.isEmpty || !activeSessions.isEmpty
        let glyph: MenuBarGlyph.State = paused ? .paused : active ? .active : .idle
        if glyph != shownGlyph {
            shownGlyph = glyph
            item.button?.image = MenuBarGlyph.image(glyph)
            item.button?.toolTip = "macOS Computer Use — \(headerStatus())"
        }
    }
    @objc private func togglePause() {
        paused.toggle()
        if !paused { stoppedAll = false } else { InterfaceSounds.shared.play("stopped") }
        if paused { hideCursor(); for handler in stopHandlers.values { handler() } }
        updateVisibility(); syncMenu()
    }
    /// Stops every running task: input pauses until the user resumes, and the agent must start a new
    /// task (its sessions end) instead of continuing where it was.
    @objc private func stopSession() {
        if !paused { InterfaceSounds.shared.play("stopped") }
        paused = true; stoppedAll = true; hideCursor()
        for handler in stopHandlers.values { handler() }
        for session in Array(cursors.cursors.keys) { cursors.remove(session: session) }
        Presence.shared.stopped()
        activeSessions.removeAll(); activeApp = ""; operation = "idle"
        sessionOrder.removeAll(); sessionStarted.removeAll(); soundAnnounced.removeAll()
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
        cursors.hide(pids: target.pids.union(target.pid.map { [$0] } ?? []))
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
        activeApp = app
        activeSessions[session] = app
        if sessionStarted[session] == nil { sessionStarted[session] = Date(); sessionOrder.append(session) }
        var target = targets[identity.key] ?? identity
        if target.started[session] == nil { target.started[session] = Date() }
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
        if recent.last != app { recent.append(app); recent = Array(recent.suffix(8)) }
        updateVisibility(); syncMenu()
        Presence.shared.began(session: session, key: identity.key, name: target.name, pid: target.pid)
        if target.pid != nil, soundAnnounced[session, default: []].insert(identity.key).inserted { InterfaceSounds.shared.play("started") }
    }
    /// Moves the acting session's cursor (the innermost frame's session) above its target window.
    func move(to point: CGPoint, above windowId: Int?, pressed: Bool = false) throws {
        try check()
        let session = frames.last?.session ?? "default"
        let target = frames.last.flatMap { targets[$0.key] }
        // Settings > Appearance > Label: the client, the client and app, or nothing.
        let client = String(SessionClients.shared.display(session).prefix(24))
        let label: String
        switch UserSettings.shared.values.cursorLabel {
        case "none": label = ""
        case "client_app": label = target.map { "\(client) · \(String($0.name.prefix(20)))" } ?? client
        default: label = client
        }
        try cursors.move(session: session, label: label, to: point, above: windowId, pid: target?.pid, pressed: pressed) { try self.check() }
    }
    func press() throws {
        try cursors.press(session: frames.last?.session ?? "default") { try self.check() }
    }
    func finish() {
        if !frames.isEmpty { frames.removeLast() }
        settle()
    }
    /// Frames still open (begin without finish); a request an exception unwound drops its own.
    var depth: Int { frames.count }
    func unwind(to depth: Int) {
        guard frames.count > depth else { return }
        frames.removeLast(frames.count - depth)
        settle()
    }
    private func settle() {
        operation = frames.last.flatMap { targets[$0.key]?.operation } ?? (activeApp.isEmpty ? "idle" : "waiting")
        // Between actions an active session's cursor stays above its target with the thinking motion,
        // until its task ends or it idles (AgentCursors.idleLimit).
        updateVisibility(); syncMenu()
    }
    func hideCursor() { cursors.hideAll() }
    static func isOnScreen(_ windowId: Int) -> Bool {
        let rows = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(windowId)) as? [[String: Any]]
        return rows?.first?[kCGWindowIsOnscreen as String] as? Bool ?? false
    }
    func endTurn(session: String = "default") {
        if soundAnnounced.removeValue(forKey: session)?.isEmpty == false { InterfaceSounds.shared.play("finished") }
        sessionStarted.removeValue(forKey: session)
        sessionOrder.removeAll { $0 == session }
        activeSessions.removeValue(forKey: session)
        frames.removeAll { $0.session == session }
        for key in Array(targets.keys) {
            targets[key]?.sessions.removeValue(forKey: session)
            targets[key]?.started.removeValue(forKey: session)
            if targets[key]?.sessions.isEmpty == true { targets.removeValue(forKey: key) }
        }
        order.removeAll { targets[$0] == nil }
        for key in Array(stopped.keys) {
            stopped[key]?.sessions.removeValue(forKey: session)
            if stopped[key]?.sessions.isEmpty == true { stopped.removeValue(forKey: key) }
        }
        // Only this session's cursor goes; other clients' cursors stay while they work.
        // The completion notice first: it takes the session's cursor color.
        Presence.shared.ended(session: session)
        cursors.remove(session: session)
        KeepAwake.shared.sessionEnded(session)
        activeApp = activeSessions.values.first ?? ""
        if activeSessions.isEmpty { operation = "idle"; updateVisibility(); syncMenu() } else { settle() }
    }
    var hasActiveTasks: Bool { !activeSessions.isEmpty }
    func hasActiveTask(_ session: String) -> Bool { activeSessions[session] != nil }
    var hasFramesInFlight: Bool { !frames.isEmpty }
    /// The window the session's cursor is drawn above, when it belongs to pid (timeline thumbnails).
    func cursorTarget(session: String, pid: pid_t) -> Int? { cursors.target(session: session, pid: pid) }
    /// The session's cursor color (assigned now if the session has not moved its cursor yet).
    func cursorColor(session: String) -> NSColor { cursors.cursor(session).drawing.color }

    // MARK: Menu

    private static let targetRow = 1, stoppedRow = 2, agentRow = 3
    private static let verbs = ["observing": "Looking", "click": "Clicking", "secondary_action": "Using a control", "set_value": "Entering a value", "select_text": "Selecting text", "type_text": "Typing", "paste": "Pasting", "press_key": "Pressing keys", "scroll": "Scrolling", "drag": "Dragging", "browser": "Opening a tab"]
    private func busy(_ key: String) -> Bool { frames.contains { $0.key == key } }
    /// AutomationPrompt.shown changed: refresh an open menu.
    func automationPromptsChanged() { syncMenu() }
    private func headerStatus() -> String {
        if stoppedAll && paused { return "Stopped · resume to allow new tasks" }
        if paused { return "Paused · no input until you resume" }
        if let prompt = AutomationPrompt.shown.first { return "Waiting for you · answer the macOS prompt about \(prompt.targetName)" }
        if let frame = frames.last, let target = targets[frame.key] { return "Working in \(target.name)" }
        if !activeSessions.isEmpty { return activeSessions.count == 1 ? "1 agent working" : "\(activeSessions.count) agents working" }
        return "No agents working"
    }
    private static func elapsed(_ since: Date?) -> String {
        guard let since = since else { return "" }
        let minutes = Int(Date().timeIntervalSince(since) / 60)
        if minutes < 1 { return "under a minute" }
        return minutes < 60 ? "\(minutes) min" : "\(minutes / 60) h \(minutes % 60) min"
    }
    private func rowStatus(_ target: FeedbackTarget, session: String?) -> String {
        let activity = paused ? "Paused" : busy(target.key) ? "\(Feedback.verbs[target.operation] ?? "Working")…" : "Idle"
        guard let session = session, let started = target.started[session] else { return activity }
        return "\(activity) · \(Feedback.elapsed(started))"
    }
    private func icon(_ target: FeedbackTarget, size: CGFloat) -> NSImage? {
        let image: NSImage?
        if let url = target.bundleURL { image = NSWorkspace.shared.icon(forFile: url.path).copy() as? NSImage }
        else { image = NSImage(systemSymbolName: target.kind == "browser" ? "globe" : "app.dashed", accessibilityDescription: nil) }
        image?.size = NSSize(width: size, height: size)
        return image
    }
    /// One app under an agent. Its submenu holds "Stop using <App>", which stops the app for every
    /// task running now (the app row of each agent using it acts the same).
    private func row(_ target: FeedbackTarget, session: String) -> NSMenuItem {
        let row = NSMenuItem(title: target.name, action: nil, keyEquivalent: "")
        let view = MenuRowView(height: 34, iconSize: 20, selectable: true, submenu: true)
        view.icon.image = icon(target, size: 20)
        view.title.stringValue = target.name
        row.view = view
        row.representedObject = target.key
        row.identifier = NSUserInterfaceItemIdentifier(session)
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
    private var liveSessions: [String] { sessionOrder.filter { activeSessions[$0] != nil } }
    /// Builds the agent rows only while the menu is open (or when a caller reads it): no menu work
    /// on an action's path. Rebuilds rows when the set changes and updates text in place otherwise,
    /// so the open menu stays live without closing an open submenu.
    private func syncMenu(force: Bool = false) {
        guard menuOpen || force, let menu = item.menu else { return }
        let sessions = liveSessions
        var structure = sessions.flatMap { session in ["a:\(session)"] + order.filter { targets[$0]?.sessions[session] != nil }.map { "t:\(session):\($0)" } }
        structure += stopped.keys.sorted().map { "s:\($0)" }
        structure += AutomationPrompt.shown.map { "p:\($0.targetName)" }
        if structure.isEmpty { structure = ["idle"] }
        if structure != renderedStructure {
            for old in dynamicItems { menu.removeItem(old) }
            var items: [NSMenuItem] = []
            // macOS's Automation prompt for the Scripts helper waits for the user (AutomationPrompt.swift).
            if !AutomationPrompt.shown.isEmpty {
                items.append(NSMenuItem.sectionHeader(title: "Waiting for you"))
                for prompt in AutomationPrompt.shown {
                    let row = NSMenuItem(title: "Answer the macOS prompt to let scripts control \(prompt.targetName)", action: nil, keyEquivalent: "")
                    row.image = symbol("hand.raised.fill")
                    row.toolTip = prompt.message
                    row.isEnabled = false
                    items.append(row)
                }
            }
            if !sessions.isEmpty {
                items.append(NSMenuItem.sectionHeader(title: "Agents"))
                for session in sessions {
                    let agent = NSMenuItem(title: SessionClients.shared.display(session), action: nil, keyEquivalent: "")
                    agent.view = MenuAgentView(color: cursorColor(session: session))
                    agent.isEnabled = false
                    agent.representedObject = session
                    agent.tag = Feedback.agentRow
                    items.append(agent)
                    for key in order { if let target = targets[key], target.sessions[session] != nil { items.append(row(target, session: session)) } }
                }
            }
            if !stopped.isEmpty {
                items.append(NSMenuItem.sectionHeader(title: "Stopped by you"))
                for entry in stopped.keys.sorted().compactMap({ stopped[$0] }) {
                    let row = NSMenuItem(title: entry.name, action: nil, keyEquivalent: "")
                    let view = MenuRowView(height: 34, iconSize: 20, selectable: false, submenu: false)
                    view.icon.image = icon(entry, size: 20)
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
            if sessions.isEmpty && stopped.isEmpty && AutomationPrompt.shown.isEmpty {
                let idle = NSMenuItem(title: "No agents are working", action: nil, keyEquivalent: "")
                idle.isEnabled = false
                items.append(idle)
            }
            items.append(.separator())
            // After the header, Pause and their separator.
            let start = menu.index(of: pauseItem) + 2
            for (offset, entry) in items.enumerated() { menu.insertItem(entry, at: start + offset) }
            dynamicItems = items
            renderedStructure = structure
        }
        let pauseTitle = paused ? "Resume computer use" : "Pause computer use"
        if pauseItem.title != pauseTitle {
            pauseItem.title = pauseTitle
            pauseItem.image = symbol(paused ? "play.fill" : "pause.fill")
        }
        headerView.set(status: headerStatus())
        for entry in dynamicItems {
            switch entry.tag {
            case Feedback.agentRow:
                guard let session = entry.representedObject as? String, let view = entry.view as? MenuAgentView else { continue }
                let apps = order.compactMap { targets[$0] }.filter { $0.sessions[session] != nil }.map(\.name)
                view.title.stringValue = SessionClients.shared.display(session)
                view.detail.stringValue = paused ? "Paused" : ([apps.joined(separator: ", ")] + [Feedback.elapsed(sessionStarted[session])]).filter { !$0.isEmpty }.joined(separator: " · ")
            case Feedback.targetRow:
                guard let key = entry.representedObject as? String, let target = targets[key] else { continue }
                let status = rowStatus(target, session: entry.identifier?.rawValue)
                // The view draws the status; the item title stays the app name for Accessibility.
                entry.title = target.name
                entry.toolTip = status
                (entry.view as? MenuRowView)?.subtitle.stringValue = status
                entry.submenu?.items.first?.title = status
            case Feedback.stoppedRow:
                guard let key = entry.representedObject as? String, let target = stopped[key] else { continue }
                let status = target.sessions.count == 1 ? "Stopped for its running task" : "Stopped for \(target.sessions.count) running tasks"
                entry.title = target.name
                entry.toolTip = status
                (entry.view as? MenuRowView)?.subtitle.stringValue = status
            default: break
            }
            entry.view?.needsDisplay = true
        }
    }
    /// The permissions item's shield and tooltip show the live grants; read when the menu opens.
    private func updatePermissionItem() {
        let grants = [("Accessibility", AXIsProcessTrusted()), ("Screen Recording", CGPreflightScreenCaptureAccess())]
        permissionItem.image = symbol(grants.allSatisfy(\.1) ? "checkmark.shield" : "exclamationmark.shield")
        permissionItem.toolTip = grants.map { "\($0.0): \($0.1 ? "on" : "off")" }.joined(separator: " · ")
    }
    func menuWillOpen(_ menu: NSMenu) {
        guard menu === item.menu else { return }
        menuOpen = true
        updatePermissionItem()
        syncMenu()
        liveTimer?.invalidate()
        // One timer while open, in the common modes so it runs during menu tracking.
        let timer = Timer(timeInterval: 1, repeats: true) { [weak self] _ in self?.syncMenu() }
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
            // A view-based row draws its own content; Accessibility and the keyboard cannot run its action.
            if entry.view != nil { row["customView"] = true }
            if #available(macOS 14.4, *), let subtitle = entry.subtitle { row["subtitle"] = subtitle }
            if entry.image != nil { row["hasImage"] = true }
            if let submenu = entry.submenu { row["submenu"] = menuJSON(submenu) }
            return row
        }
    }
    /// cursorVisible and cursorWindowId describe the calling session's own cursor; `cursors` lists all.
    func state(session: String = "default") -> [String: Any] {
        if statusPending { applyStatus() }
        syncMenu(force: true)
        let own = cursors.cursors[session]
        return ["paused": paused, "activeApp": activeApp, "activeApps": Array(Set(activeSessions.values)), "activeSessions": activeSessions.count, "operation": operation, "cursorVisible": own?.shown ?? false, "cursorWindowId": own.map { $0.panel.windowNumber as Any } ?? NSNull(), "statusItemVisible": item.isVisible, "recentApps": recent, "realPointerWarping": false,
                "cursors": cursors.json(), "reduceMotion": ["enabled": cursors.reduceMotion, "source": cursors.reduceMotionSource], "presence": Presence.shared.state(), "keepAwake": KeepAwake.shared.json(), "activity": ActivityStore.shared.status(),
                "settings": UserSettings.shared.json,
                "targets": order.compactMap { targets[$0]?.json(busy: busy($0)) }, "stoppedTargets": stopped.keys.sorted().compactMap { stopped[$0]?.json(busy: false) }, "menu": item.menu.map(menuJSON) ?? []]
    }
    deinit {
        if let observer = terminationObserver { NSWorkspace.shared.notificationCenter.removeObserver(observer) }
        NSStatusBar.system.removeStatusItem(item)
    }
}
