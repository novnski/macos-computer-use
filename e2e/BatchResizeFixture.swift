// VM-only fixture for batch resize/identity E2Es. Records real input and geometry to JSON.
import AppKit
import Foundation

final class ResizeControl: NSView {
    weak var owner: ResizeFixture?
    let instance = UUID().uuidString
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { owner?.holdArmedRoleRead(); return .button }
    override func accessibilityTitle() -> String? { "Resize target" }
    override func accessibilityIdentifier() -> String { "batch-resize.target" }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func accessibilityPerformPress() -> Bool {
        owner?.record("target_pressed", ["instance": instance]); return true
    }
    override func mouseDown(with event: NSEvent) {
        let p = convert(event.locationInWindow, from: nil)
        owner?.record("target_clicked", ["instance": instance, "x": Double(p.x), "y": Double(p.y)])
    }
    override func draw(_ dirtyRect: NSRect) {
        NSColor(srgbRed: 1, green: 0, blue: 1, alpha: 1).setFill(); bounds.fill()
    }
}

final class ResizeFixture: NSObject, NSApplicationDelegate {
    let statePath = CommandLine.arguments.dropFirst().first ?? ""
    var window: NSWindow!
    var originalWindow = NSRect.zero
    var content: NSView!
    var target: ResizeControl!
    var duplicate: ResizeControl?
    var sentinel = 0
    // A press changes this label, so Accessibility can confirm it (an unconfirmed click stops a batch).
    let pressCount = NSTextField(labelWithString: "Presses: 0")
    var events: [[String: Any]] = []
    var processed = Set<String>()
    var holdRoleArmed = false
    var holdRoleActive = false
    var holdRoleSeconds = 2.5

    func applicationDidFinishLaunching(_ notification: Notification) {
        let screen = NSScreen.screens.first { !NSMouseInRect(NSEvent.mouseLocation, $0.frame, false) } ?? NSScreen.screens.first
        let area = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
        window = NSWindow(contentRect: NSRect(x: area.minX + 100, y: area.maxY - 420, width: 430, height: 300),
            styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        window.title = "Batch Resize Fixture"
        window.isReleasedWhenClosed = false
        content = NSView(frame: NSRect(x: 0, y: 0, width: 430, height: 300))
        window.contentView = content
        let button = NSButton(title: "Sentinel", target: self, action: #selector(sentinelPressed))
        button.frame = NSRect(x: 50, y: 50, width: 110, height: 30)
        button.setAccessibilityIdentifier("batch-resize.sentinel")
        content.addSubview(button)
        pressCount.frame = NSRect(x: 50, y: 100, width: 110, height: 20)
        content.addSubview(pressCount)
        addTarget()
        window.orderFront(nil)
        originalWindow = window.frame
        record("ready")
        let timer = Timer(timeInterval: 0.02, repeats: true) { [weak self] _ in self?.poll() }
        RunLoop.main.add(timer, forMode: .common)
    }

    func addTarget() {
        let view = ResizeControl(frame: NSRect(x: 50, y: 160, width: 90, height: 34))
        view.owner = self
        content.addSubview(view)
        target = view
    }
    @objc func sentinelPressed() {
        sentinel += 1
        pressCount.stringValue = "Presses: \(sentinel)"
        record("sentinel_pressed")
    }
    func geometry(_ view: ResizeControl) -> [String: Any] {
        let frame = view.convert(view.bounds, to: nil)
        return ["instance": view.instance, "x": Double(frame.minX), "y": Double(frame.minY),
                "width": Double(frame.width), "height": Double(frame.height)]
    }
    func windowGeometry() -> [String: Any] {
        let frame = window.frame
        return ["x": Double(frame.minX), "y": Double(frame.minY), "width": Double(frame.width), "height": Double(frame.height)]
    }
    func record(_ name: String, _ extra: [String: Any] = [:]) {
        var entry = extra
        entry["name"] = name
        entry["at"] = Date().timeIntervalSince1970 * 1000
        events.append(entry)
        guard !statePath.isEmpty, target != nil else { return }
        let state: [String: Any] = ["pid": Int(getpid()), "active": NSApp.isActive,
            "target": geometry(target), "window": windowGeometry(), "sentinel": sentinel, "events": events]
        if let data = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]) {
            try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic)
        }
    }
    // Reentrant run loop keeps the fixture able to answer an independent competing AX read.
    // The timeout is a failsafe; the test must observe and explicitly release this actual gate.
    func holdArmedRoleRead() {
        guard holdRoleArmed else { return }
        holdRoleArmed = false; holdRoleActive = true; record("role_gate_entered")
        let deadline = Date().addingTimeInterval(holdRoleSeconds)
        while holdRoleActive && Date() < deadline {
            _ = RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
        }
        let timedOut = holdRoleActive; holdRoleActive = false
        record(timedOut ? "role_gate_timed_out" : "role_gate_released")
    }
    func widen() { var frame = target.frame; frame.size.width = 140; target.frame = frame }
    func perform(_ command: String) {
        let before = geometry(target)
        let windowBefore = windowGeometry()
        switch command {
        case "reset":
            target.removeFromSuperview(); duplicate?.removeFromSuperview(); duplicate = nil
            window.setFrame(originalWindow, display: true)
            addTarget()
        case "arm-read": holdRoleSeconds = 2.5; holdRoleArmed = true
        case "arm-long-read": holdRoleSeconds = 8; holdRoleArmed = true
        case "release-read": holdRoleArmed = false; holdRoleActive = false
        case "widen": widen()
        case "replace": target.removeFromSuperview(); addTarget()
        case "duplicate":
            widen()
            let view = ResizeControl(frame: NSRect(x: 250, y: 160, width: 90, height: 34))
            view.owner = self; content.addSubview(view); duplicate = view
        case "move": var frame = target.frame; frame.origin.x += 60; target.frame = frame
        case "grow-window":
            widen()
            var frame = window.frame; frame.size.width += 80; window.setFrame(frame, display: true)
        case "quit": record("quit"); NSApp.terminate(nil); return
        default: record("unknown_command", ["command": command]); return
        }
        window.layoutIfNeeded()
        record("command_\(command)", ["before": before, "after": geometry(target),
            "windowBefore": windowBefore, "windowAfter": windowGeometry(),
            "duplicate": duplicate?.instance ?? ""])
    }
    func poll() {
        let directory = (statePath as NSString).deletingLastPathComponent
        let prefix = (statePath as NSString).lastPathComponent + ".cmd."
        let files = ((try? FileManager.default.contentsOfDirectory(atPath: directory)) ?? [])
            .filter { $0.hasPrefix(prefix) && !processed.contains($0) }
            .sorted { (Int($0.dropFirst(prefix.count)) ?? 0) < (Int($1.dropFirst(prefix.count)) ?? 0) }
        for file in files {
            processed.insert(file)
            let path = (directory as NSString).appendingPathComponent(file)
            guard let command = try? String(contentsOfFile: path, encoding: .utf8) else { continue }
            try? FileManager.default.removeItem(atPath: path)
            perform(command.trimmingCharacters(in: .whitespacesAndNewlines))
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = ResizeFixture()
app.delegate = delegate
app.run()
