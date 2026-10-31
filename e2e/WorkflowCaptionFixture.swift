// VM-only workflow fixture: a value-only AXStaticText must receive real pointer input.
import AppKit
import Foundation

final class WorkflowCaption: NSView {
    weak var fixture: WorkflowCaptionFixture?
    override var intrinsicContentSize: NSSize { NSSize(width: 200, height: 28) }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.controlBackgroundColor.setFill()
        bounds.fill()
        ("Static Caption" as NSString).draw(in: bounds.insetBy(dx: 6, dy: 5), withAttributes: [.font: NSFont.systemFont(ofSize: 13)])
    }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {
        fixture?.clicks += 1
        fixture?.record("static_caption_clicked")
    }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .staticText }
    override func accessibilityTitle() -> String? { nil }
    override func accessibilityLabel() -> String? { nil }
    override func accessibilityIdentifier() -> String { "" }
    override func accessibilityValue() -> Any? { "Static Caption" }
    override func isAccessibilitySelectorAllowed(_ selector: Selector) -> Bool {
        selector == NSSelectorFromString("accessibilityPerformPress") ? false : super.isAccessibilitySelectorAllowed(selector)
    }
}

final class WorkflowCaptionFixture: NSObject, NSApplicationDelegate {
    let statePath = CommandLine.arguments.dropFirst().first ?? ""
    let count = NSTextField(labelWithString: "Count: 0")
    let name = NSTextField(string: "")
    let caption = WorkflowCaption()
    var window: NSWindow!
    var clicks = 0
    var events: [[String: Any]] = []
    var processed = Set<String>()
    var previous: Data?
    func applicationDidFinishLaunching(_ notification: Notification) {
        let screen = NSScreen.screens.first { !NSMouseInRect(NSEvent.mouseLocation, $0.frame, false) } ?? NSScreen.screens.first
        let area = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
        window = NSWindow(contentRect: NSRect(x: area.minX + 50, y: area.maxY - 300, width: 400, height: 250), styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        window.title = "Workflow Caption Fixture"
        window.isReleasedWhenClosed = false
        count.setAccessibilityIdentifier("batch.count")
        name.setAccessibilityIdentifier("batch.name")
        name.placeholderString = "Name"
        name.widthAnchor.constraint(equalToConstant: 250).isActive = true
        let increment = NSButton(title: "Increment", target: self, action: #selector(press))
        increment.setAccessibilityIdentifier("batch.increment")
        caption.fixture = self
        let stack = NSStackView(views: [count, name, increment, caption])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 12
        stack.edgeInsets = NSEdgeInsets(top: 20, left: 20, bottom: 20, right: 20)
        window.contentView = stack
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(name)
        record("launched")
        let timer = Timer(timeInterval: 0.02, repeats: true) { [weak self] _ in self?.poll() }
        RunLoop.main.add(timer, forMode: .common)
    }
    @objc func press() { clicks += 1; record("increment") }
    func record(_ event: String) {
        count.stringValue = "Count: \(clicks)"
        events.append(["name": event, "at": Date().timeIntervalSince1970 * 1000])
        persist()
    }
    func persist() {
        guard !statePath.isEmpty,
            let data = try? JSONSerialization.data(withJSONObject: ["pid": ProcessInfo.processInfo.processIdentifier, "count": clicks, "name": name.stringValue, "panelOpen": false, "events": events], options: [.sortedKeys]), data != previous else { return }
        previous = data
        try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic)
    }
    func poll() {
        let path = statePath as NSString
        let directory = path.deletingLastPathComponent
        let prefix = path.lastPathComponent + ".cmd."
        for file in ((try? FileManager.default.contentsOfDirectory(atPath: directory)) ?? []).filter({ $0.hasPrefix(prefix) }).sorted() where processed.insert(file).inserted {
            let command = ((try? String(contentsOfFile: directory + "/" + file, encoding: .utf8)) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if command == "workflow_reset" { clicks = 0; name.stringValue = ""; record("reset") }
            else { record("unknown_command") }
        }
        persist()
    }
}
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = WorkflowCaptionFixture()
app.delegate = delegate
app.run()
