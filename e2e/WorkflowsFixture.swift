// E2E fixture for compiled workflows and teach mode (e2e/workflows.ts, e2e/teach.ts).
// Bundle dev.novnski.macos-computer-use.fixture.workflows. A small form whose layout, labels and
// identifiers change on command, so replay has to heal (identifier, name, ancestor path, OCR) or
// stop at an injected divergence. Commands arrive as files "<state>.cmd.<seq>" (tab-separated);
// every change and every save is recorded with its time in <state>.
import AppKit
import Foundation

/// A container that is an accessibility group (NSStackView alone is not an AX element).
final class Group: NSStackView {
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .group }
}

/// Drawn text that reacts to clicks but exposes nothing to Accessibility: only OCR can find it.
final class DrawnButton: NSView {
    let label: String
    let action: () -> Void
    init(_ label: String, action: @escaping () -> Void) {
        self.label = label; self.action = action
        super.init(frame: NSRect(x: 0, y: 0, width: 120, height: 32))
        setAccessibilityElement(false)
        translatesAutoresizingMaskIntoConstraints = false
        widthAnchor.constraint(equalToConstant: 120).isActive = true
        heightAnchor.constraint(equalToConstant: 32).isActive = true
    }
    required init?(coder: NSCoder) { nil }
    override func isAccessibilityElement() -> Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.white.setFill()
        NSBezierPath(roundedRect: bounds.insetBy(dx: 1, dy: 1), xRadius: 6, yRadius: 6).fill()
        NSColor.black.setStroke()
        NSBezierPath(roundedRect: bounds.insetBy(dx: 1, dy: 1), xRadius: 6, yRadius: 6).stroke()
        let text = NSAttributedString(string: label, attributes: [.font: NSFont.systemFont(ofSize: 17, weight: .semibold), .foregroundColor: NSColor.black])
        let size = text.size()
        text.draw(at: NSPoint(x: (bounds.width - size.width) / 2, y: (bounds.height - size.height) / 2))
    }
    override func mouseDown(with event: NSEvent) { action() }
}

