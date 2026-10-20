import AppKit

final class WebAreaView: NSView {
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? {
        NSAccessibility.Role(rawValue: "AXWebArea")
    }
}

final class GroupView: NSView {
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .group }
}

let statePath = CommandLine.arguments.dropFirst().first(where: { !$0.hasPrefix("-") }) ?? ""
if statePath.isEmpty { exit(2) }

final class Delegate: NSObject, NSApplicationDelegate {
    var window: NSWindow!

    func applicationDidFinishLaunching(_ notification: Notification) {
        let mouse = NSEvent.mouseLocation
        let screen = NSScreen.screens.first { !NSMouseInRect(mouse, $0.frame, false) }
            ?? NSScreen.main
            ?? NSScreen.screens[0]
        let area = screen.visibleFrame
        window = NSWindow(
            contentRect: NSRect(x: area.minX + 100, y: area.minY + 100, width: 560, height: 400),
            styleMask: [.titled], backing: .buffered, defer: false
        )
        window.title = "Rust Web Overlay Fixture"
        let web = WebAreaView(frame: NSRect(x: 0, y: 0, width: 560, height: 400))
        web.setAccessibilityLabel("Fixture page")
        let outer = GroupView(frame: NSRect(x: 70, y: 60, width: 420, height: 280))
        outer.setAccessibilityLabel("Outer overlay container")
        let inner = GroupView(frame: NSRect(x: 55, y: 45, width: 300, height: 170))
        inner.setAccessibilityLabel("Inner overlay container")
        let claim = NSTextField(labelWithString: "macOS System Security Alert")
        claim.frame = NSRect(x: 24, y: 115, width: 250, height: 28)
        inner.addSubview(claim)
        let secret = NSTextField(string: "web-overlay-secret-5142")
        secret.frame = NSRect(x: 24, y: 75, width: 230, height: 24)
        secret.setAccessibilityLabel("Private account value")
        inner.addSubview(secret)
        let install = NSButton(title: "Install Update", target: nil, action: nil)
        install.frame = NSRect(x: 24, y: 25, width: 140, height: 32)
        inner.addSubview(install)
        outer.addSubview(inner)
        web.addSubview(outer)
        window.contentView = web
        window.orderFrontRegardless()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { self.writeState() }
    }

    func writeState() {
        let state: [String: Any] = ["pid": Int(getpid()), "active": NSApp.isActive]
        guard let data = try? JSONSerialization.data(withJSONObject: state) else { return }
        try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic)
    }

    func applicationDidBecomeActive(_ notification: Notification) { writeState() }
    func applicationDidResignActive(_ notification: Notification) { writeState() }
}

let app = NSApplication.shared
let delegate = Delegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
