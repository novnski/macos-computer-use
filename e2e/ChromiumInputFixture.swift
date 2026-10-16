// AppKit fixture for e2e/chromium-input.ts: a multiple-selection NSTableView, a link-style
// button whose meaning changes with ⌘ (like "open in new tab"), and a plain button. A second
// instance (argv[2] = "cover") provides a window that covers the Chrome window for the occlusion
// cases. It never activates itself and never enters full screen; the test launches it with
// `open -g -n`. State is written to argv[1]; commands are read from argv[1] + ".cmd".
import AppKit
import Foundation

var mouseEvents: [[String: Any]] = []
final class RecordingWindow: NSWindow {
    override func sendEvent(_ event: NSEvent) {
        if [.leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp].contains(event.type) {
            mouseEvents.append(["type": Int(event.type.rawValue), "command": event.modifierFlags.contains(.command),
                                "x": event.locationInWindow.x, "y": event.locationInWindow.y,
                                "appActive": NSApp.isActive, "keyWindow": isKeyWindow, "clickCount": event.clickCount])
            mouseEvents = Array(mouseEvents.suffix(40))
        }
        super.sendEvent(event)
    }
}

final class Fixture: NSObject, NSApplicationDelegate, NSTableViewDataSource, NSTableViewDelegate {
    let statePath = CommandLine.arguments.dropFirst().first ?? ""
    let role = CommandLine.arguments.dropFirst(2).first ?? "target"
    var window: NSWindow!
    let table = NSTableView()
    var presses: [[String: Any]] = []
    var links: [[String: Any]] = []
    var previous = ""
    var activations = 0
    let rows = ["Row 1", "Row 2", "Row 3", "Row 4", "Row 5"]

