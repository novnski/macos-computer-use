import AppKit
import IOKit.pwr_mgt

/// Presence notices and keep-awake (docs/features/activity.md). Notices are opt-in (settings:
/// notices.enabled and notices.position): a one-time notice per task and app ("<client> is using
/// <app> · <stop> to stop") and a short completion notice in the worker's own non-activating,
/// click-through HUD panel, never Notification Center. Off, they cost one cached boolean check:
/// no panel, no timer, no bookkeeping. The power assertion is held only while a task is active.

final class NoticePanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

final class Presence {
    static let shared = Presence()
    /// The global stop shortcut's symbol once one is registered (the abort hotkey branch sets this);
    /// until then the notice points to the menu-bar item's Stop.
    static var stopShortcut: () -> String? = { nil }
    static var stopHint: String { stopShortcut().map { "\($0) to stop" } ?? "Stop all computer use in the menu bar" }

    private struct Notice {
        let id: Int
        let kind: String
        let session: String
        let client: String
        let apps: [String]
        let text: String
        let panel: NoticePanel
        let shownAt: Date
        var hiddenAt: Date?
    }
    private var visible: [Notice] = []
    private var recent: [[String: Any]] = []
    private var nextId = 1
    /// Session → app keys already announced in its current task, and their display names in order.
    private var announced: [String: [(key: String, name: String)]] = [:]
    static let startSeconds: TimeInterval = 4
    static let finishSeconds: TimeInterval = 2.5

