// C4 set-value fixture for e2e/rust-ax-primitives-set-value.ts. One custom accessible text field
// counts every Accessibility value setter call that reaches this process, independently of the
// engine's reply. "arm-pause" holds the next value or settable read on the main thread until the
// test writes "<state>.release". Armed after an observation, that read comes from set-value's
// pre-dispatch target validation. The pause gives up after 0.8 s, inside the engine's 1 s AX read
// budget, and records which read it held and who released it.
import AppKit
import Foundation

let statePath = CommandLine.arguments.dropFirst().first ?? ""
let pauseLimit: TimeInterval = 0.8

final class CountedField: NSView {
    var text = "start"
    var setterCalls = 0
    var settableQueries = 0
    var armed = false
    var pauses: [[String: Any]] = []
    var onChange: () -> Void = {}

    override var intrinsicContentSize: NSSize { NSSize(width: 280, height: 24) }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.textBackgroundColor.setFill()
        bounds.fill()
        (text as NSString).draw(at: NSPoint(x: 4, y: 4), withAttributes: [.font: NSFont.systemFont(ofSize: 13)])
    }
    override func isAccessibilityElement() -> Bool { true }
    override func isAccessibilityEnabled() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .textField }
    override func accessibilityLabel() -> String? { "Counted field" }
    override func accessibilityIdentifier() -> String { "rust.ax-value.field" }
    override func accessibilityValue() -> Any? {
        pauseIfArmed("value")
        return text
    }
    override func setAccessibilityValue(_ value: Any?) {
        setterCalls += 1
        text = (value as? String) ?? String(describing: value ?? "")
        needsDisplay = true
        onChange()
    }
    override func isAccessibilitySelectorAllowed(_ selector: Selector) -> Bool {
        if selector == #selector(NSView.setAccessibilityValue(_:)) {
            settableQueries += 1
            pauseIfArmed("settable")
            return true
        }
        return super.isAccessibilitySelectorAllowed(selector)
    }

    private func pauseIfArmed(_ read: String) {
        guard armed else { return }
        armed = false
        let release = statePath + ".release"
        try? FileManager.default.removeItem(atPath: release)
        pauses.append(["entered": true, "read": read, "releasedBy": NSNull()])
        onChange()
        let started = Date()
        var releasedBy = "timeout"
        while Date().timeIntervalSince(started) < pauseLimit {
            if FileManager.default.fileExists(atPath: release) {
                try? FileManager.default.removeItem(atPath: release)
                releasedBy = "test"
                break
            }
            Thread.sleep(forTimeInterval: 0.005)
        }
        pauses[pauses.count - 1] = [
            "entered": true,
            "read": read,
            "releasedBy": releasedBy,
            "heldMs": Int(Date().timeIntervalSince(started) * 1000),
        ]
        onChange()
    }
}

final class Fixture: NSObject, NSApplicationDelegate {
    var window: NSWindow!
    let field = CountedField(frame: NSRect(x: 0, y: 0, width: 280, height: 24))
    var timer: Timer?

    func applicationDidFinishLaunching(_ notification: Notification) {
        let area = NSScreen.screens.first?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
        window = NSWindow(
            contentRect: NSRect(x: area.minX + 120, y: area.maxY - 260, width: 340, height: 120),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        window.title = "Rust AX Value Fixture"
        window.isReleasedWhenClosed = false
        let stack = NSStackView(views: [field])
        stack.orientation = .vertical
        stack.edgeInsets = NSEdgeInsets(top: 24, left: 24, bottom: 24, right: 24)
        window.contentView = stack
        field.onChange = { [weak self] in self?.writeState() }
        window.orderFrontRegardless()
        writeState()
        timer = Timer.scheduledTimer(withTimeInterval: 0.02, repeats: true) { [weak self] _ in self?.poll() }
    }

    func applicationDidBecomeActive(_ notification: Notification) { writeState() }
    func applicationDidResignActive(_ notification: Notification) { writeState() }

    func poll() {
        let path = statePath + ".cmd"
        guard let command = try? String(contentsOfFile: path, encoding: .utf8) else { return }
        try? FileManager.default.removeItem(atPath: path)
        switch command.trimmingCharacters(in: .whitespacesAndNewlines) {
        case "arm-pause": field.armed = true
        case "quit": NSApp.terminate(nil)
        default: break
        }
        writeState()
    }

    func writeState() {
        let state: [String: Any] = [
            "pid": Int(ProcessInfo.processInfo.processIdentifier),
            "active": NSApp.isActive,
            "value": field.text,
            "setterCalls": field.setterCalls,
            "settableQueries": field.settableQueries,
            "armed": field.armed,
            "pauses": field.pauses,
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]) else { return }
        try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic)
    }
}

let app = NSApplication.shared
let delegate = Fixture()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
