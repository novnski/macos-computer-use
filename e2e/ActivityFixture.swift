// E2E fixture for the activity timeline, per-session cursors and presence (e2e/activity.ts).
// Two windows ("Activity A", "Activity B"), each with a field and a button, open on a display
// without the pointer. Commands arrive as "<state>.cmd.<seq>" files: "cover" orders a third
// window over window A without activating the app, "uncover" closes it, "front" orders A and B in
// front of other windows (briefly, for the coverage check) and "back" behind them again. `--window-list` prints
// the on-screen window list front to back (metadata only, no Screen Recording needed).
import AppKit
import Foundation

if CommandLine.arguments.dropFirst().first == "--window-list" {
    let rows = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []).map { row -> [String: Any] in
        ["id": row[kCGWindowNumber as String] ?? 0, "pid": row[kCGWindowOwnerPID as String] ?? 0, "layer": row[kCGWindowLayer as String] ?? 0,
         "alpha": row[kCGWindowAlpha as String] ?? 1, "bounds": row[kCGWindowBounds as String] ?? [:]]
    }
    let data = try! JSONSerialization.data(withJSONObject: rows)
    FileHandle.standardOutput.write(data)
    exit(0)
}

final class ActivityFixture: NSObject, NSApplicationDelegate {
    let statePath = CommandLine.arguments.dropFirst().first ?? ""
    var windows: [NSWindow] = []
    var fields: [NSTextField] = []
    var presses = [0, 0]
    var cover: NSWindow?
    var processed = Set<String>()
    lazy var screen: NSScreen? = NSScreen.screens.first { !NSMouseInRect(NSEvent.mouseLocation, $0.frame, false) } ?? NSScreen.screens.first
    var area: NSRect { screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800) }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let menu = NSMenu()
        let item = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Quit", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        item.submenu = appMenu
        menu.addItem(item)
        NSApp.mainMenu = menu
        for (index, name) in ["A", "B"].enumerated() {
            let window = NSWindow(contentRect: NSRect(x: area.minX + 40 + CGFloat(index) * 460, y: area.maxY - 360, width: 420, height: 300),
                                  styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
            window.title = "Activity \(name)"
            window.isReleasedWhenClosed = false
            let field = NSTextField(string: "field \(name)")
            field.setAccessibilityIdentifier("activity.field.\(name.lowercased())")
            field.widthAnchor.constraint(equalToConstant: 260).isActive = true
            let button = NSButton(title: "Press \(name)", target: self, action: #selector(press(_:)))
            button.tag = index
            button.setAccessibilityIdentifier("activity.press.\(name.lowercased())")
            let stack = NSStackView(views: [field, button])
            stack.orientation = .vertical
            stack.alignment = .leading
            stack.edgeInsets = NSEdgeInsets(top: 24, left: 24, bottom: 24, right: 24)
            window.contentView = stack
            window.orderFront(nil)
            windows.append(window)
            fields.append(field)
        }
        windows[0].makeFirstResponder(fields[0])
        write()
        let timer = Timer(timeInterval: 0.05, repeats: true) { [weak self] _ in self?.poll() }
        RunLoop.main.add(timer, forMode: .common)
        NotificationCenter.default.addObserver(forName: NSControl.textDidChangeNotification, object: nil, queue: .main) { [weak self] _ in self?.write() }
    }
    @objc func press(_ sender: NSButton) { presses[sender.tag] += 1; write() }
    func poll() {
        let directory = (statePath as NSString).deletingLastPathComponent
        let prefix = (statePath as NSString).lastPathComponent + ".cmd."
        let names = ((try? FileManager.default.contentsOfDirectory(atPath: directory)) ?? []).filter { $0.hasPrefix(prefix) && !processed.contains($0) }.sorted()
        for name in names {
            processed.insert(name)
            let command = (try? String(contentsOfFile: "\(directory)/\(name)", encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            switch command {
            case "cover":
                let window = NSWindow(contentRect: windows[0].frame, styleMask: [.titled], backing: .buffered, defer: false)
                window.title = "Activity Cover"
                window.isReleasedWhenClosed = false
                // Above window A (and the agent cursor ordered above it) without activating the app.
                window.orderFrontRegardless()
                cover = window
            case "uncover":
                cover?.orderOut(nil); cover = nil
            case "front":
                // In front of other windows without activating the app, only for the coverage check.
                for window in windows { window.orderFrontRegardless() }
            case "back":
                for window in windows { window.orderBack(nil) }
            default: break
            }
            write()
        }
        write()
    }
    func write() {
        guard !statePath.isEmpty else { return }
        let state: [String: Any] = ["pid": Int(getpid()), "windows": windows.map(\.windowNumber), "cover": cover?.windowNumber ?? 0,
                                    "presses": presses, "values": fields.map(\.stringValue), "active": NSApp.isActive]
        if let data = try? JSONSerialization.data(withJSONObject: state) { try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic) }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = ActivityFixture()
app.delegate = delegate
app.run()
