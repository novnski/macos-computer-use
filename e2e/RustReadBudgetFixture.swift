// Accessibility cycle fixture for e2e/rust-read-budget.ts. The custom element lists itself as its
// child; an unguarded recursive walk fills its node cap, while identity-based traversal visits it
// exactly once. The app launches in the background and writes only pid/active state.
import AppKit
import Foundation

final class CycleView: NSView {
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .group }
    override func accessibilityLabel() -> String? { "Cycle node" }
    override func accessibilityIdentifier() -> String { "rust.read-budget.cycle" }
    override func accessibilityChildren() -> [Any]? { [self] }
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
        window.contentView = CycleView(frame: NSRect(x: 20, y: 20, width: 300, height: 100))
        window.makeKeyAndOrderFront(nil)
        writeState()
        let timer = Timer(timeInterval: 0.1, repeats: true) { [weak self] _ in self?.writeState() }
        RunLoop.main.add(timer, forMode: .common)
    }

    func writeState() {
        guard !statePath.isEmpty else { return }
        let value: [String: Any] = ["pid": Int(getpid()), "active": NSApp.isActive]
        if let data = try? JSONSerialization.data(withJSONObject: value) {
            try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic)
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let fixture = Fixture()
app.delegate = fixture
app.run()
