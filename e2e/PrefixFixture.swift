// DRAFT native fixture. This source is not installed or executed by the research task.
import AppKit
import Foundation
let statePath = CommandLine.arguments[1]
var mode = "stable"
var reads = 0
var clicks = 0
var mouseEvents = 0
var orderReversed = false
var boundaryIndex = 480
var sharedTailIndex = 490
var tailValueReads = 0
var commandSerial = 0
func record() {
    let state: [String: Any] = ["pid": Int(getpid()), "mode": mode, "reads": reads,
        "clicks": clicks, "mouseEvents": mouseEvents, "orderReversed": orderReversed,
        "boundaryIndex": boundaryIndex, "sharedTailIndex": sharedTailIndex, "commandSerial": commandSerial,
        "tailValueReads": tailValueReads]
    if let data = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]) {
        try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic)
    }
}
final class Sentinel: NSView {
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .textField }
    override func accessibilityIdentifier() -> String { "prefix-sentinel" }
    override func accessibilityValue() -> Any? {
        reads += 1
        let value = mode == "in-prefix-value" ? "revision-\(reads)" : "stable"
        if mode == "boundary" || mode == "in-prefix-identity" || mode == "boundary-with-shared-tail-value" { orderReversed.toggle() }
        if mode == "time" { Thread.sleep(forTimeInterval: 0.8) }
        record()
        return value
    }
}
final class PrivacyTail: NSView {
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .textField }
    override func accessibilitySubrole() -> NSAccessibility.Subrole? { .secureTextField }
    override func accessibilityFrame() -> NSRect {
        if mode == "privacy" { Thread.sleep(forTimeInterval: 0.8) }
        return super.accessibilityFrame()
    }
    override func accessibilityValue() -> Any? { fatalError("secure value must never be read") }
}
final class Root: NSView {
    var rows: [NSView] = []
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .group }
    override func accessibilityIdentifier() -> String { "prefix-fixture-root" }
    override func accessibilityChildren() -> [Any]? {
        var current = rows
        if orderReversed {
            if mode == "boundary" || mode == "boundary-with-shared-tail-value" { current.swapAt(boundaryIndex, 610) }
            if mode == "in-prefix-identity" { current.swapAt(40, 41) }
        }
        return current
    }
}
final class PrefixButton: NSButton {
    var prefixIndex = 0
    override func accessibilityValue() -> Any? {
        if mode == "boundary-with-shared-tail-value" && prefixIndex == sharedTailIndex {
            tailValueReads += 1
            record()
            return String(repeating: "q", count: 4_000) + "revision-\(reads)"
        }
        return super.accessibilityValue()
    }
}
final class Fixture: NSObject, NSApplicationDelegate {
    var window: NSWindow!
    @objc func press() { clicks += 1; record() }
    func applicationDidFinishLaunching(_ notification: Notification) {
        let root = Root(frame: NSRect(x: 0, y: 0, width: 700, height: 700))
        let sentinel = Sentinel(frame: NSRect(x: 10, y: 10, width: 100, height: 20))
        root.rows.append(sentinel); root.addSubview(sentinel)
        for index in 1..<620 {
            let button = PrefixButton(title: "Prefix control \(index)", target: self, action: #selector(press))
            button.prefixIndex = index
            button.setAccessibilityIdentifier("prefix-control-\(index)")
            button.frame = NSRect(x: (index % 10) * 65, y: (index / 10) * 10, width: 60, height: 10)
            root.rows.append(button); root.addSubview(button)
        }
        let secure = PrivacyTail(frame: NSRect(x: 10, y: 660, width: 180, height: 20))
        root.rows.append(secure); root.addSubview(secure)
        window = NSWindow(contentRect: root.frame, styleMask: [.titled], backing: .buffered, defer: false)
        window.title = "Prefix authority fixture"
        window.contentView = root
        window.orderFrontRegardless()
        Timer.scheduledTimer(withTimeInterval: 0.03, repeats: true) { _ in
            guard let command = try? String(contentsOfFile: statePath + ".cmd", encoding: .utf8) else { return }
            try? FileManager.default.removeItem(atPath: statePath + ".cmd")
            let next = command.trimmingCharacters(in: .whitespacesAndNewlines)
            if next.hasPrefix("configure-boundary:") {
                let fields = next.split(separator: ":")
                guard fields.count == 3, let dropped = Int(fields[1]), let shared = Int(fields[2]),
                    dropped > 100, dropped < shared, shared < 610 else { return }
                boundaryIndex = dropped
                sharedTailIndex = shared
            }
            mode = next
            reads = 0; tailValueReads = 0; orderReversed = false; commandSerial += 1; record()
        }
        record()
    }
}
final class PrefixApplication: NSApplication {
    override func sendEvent(_ event: NSEvent) {
        if [.leftMouseDown, .leftMouseUp, .leftMouseDragged, .rightMouseDown, .rightMouseUp,
            .scrollWheel, .keyDown, .keyUp].contains(event.type) {
            mouseEvents += 1
            record()
        }
        super.sendEvent(event)
    }
}
let app = PrefixApplication.shared
let fixture = Fixture()
app.delegate = fixture
app.setActivationPolicy(.accessory)
app.run()