    private var reduceMotion: Bool { ActivityLaunch.reduceMotionOverride || NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

    /// Off unless the user turned notices on (and never in the measurement mode).
    static var enabled: Bool { !ActivityLaunch.activityOff && ActivityStore.shared.settings.notices }
    /// A frame began for an app: the first one per task and app shows the notice.
    func began(session: String, key: String, name: String, pid: pid_t?) {
        guard pid != nil, Presence.enabled else { return }
        var apps = announced[session] ?? []
        guard !apps.contains(where: { $0.key == key }) else { return }
        apps.append((key, name))
        announced[session] = apps
        let client = SessionClients.shared.display(session)
        show(kind: "start", session: session, client: client, apps: [name], text: "\(client) is using \(name) · \(Presence.stopHint)", seconds: Presence.startSeconds)
    }
    /// The session's task ended (turn end or client disconnect): a short completion notice when it
    /// announced anything.
    func ended(session: String) {
        guard let apps = announced.removeValue(forKey: session), !apps.isEmpty else { return }
        let client = SessionClients.shared.display(session)
        let names = apps.map(\.name)
        let list = names.count == 1 ? names[0] : names.count == 2 ? "\(names[0]) and \(names[1])" : "\(names.count) apps"
        show(kind: "finish", session: session, client: client, apps: names, text: "\(client) finished using \(list)", seconds: Presence.finishSeconds)
    }
    /// Stop: the user ended everything; no completion notices, and the open notices go away.
    func stopped() {
        announced.removeAll()
        for notice in visible { dismiss(notice.id, animated: false) }
    }

    private func show(kind: String, session: String, client: String, apps: [String], text: String, seconds: TimeInterval) {
        let panel = NoticePanel(contentRect: NSRect(x: 0, y: 0, width: 300, height: 34), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.ignoresMouseEvents = true
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.level = .statusBar
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle, .stationary]
        panel.title = "macOS Computer Use notice"
        panel.appearance = NSAppearance(named: .vibrantDark)
        let background = NSVisualEffectView()
        background.material = .hudWindow
        background.blendingMode = .behindWindow
        background.state = .active
        background.wantsLayer = true
        background.layer?.cornerRadius = 10
        background.layer?.masksToBounds = true
        let icon = NSImageView(image: NSImage(systemSymbolName: kind == "start" ? "cursorarrow.rays" : "checkmark.circle", accessibilityDescription: nil) ?? NSImage())
        icon.symbolConfiguration = .init(pointSize: 13, weight: .semibold)
        icon.contentTintColor = Feedback.current?.cursorColor(session: session) ?? .controlAccentColor
        let label = NSTextField(labelWithString: text)
        label.font = .systemFont(ofSize: 13, weight: .medium)
        label.textColor = .labelColor
        label.lineBreakMode = .byTruncatingMiddle
        label.setAccessibilityIdentifier("presence.\(kind)")
        let stack = NSStackView(views: [icon, label])
        stack.orientation = .horizontal
        stack.spacing = 8
        stack.edgeInsets = NSEdgeInsets(top: 8, left: 12, bottom: 8, right: 14)
        stack.translatesAutoresizingMaskIntoConstraints = false
        background.addSubview(stack)
        NSLayoutConstraint.activate([stack.leadingAnchor.constraint(equalTo: background.leadingAnchor), stack.trailingAnchor.constraint(equalTo: background.trailingAnchor),
                                     stack.topAnchor.constraint(equalTo: background.topAnchor), stack.bottomAnchor.constraint(equalTo: background.bottomAnchor)])
        panel.contentView = background
        let width = min(560, ceil(stack.fittingSize.width))
        // The display the user is looking at (the pointer's), at the position the user chose.
        let screen = NSScreen.screens.first { NSMouseInRect(NSEvent.mouseLocation, $0.frame, false) } ?? NSScreen.main ?? NSScreen.screens.first
        let area = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
        let id = nextId
        nextId += 1
        // At most three stacked notices; the oldest goes first.
        while visible.count >= 3, let oldest = visible.first { dismiss(oldest.id, animated: false) }
        let position = ActivityStore.shared.settings.noticePosition
        let offset = CGFloat(visible.count) * 40
        let y = position.hasPrefix("bottom") ? area.minY + 10 + offset : area.maxY - 10 - 34 - offset
        let x = position.hasSuffix("right") ? area.maxX - 12 - width : area.midX - width / 2
        panel.setFrame(NSRect(x: x, y: y, width: width, height: 34), display: true)
        panel.alphaValue = reduceMotion ? 1 : 0
        panel.orderFrontRegardless()
        if !reduceMotion { NSAnimationContext.runAnimationGroup { $0.duration = 0.2; panel.animator().alphaValue = 1 } }
        visible.append(Notice(id: id, kind: kind, session: session, client: client, apps: apps, text: text, panel: panel, shownAt: Date()))
        NSAccessibility.post(element: NSApp as Any, notification: .announcementRequested,
                             userInfo: [.announcement: text, .priority: NSAccessibilityPriorityLevel.medium.rawValue])
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { [weak self] in self?.dismiss(id, animated: true) }
    }
    private func dismiss(_ id: Int, animated: Bool) {
        guard let index = visible.firstIndex(where: { $0.id == id }) else { return }
        var notice = visible.remove(at: index)
        notice.hiddenAt = Date()
        recent.append(json(notice, visible: false))
        recent = Array(recent.suffix(20))
        let panel = notice.panel
        if animated && !reduceMotion {
            NSAnimationContext.runAnimationGroup({ $0.duration = 0.25; panel.animator().alphaValue = 0 }, completionHandler: { panel.orderOut(nil); panel.close() })
        } else {
            panel.orderOut(nil); panel.close()
        }
    }
    private func json(_ notice: Notice, visible: Bool) -> [String: Any] {
        var row: [String: Any] = ["id": notice.id, "kind": notice.kind, "session": notice.session, "client": notice.client, "apps": notice.apps, "text": notice.text,
                                  "windowId": notice.panel.windowNumber, "visible": visible, "shownAt": ActivityStore.timestamp(notice.shownAt),
                                  "nonActivating": notice.panel.styleMask.contains(.nonactivatingPanel), "ignoresMouse": notice.panel.ignoresMouseEvents]
        if let hidden = notice.hiddenAt { row["hiddenAt"] = ActivityStore.timestamp(hidden) }
        return row
    }
    func state() -> [String: Any] {
        ["enabled": Presence.enabled, "position": ActivityStore.shared.settings.noticePosition,
         "stopHint": Presence.stopHint, "visible": visible.map { json($0, visible: $0.panel.isVisible) }, "recent": recent,
         "announced": announced.mapValues { $0.map(\.name) }, "reduceMotion": reduceMotion, "channel": "worker HUD panel (no Notification Center)"]
    }
}

/// Prevents idle system sleep while a task is active (never display sleep unless a caller asks and
/// the user's policy allows it). powerd drops a crashed process's assertions.
final class KeepAwake {
    static let shared = KeepAwake()
    /// Generic on purpose: any local user can read assertion names with pmset.
    static let name = "macOS Computer Use: computer-use task active"
    static let displayName = "macOS Computer Use: display kept on for a task"
    private var system: IOPMAssertionID = IOPMAssertionID(kIOPMNullAssertionID)
    private var display: IOPMAssertionID = IOPMAssertionID(kIOPMNullAssertionID)
    private var since: Date?
    private var active = false
    private var lastActivity = Date()
    private var idleReleased = false
    private var error: String?
    /// Sessions whose current task asked to keep the display on.
    private var displaySessions: Set<String> = []
    private var idleTimer: Timer?
    let idleLimit: TimeInterval = ActivityLaunch.keepAwakeIdleOverride ?? 15 * 60

