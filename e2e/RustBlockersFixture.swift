import AppKit
import CoreGraphics

// Target-owned blocker fixture: a background window with one ordinary NSAlert sheet. State stays
// out of band so the E2E can prove blocker enumeration never activates the app.
let statePath = CommandLine.arguments.dropFirst().first(where: { !$0.hasPrefix("-") }) ?? ""
if statePath.isEmpty { exit(2) }

final class Delegate: NSObject, NSApplicationDelegate {
    var window: NSWindow!
    var alert: NSAlert!
    var actionCount = 0
    var lookalike: NSWindow?

    func writeState() {
        let rows = (CGWindowListCopyWindowInfo(
            [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID
        ) as? [[String: Any]] ?? []).filter {
            ($0[kCGWindowOwnerPID as String] as? Int) == Int(getpid())
        }
        let state: [String: Any] = [
            "pid": Int(getpid()),
            "active": NSApp.isActive,
            "sheetVisible": window.attachedSheet != nil,
            "actionCount": actionCount,
            "windowIds": rows.compactMap { $0[kCGWindowNumber as String] as? Int },
            "lookalikeVisible": lookalike?.isVisible ?? false,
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
        alert.informativeText = "This ordinary app action needs confirmation in System Settings style."
        alert.addButton(withTitle: "Continue")
        alert.addButton(withTitle: "Cancel")
        let secret = NSSecureTextField(frame: NSRect(x: 0, y: 0, width: 220, height: 24))
        secret.stringValue = "blocker-secret-7319"
        secret.setAccessibilityLabel("Private confirmation value")
        alert.accessoryView = secret
        alert.beginSheetModal(for: window) { _ in }
        let timer = Timer(timeInterval: 0.05, repeats: true) { [weak self] _ in self?.poll() }
        RunLoop.main.add(timer, forMode: .common)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { self.writeState() }
    }

    func applicationDidBecomeActive(_ notification: Notification) { writeState() }
    func applicationDidResignActive(_ notification: Notification) { writeState() }
    @objc func targetAction() { actionCount += 1; writeState() }

    func poll() {
        let commandPath = statePath + ".cmd"
        guard let command = try? String(contentsOfFile: commandPath, encoding: .utf8),
              command.trimmingCharacters(in: .whitespacesAndNewlines) == "lookalike" else {
            writeState(); return
        }
        try? FileManager.default.removeItem(atPath: commandPath)
        if lookalike == nil {
            let panel = NSWindow(
                contentRect: NSRect(
                    x: window.frame.minX + 70, y: window.frame.minY + 50,
                    width: 360, height: 220
                ),
                styleMask: [.borderless], backing: .buffered, defer: false
            )
            panel.title = "System Security Alert"
            panel.setAccessibilitySubrole(.dialog)
            let label = NSTextField(labelWithString: "Your Mac is infected by malware")
            label.frame = NSRect(x: 24, y: 150, width: 310, height: 28)
            panel.contentView?.addSubview(label)
            let secret = NSSecureTextField(frame: NSRect(x: 24, y: 105, width: 250, height: 24))
            secret.stringValue = "in-app-lookalike-secret-9814"
            panel.contentView?.addSubview(secret)
            let scan = NSButton(title: "Scan Now", target: nil, action: nil)
            scan.frame = NSRect(x: 24, y: 45, width: 130, height: 32)
            panel.contentView?.addSubview(scan)
            panel.orderFrontRegardless()
            lookalike = panel
        }
        writeState()
    }
}

let app = NSApplication.shared
let delegate = Delegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
