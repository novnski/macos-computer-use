import AppKit
import Foundation

// A real AX string whose public 4,000-character prefix never changes. When armed, the first
// getter returns suffix A and switches the backing value to suffix B before returning.
let statePath = CommandLine.arguments.dropFirst().first(where: { !$0.hasPrefix("-") }) ?? ""
if statePath.isEmpty { exit(2) }

final class LongValueView: NSView {
    weak var owner: Fixture?
    let prefix = String(repeating: "q", count: 4_000)
    var suffix = "A"
    var firstSuffix = ""
    var armed = false
    var reads = 0
    var switches = 0
    var groupArmed = false
    var groupSwitches = 0
    var retiredGroups: [NSAccessibilityElement] = []
    lazy var group: NSAccessibilityElement = makeGroup()

    private func makeGroup() -> NSAccessibilityElement {
        let element = NSAccessibilityElement.element(withRole: .group, frame: .zero,
            label: "fixture-private-group-marker-7db2", parent: self) as! NSAccessibilityElement
        element.setAccessibilityFrameInParentSpace(NSRect(x: 5, y: 5, width: 15, height: 15))
        element.setAccessibilityChildren([])
        return element
    }

    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .textField }
    override func accessibilityLabel() -> String? { "Long value fingerprint" }
    override func accessibilityIdentifier() -> String { "fingerprint-long-value" }
    override func accessibilityChildren() -> [Any]? { [group] }
    override func accessibilityValue() -> Any? {
        let returned = prefix + suffix
        reads += 1
        if armed {
            firstSuffix = suffix
            suffix = "B"
            switches += 1
            armed = false
            needsDisplay = true
        }
        if groupArmed {
            retiredGroups.append(group)
            group = makeGroup()
            groupSwitches += 1
            groupArmed = false
        }
        owner?.writeState()
        return returned
    }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.white.setFill()
        bounds.fill()
        let label = "Long value revision \(suffix)" as NSString
        label.draw(at: NSPoint(x: 12, y: 20), withAttributes: [.font: NSFont.systemFont(ofSize: 18)])
    }
}

final class Fixture: NSObject, NSApplicationDelegate {
    var window: NSWindow!
    let value = LongValueView(frame: NSRect(x: 30, y: 100, width: 400, height: 70))
    var clicks = 0

    func applicationDidFinishLaunching(_ notification: Notification) {
        let bar = NSMenu()
        let appItem = NSMenuItem()
        appItem.submenu = NSMenu(title: "Fingerprint Fixture")
        bar.addItem(appItem)
        let actionsItem = NSMenuItem(title: "Actions", action: nil, keyEquivalent: "")
        let actions = NSMenu(title: "Actions")
        actions.autoenablesItems = false
        let command = NSMenuItem(title: "Increment Fingerprint", action: #selector(increment), keyEquivalent: "")
        command.target = self
        command.isEnabled = true
        actions.addItem(command)
        actionsItem.submenu = actions
        bar.addItem(actionsItem)
        NSApp.mainMenu = bar
        let mouse = NSEvent.mouseLocation
        let screen = NSScreen.screens.first { !NSMouseInRect(mouse, $0.frame, false) } ?? NSScreen.main ?? NSScreen.screens[0]
        let area = screen.visibleFrame
        window = NSWindow(contentRect: NSRect(x: area.minX + 100, y: area.minY + 100, width: 480, height: 220), styleMask: [.titled], backing: .buffered, defer: false)
        window.title = "Perception fingerprint fixture"
        window.isReleasedWhenClosed = false
        value.owner = self
        window.contentView?.addSubview(value)
        let button = NSButton(title: "Fingerprint counter", target: self, action: #selector(increment))
        button.frame = NSRect(x: 30, y: 35, width: 180, height: 32)
        button.setAccessibilityIdentifier("fingerprint-counter")
        window.contentView?.addSubview(button)
        window.orderFrontRegardless()
        Timer.scheduledTimer(withTimeInterval: 0.03, repeats: true) { [weak self] _ in
            guard let self, let command = try? String(contentsOfFile: statePath + ".cmd", encoding: .utf8) else { return }
            try? FileManager.default.removeItem(atPath: statePath + ".cmd")
            switch command.trimmingCharacters(in: .whitespacesAndNewlines) {
            case "arm":
                self.value.suffix = "A"
                self.value.firstSuffix = ""
                self.value.armed = true
                self.value.reads = 0
                self.value.switches = 0
                self.writeState()
            case "arm-group":
                self.value.groupArmed = true
                self.value.groupSwitches = 0
                self.writeState()
            case "quit":
                self.writeState()
                NSApp.terminate(nil)
                return
            default: break
            }
        }
        writeState()
    }
    @objc func increment() { clicks += 1; writeState() }
    func writeState() {
        let state: [String: Any] = [
            "pid": Int(getpid()), "armed": value.armed, "reads": value.reads,
            "switches": value.switches, "groupArmed": value.groupArmed,
            "groupSwitches": value.groupSwitches, "prefixLength": value.prefix.count,
            "firstSuffix": value.firstSuffix, "currentSuffix": value.suffix, "clicks": clicks,
        ]
        if let data = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]) {
            try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic)
        }
    }
}

let app = NSApplication.shared
let fixture = Fixture()
app.delegate = fixture
app.setActivationPolicy(.regular)
app.run()