    /// Called on every feedback change: tasks active and not paused. The assertion is taken once
    /// per task; between changes this costs a few comparisons.
    func update(active: Bool, inFlight: Bool) {
        guard !ActivityLaunch.activityOff else { return }
        if inFlight { lastActivity = Date() }
        let wasWanted = wanted
        if inFlight { idleReleased = false }
        if !active { displaySessions.removeAll() }
        let changed = self.active != active || wasWanted != (active && !idleReleased)
        self.active = active
        if changed { apply() }
    }
    func sessionEnded(_ session: String) { displaySessions.remove(session); apply() }
    /// The user changed the display policy from the menu.
    func policyChanged() { apply() }
    private var wanted: Bool { active && !idleReleased }
    private func apply() {
        if wanted, system == IOPMAssertionID(kIOPMNullAssertionID) {
            var id = IOPMAssertionID(kIOPMNullAssertionID)
            let status = IOPMAssertionCreateWithName(kIOPMAssertionTypePreventUserIdleSystemSleep as CFString, IOPMAssertionLevel(kIOPMAssertionLevelOn), KeepAwake.name as CFString, &id)
            if status == kIOReturnSuccess { system = id; since = Date(); error = nil } else { error = String(format: "IOPMAssertionCreateWithName failed (0x%08x)", status) }
        } else if !wanted, system != IOPMAssertionID(kIOPMNullAssertionID) {
            IOPMAssertionRelease(system)
            system = IOPMAssertionID(kIOPMNullAssertionID)
            since = nil
        }
        // The settings are read only when a caller asked for the display.
        let wantsDisplay = wanted && !displaySessions.isEmpty && ActivityStore.shared.settings.displayAwakeAllowed
        if wantsDisplay, display == IOPMAssertionID(kIOPMNullAssertionID) {
            var id = IOPMAssertionID(kIOPMNullAssertionID)
            if IOPMAssertionCreateWithName(kIOPMAssertionTypePreventUserIdleDisplaySleep as CFString, IOPMAssertionLevel(kIOPMAssertionLevelOn), KeepAwake.displayName as CFString, &id) == kIOReturnSuccess { display = id }
        } else if !wantsDisplay, display != IOPMAssertionID(kIOPMNullAssertionID) {
            IOPMAssertionRelease(display)
            display = IOPMAssertionID(kIOPMNullAssertionID)
        }
        if wanted, idleTimer == nil {
            let timer = Timer(timeInterval: min(60, max(1, idleLimit / 3)), repeats: true) { [weak self] _ in self?.checkIdle() }
            RunLoop.main.add(timer, forMode: .common)
            idleTimer = timer
        } else if !active {
            idleTimer?.invalidate(); idleTimer = nil
        }
    }
    /// A task left open without any request (and no wait running) stops keeping the Mac awake; its
    /// next action takes the assertion again.
    private func checkIdle() {
        guard active, !idleReleased, Waits.activeCount == 0, !(Feedback.current?.hasFramesInFlight ?? false),
              Date().timeIntervalSince(lastActivity) >= idleLimit else { return }
        idleReleased = true
        apply()
    }
    /// keep_awake {display}: a caller's explicit request for the display, allowed only by the user's policy.
    func request(_ input: [String: Any], session: String) throws -> [String: Any] {
        if let on = input["display"] as? Bool {
            if on {
                guard ActivityStore.shared.settings.displayAwakeAllowed else {
                    throw Failure(code: "display_awake_not_allowed", message: "The user has not allowed agents to keep the display on. Only the user can change this, from the macOS Computer Use menu-bar item (Activity Options). Idle system sleep is already prevented while a task is active.")
                }
                guard Feedback.current?.hasActiveTask(session) == true else {
                    throw Failure(code: "no_active_task", message: "Keeping the display on applies to the current task; act on an app first.")
                }
                displaySessions.insert(session)
            } else {
                displaySessions.remove(session)
            }
            apply()
        }
        return json()
    }
    func json() -> [String: Any] {
        var row: [String: Any] = ["systemSleepPrevented": system != IOPMAssertionID(kIOPMNullAssertionID), "displaySleepPrevented": display != IOPMAssertionID(kIOPMNullAssertionID),
                                  "assertionName": KeepAwake.name, "taskActive": active, "idleReleased": idleReleased, "idleLimitSeconds": idleLimit,
                                  "displayPolicyAllows": ActivityStore.shared.settings.displayAwakeAllowed, "displayRequests": displaySessions.count]
        if let since = since { row["since"] = ActivityStore.timestamp(since) }
        if system != IOPMAssertionID(kIOPMNullAssertionID) { row["assertionId"] = Int(system) }
        if let error = error { row["error"] = error }
        return row
    }
}
