// Accessibility cycle fixture for e2e/rust-read-budget.ts. The custom element lists itself as its
// child; an unguarded recursive walk fills its node cap, while identity-based traversal visits it
// exactly once. The app launches in the background and writes only pid/active state.
import AppKit
import Foundation

var readMode = "normal"

final class CycleView: NSView {
    override var intrinsicContentSize: NSSize { NSSize(width: 300, height: 24) }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .group }
    override func accessibilityLabel() -> String? { "Cycle node" }
    override func accessibilityIdentifier() -> String { "rust.read-budget.cycle" }
    override func accessibilityChildren() -> [Any]? { [self] }
}

final class SlowOnceView: NSView {
    override var intrinsicContentSize: NSSize { NSSize(width: 300, height: 24) }
    var delayed = false
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? {
        if readMode == "slow", !delayed { delayed = true; Thread.sleep(forTimeInterval: 1.25) }
        return .group
    }
    override func accessibilityLabel() -> String? { "Slow once node" }
    override func accessibilityIdentifier() -> String { "rust.read-budget.slow" }
}

final class HungView: NSView {
    let name: String
    init(_ name: String) { self.name = name; super.init(frame: .zero) }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }
    override var intrinsicContentSize: NSSize { NSSize(width: 300, height: 24) }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? {
        if readMode == "partial" { Thread.sleep(forTimeInterval: 4) }
        return .group
    }
    override func accessibilityLabel() -> String? { "Hung node \(name)" }
    override func accessibilityIdentifier() -> String { "rust.read-budget.hung.\(name)" }
}

final class Fixture: NSObject, NSApplicationDelegate {
    let statePath = CommandLine.arguments.dropFirst().first ?? ""
    var window: NSWindow!

    func applicationDidFinishLaunching(_ notification: Notification) {
        let area = NSScreen.screens.first?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
        window = NSWindow(
            contentRect: NSRect(x: area.minX + 80, y: area.maxY - 300, width: 360, height: 180),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        window.title = "Rust Read Budget Fixture"
        window.isReleasedWhenClosed = false
        let stack = NSStackView(views: [
            CycleView(frame: NSRect(x: 0, y: 0, width: 300, height: 30)),
            SlowOnceView(frame: NSRect(x: 0, y: 0, width: 300, height: 30)),
            HungView("one"), HungView("two"), HungView("three"),
        ])
        stack.orientation = .vertical
        stack.frame = NSRect(x: 20, y: 20, width: 300, height: 140)
        window.contentView = stack
        // This read-only fixture must expose its AX tree without becoming the user's active app.
        window.orderFrontRegardless()
        writeState()
        let timer = Timer(timeInterval: 0.1, repeats: true) { [weak self] _ in self?.writeState() }
        RunLoop.main.add(timer, forMode: .common)
    }

    func writeState() {
        guard !statePath.isEmpty else { return }
        if let command = try? String(contentsOfFile: statePath + ".cmd", encoding: .utf8) {
            try? FileManager.default.removeItem(atPath: statePath + ".cmd")
            let value = command.trimmingCharacters(in: .whitespacesAndNewlines)
            if ["normal", "slow", "partial"].contains(value) { readMode = value }
        }
        let value: [String: Any] = ["pid": Int(getpid()), "active": NSApp.isActive, "mode": readMode]
        if let data = try? JSONSerialization.data(withJSONObject: value) {
            try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic)
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let fixture = Fixture()
app.delegate = fixture
app.run()
