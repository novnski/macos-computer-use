import AppKit

final class DesktopFixture: NSObject, NSApplicationDelegate {
    let statePath: String
    var windows: [NSWindow] = []
    var item: NSStatusItem?
    var invocations = 0
    var command = ""
    init(_ path: String) { statePath = path }
    func makeWindow() {
        let visible = NSScreen.screens.first?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1024, height: 768)
        let step = CGFloat(windows.count) * 20
        let window = NSWindow(contentRect: NSRect(x: visible.minX + 100 + step, y: visible.maxY - 380 - step, width: 400, height: 260), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = "Rust Desktop Window \(windows.count + 1)"
        window.isReleasedWhenClosed = false
        window.contentView?.wantsLayer = true
        window.contentView?.layer?.backgroundColor = NSColor(srgbRed: 0.10, green: 0.55, blue: 0.30, alpha: 1).cgColor
        let label = NSTextField(labelWithString: "Rust Agent Desk pixels")
        label.textColor = .white
        label.frame = NSRect(x: 20, y: 80, width: 320, height: 30)
        window.contentView?.addSubview(label)
        if windows.isEmpty {
            let escape = NSButton(title: "Escape to Full Screen", target: self, action: #selector(escapeFullscreen(_:)))
            escape.setAccessibilityIdentifier("rust-desktop-fullscreen-escape")
            escape.frame = NSRect(x: 20, y: 120, width: 170, height: 28)
            window.contentView?.addSubview(escape)
        }
        windows.append(window)
        window.orderFront(nil)
    }
    func applicationDidFinishLaunching(_ notification: Notification) {
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item?.button?.title = "RustDesk"
        item?.button?.setAccessibilityIdentifier("rust-desktop-status-item")
        let menu = NSMenu(title: "Rust Desktop")
        let action = NSMenuItem(title: "Record Desktop Invocation", action: #selector(record(_:)), keyEquivalent: "")
        action.target = self
        menu.addItem(action)
        let disabled = NSMenuItem(title: "Disabled Desktop Action", action: nil, keyEquivalent: "")
        disabled.isEnabled = false
        menu.addItem(disabled)
        item?.menu = menu
        makeWindow()
        let timer = Timer(timeInterval: 0.05, repeats: true) { [weak self] _ in self?.tick() }
        RunLoop.main.add(timer, forMode: .common)
    }
    @objc func record(_ sender: Any?) { invocations += 1; tick() }
    @objc func escapeFullscreen(_ sender: Any?) {
        makeWindow()
        if let escape = windows.last {
            escape.collectionBehavior.insert(.fullScreenPrimary)
            escape.toggleFullScreen(nil)
        }
        NSApp.activate(ignoringOtherApps: true)
    }
    func tick() {
        if let value = try? String(contentsOfFile: statePath + ".cmd", encoding: .utf8), !value.isEmpty {
            try? FileManager.default.removeItem(atPath: statePath + ".cmd")
            command = value
            if value == "window" { makeWindow() }
            if value == "activate" { NSApp.activate(ignoringOtherApps: true) }
            if value == "fullscreen-escape" { escapeFullscreen(nil) }
            if value == "exit-fullscreen" { for window in windows where window.styleMask.contains(.fullScreen) { window.toggleFullScreen(nil) } }
            if value == "close-escape" { windows.last?.close() }
            if value == "quit" { NSApp.terminate(nil) }
        }
        let top = CGDisplayBounds(CGMainDisplayID()).height
        let rows: [[String: Any]] = windows.filter(\.isVisible).map { window in
            let frame = window.frame
            return ["windowId": window.windowNumber, "frame": ["x": frame.minX, "y": top - frame.maxY, "width": frame.width, "height": frame.height], "fullScreen": window.styleMask.contains(.fullScreen), "screen": (window.screen?.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value ?? 0]
        }
        let running = NSRunningApplication.current
        let state: [String: Any] = [
            "pid": Int(getpid()), "windows": rows, "invocations": invocations, "command": command, "active": NSApp.isActive,
            "launchedAt": running.launchDate?.timeIntervalSince1970 ?? 0,
            "executable": running.executableURL?.path ?? ""
        ]
        if let data = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]) { try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic) }
    }
}

let app = NSApplication.shared
let resources = Bundle.main.bundleURL.appendingPathComponent("Contents/Resources/state-path.txt")
guard let path = try? String(contentsOf: resources, encoding: .utf8) else { fatalError("Missing fixture state path") }
let fixture = DesktopFixture(path)
app.setActivationPolicy(.regular)
app.delegate = fixture
app.run()
