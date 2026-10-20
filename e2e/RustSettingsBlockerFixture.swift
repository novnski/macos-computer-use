import AppKit
import CoreGraphics

// Extra-settings stand-in: one permission-worded sheet and one sheet identified as an open panel.
// The blocker scan must report the first as protected and skip the second before reading its text.
let statePath = CommandLine.arguments.dropFirst().first(where: { !$0.hasPrefix("-") }) ?? ""
if statePath.isEmpty { exit(2) }

final class Delegate: NSObject, NSApplicationDelegate {
    var permissionWindow: NSWindow!
    var chooserWindow: NSWindow!

    func writeState() {
        let rows = (CGWindowListCopyWindowInfo(
            [.optionOnScreenOnly, .excludeDesktopElements],
            kCGNullWindowID
        ) as? [[String: Any]] ?? []).filter {
            ($0[kCGWindowOwnerPID as String] as? Int) == Int(getpid())
        }
        let state: [String: Any] = [
            "pid": Int(getpid()),
            "active": NSApp.isActive,
            "windowIds": rows.compactMap { $0[kCGWindowNumber as String] as? Int },
            "permissionSheet": permissionWindow.attachedSheet != nil,
            "filePanelSheet": chooserWindow.attachedSheet != nil,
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
        permissionWindow = NSWindow(
            contentRect: NSRect(x: area.minX + 80, y: area.minY + 80, width: 520, height: 360),
            styleMask: [.titled], backing: .buffered, defer: false
        )
        permissionWindow.title = "Settings permission host"
        permissionWindow.orderFrontRegardless()
        let permission = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 340, height: 160),
            styleMask: [.titled], backing: .buffered, defer: false
        )
        let permissionLabel = NSTextField(labelWithString: "Quit & Reopen to allow this setting")
        permissionLabel.frame = NSRect(x: 20, y: 100, width: 300, height: 28)
        permission.contentView?.addSubview(permissionLabel)
        let confirm = NSButton(title: "Quit & Reopen", target: nil, action: nil)
        confirm.frame = NSRect(x: 20, y: 36, width: 140, height: 32)
        permission.contentView?.addSubview(confirm)
        let cancel = NSButton(title: "Cancel", target: nil, action: nil)
        cancel.frame = NSRect(x: 180, y: 36, width: 120, height: 32)
        permission.contentView?.addSubview(cancel)
        permissionWindow.beginSheet(permission) { _ in }

        chooserWindow = NSWindow(
            contentRect: NSRect(x: area.minX + 660, y: area.minY + 100, width: 420, height: 280),
            styleMask: [.titled], backing: .buffered, defer: false
        )
        chooserWindow.title = "Settings chooser host"
        chooserWindow.orderFrontRegardless()
        let chooser = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 360, height: 190),
            styleMask: [.titled], backing: .buffered, defer: false
        )
        chooser.setAccessibilityIdentifier("open-panel")
        let sentinel = NSTextField(labelWithString: "settings-file-secret-6327.txt")
        sentinel.frame = NSRect(x: 20, y: 120, width: 310, height: 28)
        chooser.contentView?.addSubview(sentinel)
        chooserWindow.beginSheet(chooser) { _ in }

        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { self.writeState() }
    }

    func applicationDidBecomeActive(_ notification: Notification) { writeState() }
    func applicationDidResignActive(_ notification: Notification) { writeState() }
}

let app = NSApplication.shared
let delegate = Delegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
