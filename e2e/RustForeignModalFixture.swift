import AppKit
import CoreGraphics

// Background-safe ordinary foreign modal. It declares AX dialog/modal shape without entering an
// AppKit modal session, so blocker detection can be verified without taking the user's focus.
let statePath = CommandLine.arguments.dropFirst().first(where: { !$0.hasPrefix("-") }) ?? ""
if statePath.isEmpty { exit(2) }

final class Delegate: NSObject, NSApplicationDelegate {
    var window: NSWindow!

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
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        window.title = "Foreign modal stand-in"
        window.isReleasedWhenClosed = false
        window.setAccessibilitySubrole(.dialog)
        window.setAccessibilityModal(true)
        let label = NSTextField(labelWithString: "Foreign modal message for the target")
        label.frame = NSRect(x: 24, y: 230, width: 430, height: 28)
        window.contentView?.addSubview(label)
        let secret = NSSecureTextField(frame: NSRect(x: 24, y: 170, width: 300, height: 24))
        secret.stringValue = "foreign-modal-secret-2841"
        secret.setAccessibilityLabel("Foreign private value")
        window.contentView?.addSubview(secret)
        let dismiss = NSButton(title: "Dismiss", target: nil, action: nil)
        dismiss.frame = NSRect(x: 24, y: 100, width: 120, height: 32)
        window.contentView?.addSubview(dismiss)
        window.orderFrontRegardless()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { self.writeState() }
    }

    func applicationDidBecomeActive(_ notification: Notification) { writeState() }
    func applicationDidResignActive(_ notification: Notification) { writeState() }
}

let app = NSApplication.shared
let delegate = Delegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