    func applicationDidFinishLaunching(_ notification: Notification) {
        window = RecordingWindow(contentRect: NSRect(x: 900, y: 200, width: 420, height: 420), styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        window.title = role == "cover" ? "Chromium Input Cover" : "Chromium Input Fixture"
        window.isReleasedWhenClosed = false
        let content = window.contentView!
        let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("name"))
        column.width = 300
        column.title = "Name"
        table.addTableColumn(column)
        table.allowsMultipleSelection = true
        table.dataSource = self
        table.delegate = self
        table.rowHeight = 28
        table.setAccessibilityLabel("Fixture list")
        let scroll = NSScrollView(frame: NSRect(x: 20, y: 170, width: 380, height: 200))
        scroll.documentView = table
        scroll.hasVerticalScroller = true
        scroll.autoresizingMask = [.minYMargin]
        content.addSubview(scroll)
        let link = NSButton(title: "Open link", target: self, action: #selector(openLink))
        link.isBordered = false
        link.attributedTitle = NSAttributedString(string: "Open link", attributes: [.foregroundColor: NSColor.linkColor, .underlineStyle: NSUnderlineStyle.single.rawValue, .font: NSFont.systemFont(ofSize: 16)])
        link.frame = NSRect(x: 20, y: 110, width: 160, height: 32)
        link.autoresizingMask = [.minYMargin]
        content.addSubview(link)
        let press = NSButton(title: "Press", target: self, action: #selector(pressed))
        press.bezelStyle = .rounded
        press.frame = NSRect(x: 220, y: 110, width: 140, height: 32)
        press.autoresizingMask = [.minYMargin]
        content.addSubview(press)
        // argv[3] = "x y width height" (top-left screen coordinates): shown there at launch as the
        // app's key window, without activating the app. With only orderFront (at launch or later),
        // AX listed no windows for this never-active app (kAXWindows empty, main window -25212).
        // Without argv[3] the window stays hidden until "cover".
        if let placement = CommandLine.arguments.dropFirst(3).first, let rect = frame(placement.split(separator: " ").map(String.init)) {
            window.setFrame(rect, display: false)
            window.makeKeyAndOrderFront(nil)
        }
        NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in self?.activations += 1 }
        Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { [weak self] _ in self?.tick() }
    }
    func numberOfRows(in tableView: NSTableView) -> Int { rows.count }
    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        let label = NSTextField(labelWithString: rows[row])
        label.font = .systemFont(ofSize: 15)
        return label
    }
    func modifiers() -> [String: Any] {
        let flags = NSApp.currentEvent?.modifierFlags ?? []
        return ["command": flags.contains(.command), "shift": flags.contains(.shift), "appActive": NSApp.isActive, "keyWindow": window.isKeyWindow]
    }
    // Real apps open a link in a new background tab/window when ⌘ is held.
    @objc func openLink() { var entry = modifiers(); entry["meaning"] = (entry["command"] as? Bool == true) ? "open_in_new_tab" : "open"; links.append(entry) }
    @objc func pressed() { presses.append(modifiers()) }
    /// Top-left screen coordinates (like CGWindow bounds) to an AppKit frame.
    func frame(_ parts: [String]) -> NSRect? {
        let values = parts.compactMap(Double.init)
        guard values.count == 4 else { return nil }
        let height = NSScreen.screens.first?.frame.height ?? 0
        return NSRect(x: values[0], y: height - values[1] - values[3], width: values[2], height: values[3])
    }
    func tick() {
        if let text = try? String(contentsOfFile: statePath + ".cmd", encoding: .utf8), !text.isEmpty {
            try? FileManager.default.removeItem(atPath: statePath + ".cmd")
            for line in text.split(separator: "\n") {
                let parts = line.split(separator: " ").map(String.init)
                switch parts.first {
                case "frame": if let rect = frame(Array(parts.dropFirst())) { window.setFrame(rect, display: true) }
                // Cover another window: in front of its level without activating this app.
                case "cover": if let rect = frame(Array(parts.dropFirst())) { window.setFrame(rect, display: true); window.orderFrontRegardless() }
                case "hide": window.orderOut(nil)
                case "show": window.orderFront(nil)
                case "select":
                    if parts.count > 1, parts[1] != "none" { table.selectRowIndexes(IndexSet(parts[1].split(separator: ",").compactMap { Int($0) }), byExtendingSelection: false) }
                    else { table.deselectAll(nil) }
                case "reset": presses = []; links = []; mouseEvents = []
                case "quit": NSApp.terminate(nil)
                default: break
                }
            }
        }
        let frame = window.frame
        let height = NSScreen.screens.first?.frame.height ?? 0
        // Screens in top-left coordinates and the global front-to-back order of on-screen windows,
        // so the test can detect a target window raised without activation.
        let screens = NSScreen.screens.map { ["x": $0.frame.minX, "y": height - $0.frame.maxY, "width": $0.frame.width, "height": $0.frame.height] }
        // CGWindowList spans every display; NSWindow.windowNumbers omitted this window on the secondary one.
        let order = ((CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]]) ?? [])
            .filter { ($0[kCGWindowLayer as String] as? Int) == 0 }.compactMap { $0[kCGWindowNumber as String] as? Int }.prefix(120)
        let pointer = NSEvent.mouseLocation
        let state: [String: Any] = ["pid": Int(getpid()), "frontmost": NSApp.isActive, "keyWindow": window.isKeyWindow,
            "pointer": ["x": pointer.x, "y": height - pointer.y],
            "windowNumber": window.windowNumber, "visible": window.isVisible, "activations": activations, "screens": screens, "zOrder": Array(order),
            "frame": ["x": frame.minX, "y": height - frame.maxY, "width": frame.width, "height": frame.height],
            "selection": Array(table.selectedRowIndexes), "presses": presses, "links": links, "mouse": mouseEvents]
        if let bytes = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]), let text = String(data: bytes, encoding: .utf8), text != previous {
            try? bytes.write(to: URL(fileURLWithPath: statePath), options: .atomic)
            previous = text
        }
    }
}

let app = NSApplication.shared
let delegate = Fixture()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
