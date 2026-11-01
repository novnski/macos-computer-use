// VM-only batch fixture: a one-shot filesystem barrier inside a real AX window read.
import AppKit
import Foundation

final class GenerationWindow: NSWindow {
    var statePath = ""
    override func accessibilityRole() -> NSAccessibility.Role? {
        let fm = FileManager.default
        let arm = statePath + ".arm"
        if !statePath.isEmpty, (try? fm.removeItem(atPath: arm)) != nil {
            let entered = Date().timeIntervalSince1970 * 1000
            let enteredData = try? JSONSerialization.data(withJSONObject: ["enteredAt": entered])
            try? enteredData?.write(to: URL(fileURLWithPath: statePath + ".entered"), options: .atomic)
            let deadline = Date().addingTimeInterval(4)
            while !fm.fileExists(atPath: statePath + ".release") && Date() < deadline {
                Thread.sleep(forTimeInterval: 0.01)
            }
            let released = fm.fileExists(atPath: statePath + ".release")
            let doneData = try? JSONSerialization.data(withJSONObject: [
                "enteredAt": entered, "finishedAt": Date().timeIntervalSince1970 * 1000, "released": released,
            ])
            try? doneData?.write(to: URL(fileURLWithPath: statePath + ".done"), options: .atomic)
        }
        return super.accessibilityRole()
    }
}

final class GenerationFixture: NSObject, NSApplicationDelegate {
    let statePath = CommandLine.arguments.dropFirst().first ?? ""
    var window: GenerationWindow!
    var count = 0
    var events: [[String: Any]] = []
    let label = NSTextField(labelWithString: "Count: 0")
    func applicationDidFinishLaunching(_ notification: Notification) {
        let appMenu = NSMenuItem()
        appMenu.submenu = NSMenu()
        appMenu.submenu?.addItem(withTitle: "Quit", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let menu = NSMenu()
        menu.addItem(appMenu)
        NSApp.mainMenu = menu
        let area = NSScreen.screens.first { !NSMouseInRect(NSEvent.mouseLocation, $0.frame, false) }?.visibleFrame
            ?? NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
        window = GenerationWindow(contentRect: NSRect(x: area.minX + 60, y: area.maxY - 330, width: 380, height: 230),
            styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Batch Generation Fixture"
        window.statePath = statePath
        window.isReleasedWhenClosed = false
        let increment = NSButton(title: "Increment", target: self, action: #selector(incrementCount))
        increment.setAccessibilityIdentifier("generation.increment")
        label.setAccessibilityIdentifier("generation.count")
        let content = NSStackView(views: [increment, label])
        content.orientation = .vertical
        content.alignment = .leading
        content.spacing = 12
        content.edgeInsets = NSEdgeInsets(top: 20, left: 20, bottom: 20, right: 20)
        window.contentView = content
        window.makeKeyAndOrderFront(nil)
        record("launched")
    }
    @objc func incrementCount() { count += 1; label.stringValue = "Count: \(count)"; record("increment") }
    func record(_ name: String) {
        events.append(["name": name, "at": Date().timeIntervalSince1970 * 1000])
        guard !statePath.isEmpty, let data = try? JSONSerialization.data(withJSONObject: [
            "pid": Int(ProcessInfo.processInfo.processIdentifier), "count": count, "events": events,
        ]) else { return }
        try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic)
    }
}
let app = NSApplication.shared
let delegate = GenerationFixture()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
