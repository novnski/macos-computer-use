// System UI E2E fixture: an LSUIElement accessory app that owns two status items.
//   - "DUM" (AX description "DU SysUI Menu"): a static NSMenu (two recording items, a submenu, a
//     disabled item and an item retitled in menuWillOpen, so a test can tell an opened menu).
//   - "DUA" (AX description "DU SysUI Action"): a button without a menu that records each press.
// Usage: system-ui-fixture <state.json>. The fixture rewrites the state file after every change.
// A ".cmd" file next to it containing "quit" terminates it; "slow" makes the next menu open
// 1.2 s late (menuWillOpen blocks), which leaves a window for external input while it opens.
import AppKit

let statePath = CommandLine.arguments.dropFirst().first ?? NSTemporaryDirectory() + "system-ui-fixture.json"

final class SystemUIFixture: NSObject, NSApplicationDelegate, NSMenuDelegate {
    var menuItem: NSStatusItem!
    var actionItem: NSStatusItem!
    var selections: [[String: Any]] = []
    var buttonPresses = 0
    var menuOpens = 0
    var menuCloses = 0
    var menuOpen = false
    var activations = 0
    var dynamicItem: NSMenuItem!
    var commandTimer: Timer?
    var slowNextOpen = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            self?.activations += 1; self?.write()
        }
        menuItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        menuItem.autosaveName = "dev.novnski.macos-computer-use.fixture.system-ui.menu"
        if let button = menuItem.button {
            button.title = "DUM"
            button.toolTip = "macOS Computer Use system UI fixture menu"
            button.identifier = NSUserInterfaceItemIdentifier("dev.novnski.macos-computer-use.fixture.system-ui.menu")
            button.setAccessibilityLabel("DU SysUI Menu")
        }
        let menu = NSMenu(title: "DU SysUI Menu")
        menu.autoenablesItems = false
        menu.delegate = self
        menu.addItem(recording("Record Alpha"))
        menu.addItem(recording("Record Beta"))
        menu.addItem(.separator())
        let more = NSMenuItem(title: "More", action: nil, keyEquivalent: "")
        let submenu = NSMenu(title: "More")
        submenu.autoenablesItems = false
        submenu.addItem(recording("Record Nested"))
        more.submenu = submenu
        menu.addItem(more)
        let disabled = recording("Disabled Item")
        disabled.isEnabled = false
        menu.addItem(disabled)
        dynamicItem = recording("Never Opened")
        menu.addItem(dynamicItem)
        menuItem.menu = menu

        actionItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        actionItem.autosaveName = "dev.novnski.macos-computer-use.fixture.system-ui.action"
        if let button = actionItem.button {
            button.title = "DUA"
            button.toolTip = "macOS Computer Use system UI fixture action"
            button.identifier = NSUserInterfaceItemIdentifier("dev.novnski.macos-computer-use.fixture.system-ui.action")
            button.setAccessibilityLabel("DU SysUI Action")
            button.target = self
            button.action = #selector(buttonPressed)
        }
        commandTimer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { _ in
            if let text = try? String(contentsOfFile: statePath + ".cmd", encoding: .utf8), !text.isEmpty {
                try? FileManager.default.removeItem(atPath: statePath + ".cmd")
                if text.contains("quit") { NSApp.terminate(nil) }
                if text.contains("slow") { self.slowNextOpen = true; self.write() }
            }
        }
        write()
    }
    func recording(_ title: String) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: #selector(record(_:)), keyEquivalent: "")
        item.target = self
        return item
    }
    @objc func record(_ sender: NSMenuItem) {
        selections.append(["title": sender.title, "at": Date().timeIntervalSince1970, "menuOpen": menuOpen, "active": NSApp.isActive])
        write()
    }
    @objc func buttonPressed() {
        buttonPresses += 1
        write()
    }
    func menuWillOpen(_ menu: NSMenu) {
        guard menu === menuItem.menu else { return }
        // The VM E2E observes this marker before cancelling the in-flight AX read.
        if slowNextOpen { slowNextOpen = false; write(); Thread.sleep(forTimeInterval: 1.2) }
        menuOpens += 1; menuOpen = true
        dynamicItem.title = "Opened \(menuOpens)"
        write()
    }
    func menuDidClose(_ menu: NSMenu) {
        guard menu === menuItem.menu else { return }
        menuCloses += 1; menuOpen = false
        write()
    }
    func write() {
        let state: [String: Any] = [
            "pid": Int(getpid()), "selections": selections, "buttonPresses": buttonPresses,
            "menuOpens": menuOpens, "menuCloses": menuCloses, "menuOpen": menuOpen,
            "activations": activations, "isActive": NSApp.isActive,
            "statusItemsVisible": [menuItem?.isVisible ?? false, actionItem?.isVisible ?? false],
            "slowPending": slowNextOpen,
        ]
        if let data = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]) {
            try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic)
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = SystemUIFixture()
app.delegate = delegate
app.run()
