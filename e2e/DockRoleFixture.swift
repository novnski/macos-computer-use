// Owned stand-in for the Dock's AX role; no real Dock item is selected or opened.
import AppKit

final class DockRoleFixture: NSObject, NSApplicationDelegate {
    let statePath = CommandLine.arguments.dropFirst().first ?? ""
    var window: NSWindow!
    var pressCount = 0

    func applicationDidFinishLaunching(_ notification: Notification) {
        window = NSWindow(contentRect: NSRect(x: 160, y: 180, width: 360, height: 180),
                          styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Owned Dock Role Fixture"
        window.isReleasedWhenClosed = false
        let target = DockRoleTarget(frame: NSRect(x: 30, y: 60, width: 260, height: 60))
        target.fixture = self
        window.contentView?.addSubview(target)
        window.orderFront(nil)
        let timer = Timer(timeInterval: 0.05, repeats: true) { [weak self] _ in self?.write() }
        RunLoop.main.add(timer, forMode: .common)
        write()
    }

    func pressed() {
        pressCount += 1
        write()
    }

    func write() {
        guard !statePath.isEmpty else { return }
        let data = try? JSONSerialization.data(withJSONObject: [
            "pid": Int(getpid()), "pressCount": pressCount, "active": NSApp.isActive
        ], options: [.sortedKeys])
        try? data?.write(to: URL(fileURLWithPath: statePath), options: .atomic)
    }
}

final class DockRoleTarget: NSView {
    weak var fixture: DockRoleFixture?
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { NSAccessibility.Role(rawValue: "AXDockItem") }
    override func accessibilityLabel() -> String? { "Owned Dock Role" }
    override func accessibilityIdentifier() -> String { "mcu.fixture.owned-dock-role" }
    override func accessibilityActionNames() -> [NSAccessibility.Action] { [.press] }
    override func accessibilityPerformPress() -> Bool { fixture?.pressed(); return true }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let fixture = DockRoleFixture()
app.delegate = fixture
app.run()
