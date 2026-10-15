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

final class Feedback: NSObject {
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let panel = CursorPanel(contentRect: NSRect(x: 0, y: 0, width: 54, height: 54), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    private let drawing = CursorDrawing(frame: NSRect(x: 0, y: 0, width: 54, height: 54))
    private let status = NSMenuItem(title: "Connected — idle", action: nil, keyEquivalent: "")
    private let pauseItem = NSMenuItem(title: "Pause computer use", action: #selector(togglePause), keyEquivalent: "")
    private var fadeTimer: Timer?
    private var position: CGPoint?
    private(set) var paused = false
    private(set) var activeApp = ""
    private(set) var operation = "idle"
    private var recent: [String] = []
    private var activeSessions: [String: String] = [:]
    private var stopHandlers: [String: () -> Void] = [:]

    override init() {
        super.init()
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.ignoresMouseEvents = true
        panel.hidesOnDeactivate = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        panel.contentView = drawing
        panel.level = .normal
        let menu = NSMenu()
        status.isEnabled = false
        menu.addItem(status)
        menu.addItem(.separator())
        pauseItem.target = self
        menu.addItem(pauseItem)
        let stop = NSMenuItem(title: "Stop this computer-use session", action: #selector(stopSession), keyEquivalent: "")
        stop.target = self
        menu.addItem(stop)
        menu.addItem(.separator())
        let setup = NSMenuItem(title: "Set Up Permissions…", action: #selector(PermissionSetup.show), keyEquivalent: "")
        setup.target = PermissionSetup.shared
        menu.addItem(setup)
        item.menu = menu
        item.button?.image = NSImage(systemSymbolName: "cursorarrow.rays", accessibilityDescription: "Desktop Use MCP")
        item.button?.toolTip = "Desktop Use MCP — connected, idle"
    }
    @objc private func togglePause() {
        paused.toggle()
        pauseItem.title = paused ? "Resume computer use" : "Pause computer use"
        status.title = paused ? "Paused by you" : "Connected — idle"
        item.button?.title = paused ? " Paused" : ""
        if paused { hideCursor(); for handler in stopHandlers.values { handler() } }
    }
    @objc private func stopSession() { paused = true; pauseItem.title = "Resume computer use"; status.title = "Stopped by you"; item.button?.title = " Stopped"; hideCursor(); for handler in stopHandlers.values { handler() } }
    func registerStop(_ session: String, handler: @escaping () -> Void) { stopHandlers[session] = handler }
    func unregisterStop(_ session: String) { stopHandlers.removeValue(forKey: session) }
    func captureStoppedByUser() { stopSession() }
    func check() throws {
        if paused { throw Failure(code: "operator_paused", message: "Computer use was paused from the menu bar. The user can resume it there.") }
    }
    func begin(app: String, operation: String, session: String = "default") throws {
        try check()
        fadeTimer?.invalidate()
        activeApp = app
        activeSessions[session] = app
        self.operation = operation
        status.title = "\(app) — \(operation)"
        item.button?.title = " Active"
        item.button?.toolTip = "Desktop Use MCP: \(operation) in \(app)"
        drawing.busy = true
        if recent.last != app { recent.append(app); recent = Array(recent.suffix(8)) }
    }
    func move(to point: CGPoint, above windowId: Int?, pressed: Bool = false) throws {
        try check()
        fadeTimer?.invalidate()
        let start = position ?? point
        let top = NSScreen.screens.first?.frame.maxY ?? 0
        drawing.pressed = pressed
        panel.alphaValue = 1
        if let windowId = windowId { panel.order(.above, relativeTo: windowId) }
        else { panel.orderFrontRegardless() }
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
        drawing.busy = false
        operation = activeApp.isEmpty ? "idle" : "waiting"
        if !paused { status.title = activeApp.isEmpty ? "Connected — idle" : "\(activeApp) — task active"; item.button?.title = activeApp.isEmpty ? "" : " Active" }
        fadeTimer?.invalidate()
        fadeTimer = Timer.scheduledTimer(withTimeInterval: 2.5, repeats: false) { [weak self] _ in self?.hideCursor() }
    }
    func hideCursor() { panel.orderOut(nil); fadeTimer?.invalidate() }
    func endTurn(session: String = "default") { activeSessions.removeValue(forKey: session); hideCursor(); activeApp = activeSessions.values.first ?? ""; finish(); item.button?.toolTip = activeApp.isEmpty ? "Desktop Use MCP — connected, idle" : "Desktop Use MCP — task active" }
    var hasActiveTasks: Bool { !activeSessions.isEmpty }
    func state() -> [String: Any] {
        ["paused": paused, "activeApp": activeApp, "activeApps": Array(Set(activeSessions.values)), "activeSessions": activeSessions.count, "operation": operation, "cursorVisible": panel.isVisible, "cursorWindowId": panel.windowNumber, "recentApps": recent, "realPointerWarping": false]
    }
    deinit { NSStatusBar.system.removeStatusItem(item) }
}
