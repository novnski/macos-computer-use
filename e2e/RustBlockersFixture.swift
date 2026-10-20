import AppKit

// Target-owned blocker fixture: a background window with one ordinary NSAlert sheet. State stays
// out of band so the E2E can prove blocker enumeration never activates the app.
let statePath = CommandLine.arguments.dropFirst().first(where: { !$0.hasPrefix("-") }) ?? ""
if statePath.isEmpty { exit(2) }

final class Delegate: NSObject, NSApplicationDelegate {
    var window: NSWindow!
    var alert: NSAlert!
    var actionCount = 0

    func writeState() {
        let state: [String: Any] = [
            "pid": Int(getpid()),
            "active": NSApp.isActive,
            "sheetVisible": window.attachedSheet != nil,
            "actionCount": actionCount,
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: state) else { return }
        try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let mouse = NSEvent.mouseLocation
        let screen = NSScreen.screens.first { !NSMouseInRect(mouse, $0.frame, false) }
            ?? NSScreen.main
            ?? NSScreen.screens[0]
        let area = screen.visibleFrame
        window = NSWindow(
            contentRect: NSRect(x: area.minX + 80, y: area.minY + 80, width: 520, height: 360),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        window.title = "Rust blockers target"
        window.isReleasedWhenClosed = false
        let content = NSView(frame: NSRect(x: 0, y: 0, width: 520, height: 360))
        let label = NSTextField(labelWithString: "Ordinary target content")
        label.frame = NSRect(x: 24, y: 260, width: 300, height: 28)
        content.addSubview(label)
        let action = NSButton(title: "Target Action", target: self, action: #selector(targetAction))
        action.frame = NSRect(x: 24, y: 200, width: 150, height: 32)
        content.addSubview(action)
        window.contentView = content
        window.orderFrontRegardless()

        alert = NSAlert()
        alert.messageText = "Review before continuing"
        alert.informativeText = "This ordinary app action needs confirmation."
        alert.addButton(withTitle: "Continue")
        alert.addButton(withTitle: "Cancel")
        let secret = NSSecureTextField(frame: NSRect(x: 0, y: 0, width: 220, height: 24))
        secret.stringValue = "blocker-secret-7319"
        secret.setAccessibilityLabel("Private confirmation value")
        alert.accessoryView = secret
        alert.beginSheetModal(for: window) { _ in }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { self.writeState() }
    }

    func applicationDidBecomeActive(_ notification: Notification) { writeState() }
    func applicationDidResignActive(_ notification: Notification) { writeState() }
    @objc func targetAction() { actionCount += 1; writeState() }
}

let app = NSApplication.shared
let delegate = Delegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
