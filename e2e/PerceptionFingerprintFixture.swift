import AppKit
import Foundation

// A real AX string whose public 4,000-character prefix never changes. When armed, the first
// getter changes the backing suffix before returning. It stays armed through capture retries.
let statePath = CommandLine.arguments.dropFirst().first(where: { !$0.hasPrefix("-") }) ?? ""
if statePath.isEmpty { exit(2) }

// One row of a stand-in title-bar subtree. macOS 27 publishes the real AXGroups on AppKit's own
// schedule, so a test cannot trigger them. This control declares the title-bar subrole instead,
// and the same value getter moves the tree between the two reads of a pair.
class ChurnNode: NSView {
    let churnRole: NSAccessibility.Role
    var churnLabel: String?
    var churnChildren: [ChurnNode] = []

    init(_ role: NSAccessibility.Role, label: String? = nil, frame: NSRect) {
        churnRole = role
        churnLabel = label
        super.init(frame: frame)
    }
    required init?(coder: NSCoder) { return nil }
    func add(_ child: ChurnNode) {
        churnChildren.append(child)
        addSubview(child)
    }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { churnRole }
    override func accessibilityLabel() -> String? { churnLabel }
    override func accessibilityChildren() -> [Any]? { churnChildren }
    // Stated here so a frame outside the parent is reported as it is, never clipped.
    override func accessibilityFrame() -> NSRect {
        guard let window else { return .zero }
        return window.convertToScreen(convert(bounds, to: nil))
    }
}

final class ChurnAnchor: ChurnNode {
    override func accessibilitySubrole() -> NSAccessibility.Subrole? { .zoomButton }
    override func accessibilityIdentifier() -> String { "fingerprint-titlebar-anchor" }
}

final class LongValueView: NSView {
    weak var owner: Fixture?
    var extras: [ChurnNode] = []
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
    override func accessibilityChildren() -> [Any]? {
        var rows: [Any] = [group]
        rows.append(contentsOf: extras)
        return rows
    }
    override func accessibilityValue() -> Any? {
        let returned = prefix + suffix
        reads += 1
        if armed {
            if switches == 0 { firstSuffix = suffix }
            switches += 1
            suffix = "revision-\(switches)"
            needsDisplay = true
        }
        if groupArmed {
            retiredGroups.append(group)
            group = makeGroup()
            groupSwitches += 1
        }
        owner?.valueRead()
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
    let anchor = ChurnAnchor(.button, frame: NSRect(x: 230, y: 35, width: 60, height: 32))
    var homeOrigin = NSPoint.zero
    var churnMode = ""
    var churnRepeating = false
    var churnFires = 0
    var churnReads = 0
    var clicks = 0

    let churnMarker = "fixture-private-group-marker-7db2"
    func outerGroup(label: String? = nil) -> ChurnNode {
        ChurnNode(.group, label: label, frame: NSRect(x: 4, y: 4, width: 40, height: 24))
    }
    func innerGroup() -> ChurnNode {
        ChurnNode(.group, frame: NSRect(x: 2, y: 2, width: 20, height: 12))
    }
    func resetChurn(seed: Int = 0) {
        anchor.churnChildren.forEach { $0.removeFromSuperview() }
        anchor.churnChildren = []
        anchor.churnLabel = nil
        value.extras.forEach { $0.removeFromSuperview() }
        value.extras = []
        value.suffix = "A"
        value.needsDisplay = true
        window.setFrameOrigin(homeOrigin)
        churnMode = ""
        churnRepeating = false
        churnFires = 0
        churnReads = 0
        for _ in 0..<seed { anchor.add(outerGroup()) }
    }
    // The anchor is walked before the value view, so its whole subtree was read in this pass. The
    // value view's own children were read just before this getter ran.
    func valueRead() {
        churnReads += 1
        guard !churnMode.isEmpty else { return }
        let mode = churnMode
        if !churnRepeating { churnMode = "" }
        churnFires += 1
        switch mode {
        case "gain-group": anchor.add(outerGroup())
        case "gain-nested": anchor.churnChildren.first?.add(innerGroup())
        case "gain-chain":
            let outer = outerGroup()
            outer.add(innerGroup())
            anchor.add(outer)
        case "gain-labelled": anchor.add(outerGroup(label: churnMarker))
        case "gain-button":
            anchor.add(ChurnNode(.button, frame: NSRect(x: 4, y: 4, width: 40, height: 24)))
        case "gain-outside":
            let extra = ChurnNode(.group, frame: NSRect(x: 30, y: 5, width: 15, height: 15))
            value.extras.append(extra)
            value.addSubview(extra)
        case "gain-off-button":
            anchor.add(ChurnNode(.group, frame: NSRect(x: 70, y: 4, width: 40, height: 24)))
        case "remove":
            anchor.churnChildren.first?.removeFromSuperview()
            if churnRepeating {
                if !anchor.churnChildren.isEmpty { anchor.churnChildren.removeFirst() }
            } else {
                anchor.churnChildren.removeAll()
            }
        case "anchor-label":
            anchor.churnLabel = churnRepeating ? "\(churnMarker)-\(churnFires)" : churnMarker
            anchor.add(outerGroup())
        case "gain-with-value":
            anchor.add(outerGroup())
            value.suffix = churnRepeating ? "churn-\(churnFires)" : "B"
            value.needsDisplay = true
        case "reorder":
            anchor.churnChildren.reverse()
            anchor.add(outerGroup())
        case "gain-with-geometry":
            anchor.add(outerGroup())
            let revision = churnRepeating ? CGFloat(churnFires) : 1
            window.setFrameOrigin(NSPoint(x: homeOrigin.x + 13 * revision, y: homeOrigin.y - 9 * revision))
        default: break
        }
    }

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
        homeOrigin = window.frame.origin
        value.owner = self
        window.contentView?.addSubview(anchor)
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
            case "disarm":
                self.value.armed = false
                self.writeState()
            case "disarm-group":
                self.value.groupArmed = false
                self.writeState()
            case "arm-group":
                self.value.groupArmed = true
                self.value.groupSwitches = 0
                self.writeState()
            case "quit":
                self.writeState()
                NSApp.terminate(nil)
                return
            case let text where text.hasPrefix("churn-seed:"):
                self.resetChurn(seed: Int(text.dropFirst("churn-seed:".count)) ?? 0)
                self.writeState()
            case "churn-disarm":
                self.churnMode = ""
                self.churnRepeating = false
                self.writeState()
            case let text where text.hasPrefix("churn-repeat:"):
                self.churnMode = String(text.dropFirst("churn-repeat:".count))
                self.churnRepeating = true
                self.churnFires = 0
                self.churnReads = 0
                self.writeState()
            case let text where text.hasPrefix("churn:"):
                self.churnRepeating = false
                self.churnMode = String(text.dropFirst("churn:".count))
                self.churnFires = 0
                self.churnReads = 0
                self.writeState()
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
            "churnMode": churnMode, "churnRepeating": churnRepeating,
            "churnFires": churnFires, "churnReads": churnReads,
            "churnChildren": anchor.churnChildren.count,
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