final class WorkflowsFixture: NSObject, NSApplicationDelegate {
    let statePath = CommandLine.arguments.dropFirst().first ?? ""
    var window: NSWindow!
    var duplicateWindow: NSWindow?
    var duplicateStatus: NSTextField?
    var primaryArchiveCount = 0
    var duplicateArchiveCount = 0
    var mode = "normal"
    var events: [[String: Any]] = []
    var processed = Set<String>()
    var nameField: NSTextField!
    var cityField: NSTextField!
    var password: NSSecureTextField!
    var subscribe: NSButton!
    var titleOnly: NSButton?
    var status: NSTextField!
    lazy var screen: NSScreen? = NSScreen.screens.first { !NSMouseInRect(NSEvent.mouseLocation, $0.frame, false) } ?? NSScreen.screens.first
    var area: NSRect { screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800) }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let menu = NSMenu()
        let item = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Quit", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        item.submenu = appMenu
        menu.addItem(item)
        let formItem = NSMenuItem()
        let formMenu = NSMenu(title: "Form")
        formMenu.addItem(withTitle: "Clear Form", action: #selector(clearForm), keyEquivalent: "")
        formMenu.items.last?.target = self
        formItem.submenu = formMenu
        menu.addItem(formItem)
        NSApp.mainMenu = menu
        window = NSWindow(contentRect: NSRect(x: area.minX + 60, y: area.maxY - 480, width: 560, height: 400),
            styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false)
        window.title = "Workflow Fixture"
        window.isReleasedWhenClosed = false
        build()
        window.makeKeyAndOrderFront(nil)
        record("launched")
        if !statePath.isEmpty {
            let timer = Timer(timeInterval: 0.02, repeats: true) { [weak self] _ in self?.poll() }
            RunLoop.main.add(timer, forMode: .common)
        }
    }

    func label(_ text: String) -> NSTextField { NSTextField(labelWithString: text) }
    func group(_ id: String, _ views: [NSView], vertical: Bool = true) -> Group {
        let stack = Group(views: views)
        stack.orientation = vertical ? .vertical : .horizontal
        stack.alignment = vertical ? .leading : .centerY
        stack.spacing = 8
        stack.setAccessibilityIdentifier(id)
        return stack
    }

    /// Builds the window for the current mode. Values typed so far survive a rebuild.
    func build() {
        let keep = (nameField?.stringValue ?? "", cityField?.stringValue ?? "", subscribe?.state ?? .off, status?.stringValue ?? "Idle")
        let ids = mode == "reid" || mode == "path" ? "v2" : "workflow"
        let relabel = mode == "relabel" || mode == "path"
        nameField = NSTextField(string: keep.0)
        nameField.setAccessibilityIdentifier("\(ids).name")
        nameField.setAccessibilityLabel(relabel ? "Full name" : "Name")
        nameField.placeholderString = relabel ? "Full name" : "Name"
        nameField.widthAnchor.constraint(equalToConstant: 240).isActive = true
        cityField = NSTextField(string: keep.1)
        cityField.setAccessibilityIdentifier("\(ids).city")
        cityField.setAccessibilityLabel(relabel ? "Town" : "City")
        cityField.placeholderString = relabel ? "Town" : "City"
        cityField.widthAnchor.constraint(equalToConstant: 240).isActive = true
        password = NSSecureTextField(string: "")
        password.setAccessibilityIdentifier("\(ids).password")
        password.setAccessibilityLabel("Password")
        password.widthAnchor.constraint(equalToConstant: 240).isActive = true
        subscribe = NSButton(checkboxWithTitle: relabel ? "Newsletter" : "Subscribe", target: self, action: #selector(toggled))
        subscribe.setAccessibilityIdentifier("\(ids).subscribe")
        subscribe.state = keep.2
        status = label(keep.3)
        status.setAccessibilityIdentifier("workflow.status")
        let saveTitle = relabel ? (mode == "path" ? "OK" : "Submit") : "Save"
        let save = NSButton(title: saveTitle, target: self, action: #selector(saved))
        save.setAccessibilityIdentifier("\(ids).save")
        let archive = DrawnButton("Archive") { [weak self] in self?.archived() }
        titleOnly = nil
        var actions: [NSView]
        switch mode {
        case "ocr": actions = [DrawnButton("Save") { [weak self] in self?.saved() }, archive]
        case "missing": actions = [archive]
        case "duplicate":
            let first = NSButton(title: "Save", target: self, action: #selector(saved))
            let second = NSButton(title: "Save", target: self, action: #selector(savedTwice))
            actions = [group("dup.a", [first], vertical: false), group("dup.b", [second], vertical: false), archive]
        case "relabel": actions = [group("workflow.extra", [save], vertical: false), archive]
        case "title_only":
            let control = NSButton(checkboxWithTitle: "Change label", target: self, action: #selector(titleOnlyChanged(_:)))
            control.setAccessibilityIdentifier("workflow.title-only")
            control.state = .off
            titleOnly = control
            actions = [control, save, archive]
        default: actions = [save, archive]
        }
        let nameRow = group("\(ids).name-row", [label(relabel ? "Full name" : "Name"), nameField], vertical: false)
        let cityRow = group("\(ids).city-row", [label(relabel ? "Town" : "City"), cityField], vertical: false)
        let passwordRow = group("\(ids).password-row", [label("Password"), password], vertical: false)
        let rows: [NSView] = mode == "reid" ? [cityRow, nameRow, passwordRow, subscribe] : [nameRow, cityRow, passwordRow, subscribe]
        let form = group("\(ids).form", rows)
        let buttons = group("\(ids).actions", actions, vertical: false)
        let content: [NSView]
        if mode == "duplicate_labels" { content = [label("Name"), label("Name"), form, buttons, status] }
        else { content = mode == "reid" ? [buttons, form, status] : [form, buttons, status] }
        let root = group("\(ids).root", content)
        root.edgeInsets = NSEdgeInsets(top: 20, left: 20, bottom: 20, right: 20)
        window.contentView = root
        record("layout", ["mode": mode])
    }

    @objc func toggled() { record("toggled", ["state": subscribe.state == .on]) }
    @objc func titleOnlyChanged(_ sender: NSButton) {
        sender.state = .off
        sender.title = "Renamed label"
        record("title_only", ["title": sender.title, "value": sender.state.rawValue])
    }
    @objc func saved() {
        let text = mode == "fail" ? "Error: disk full" : "Saved: \(nameField.stringValue) from \(cityField.stringValue)"
        status.stringValue = text
        record("saved", ["status": text, "name": nameField.stringValue, "city": cityField.stringValue, "subscribed": subscribe.state == .on])
    }
    @objc func savedTwice() { saved() }
    @objc func clearForm() {
        nameField.stringValue = ""; cityField.stringValue = ""; subscribe.state = .off; status.stringValue = "Cleared"
        record("cleared")
    }
    func archived(_ source: String = "primary") {
        if source == "primary" {
            primaryArchiveCount += 1
            status.stringValue = "Archived"
        } else {
            duplicateArchiveCount += 1
            duplicateStatus?.stringValue = "Archived"
        }
        record("archived", ["window": source])
    }

    func openDuplicateWindow() {
        guard duplicateWindow == nil else { record("duplicate_opened", ["alreadyOpen": true]); return }
        let frame = NSRect(x: max(area.minX, area.maxX - 320), y: area.maxY - 270, width: 300, height: 200)
        let duplicate = NSWindow(contentRect: frame, styleMask: [.titled, .closable], backing: .buffered, defer: false)
        duplicate.title = window.title
        duplicate.isReleasedWhenClosed = false
        let state = label("Idle")
        let archive = DrawnButton("Archive") { [weak self] in self?.archived("duplicate") }
        let content = group("workflow.duplicate", [archive, state])
        content.edgeInsets = NSEdgeInsets(top: 20, left: 20, bottom: 20, right: 20)
        duplicate.contentView = content
        duplicateWindow = duplicate
        duplicateStatus = state
        duplicate.orderFront(nil)
        record("duplicate_opened", ["title": duplicate.title, "windowId": duplicate.windowNumber, "visible": duplicate.isVisible])
    }

    func closeDuplicateWindow() {
        duplicateWindow?.orderOut(nil)
        duplicateWindow?.close()
        duplicateWindow = nil
        duplicateStatus = nil
        record("duplicate_closed")
    }

    func record(_ name: String, _ extra: [String: Any] = [:]) {
        var entry = extra
        entry["name"] = name
        entry["at"] = Date().timeIntervalSince1970 * 1000
        events.append(entry)
        writeState()
    }
    func writeState() {
        guard !statePath.isEmpty else { return }
        var fixtureWindows: [[String: Any]] = []
        for maybeWindow in [window, duplicateWindow] {
            if let ownedWindow = maybeWindow {
                fixtureWindows.append(["title": ownedWindow.title, "windowId": ownedWindow.windowNumber, "visible": ownedWindow.isVisible])
            }
        }
        let state: [String: Any] = ["pid": Int(getpid()), "active": NSApp.isActive, "mode": mode, "events": events,
            "fixtureWindows": fixtureWindows,
            "archiveCounts": ["primary": primaryArchiveCount, "duplicate": duplicateArchiveCount],
            "duplicateStatus": duplicateStatus?.stringValue ?? "",
            "values": ["name": nameField?.stringValue ?? "", "city": cityField?.stringValue ?? "", "status": status?.stringValue ?? "",
                       "subscribed": subscribe?.state == .on, "passwordLength": password?.stringValue.count ?? 0,
                       "titleOnlyTitle": titleOnly?.title ?? "", "titleOnlyValue": titleOnly?.state.rawValue ?? 0]]
        if let data = try? JSONSerialization.data(withJSONObject: state) { try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic) }
    }

    func poll() {
        let directory = (statePath as NSString).deletingLastPathComponent
        let prefix = (statePath as NSString).lastPathComponent + ".cmd."
        let files = ((try? FileManager.default.contentsOfDirectory(atPath: directory)) ?? [])
            .filter { $0.hasPrefix(prefix) && !processed.contains($0) }
            .sorted { (Int($0.dropFirst(prefix.count)) ?? 0) < (Int($1.dropFirst(prefix.count)) ?? 0) }
        for file in files {
            processed.insert(file)
            let path = (directory as NSString).appendingPathComponent(file)
            guard let text = try? String(contentsOfFile: path, encoding: .utf8) else { continue }
            try? FileManager.default.removeItem(atPath: path)
            let parts = text.split(separator: "\t", omittingEmptySubsequences: false).map(String.init)
            perform(parts.first ?? "", Array(parts.dropFirst()))
        }
    }

    func perform(_ name: String, _ args: [String]) {
        switch name {
        case "layout":
            mode = args.first ?? "normal"
            build()
        case "reset":
            nameField.stringValue = ""; cityField.stringValue = ""; subscribe.state = .off; status.stringValue = "Idle"; password.stringValue = ""
            record("reset")
        case "set_status":
            status.stringValue = args.first ?? ""
            record("status_changed", ["status": status.stringValue])
        case "open_duplicate_window": openDuplicateWindow()
        case "close_duplicate_window": closeDuplicateWindow()
        case "snapshot": record("snapshot", ["token": args.first ?? ""])
        case "write_state": writeState()
        case "quit": NSApp.terminate(nil)
        default: record("unknown_command", ["command": name])
        }
    }
}

let app = NSApplication.shared
let delegate = WorkflowsFixture()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
