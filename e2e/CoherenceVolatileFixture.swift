// VM fixture: a real, fixed-layout AX content tree with one independently changing value.
import AppKit
import Foundation

let statePath = CommandLine.arguments[1]

final class StableContentWindow: NSWindow {
    var projectedContent: [Any] = []
    override func accessibilityChildren() -> [Any]? { projectedContent }
}

final class StableStatus: NSView {
    var text = "Frame: 0" { didSet { needsDisplay = true } }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .staticText }
    override func accessibilityIdentifier() -> String { "volatile-status" }
    override func accessibilityValue() -> Any? { text }
    override func accessibilityChildren() -> [Any]? { [] }
    override func accessibilityFrame() -> NSRect {
        window?.convertToScreen(convert(bounds, to: nil)) ?? .zero
    }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.white.setFill()
        bounds.fill()
        (text as NSString).draw(at: NSPoint(x: 2, y: 6), withAttributes: [.font: NSFont.systemFont(ofSize: 16), .foregroundColor: NSColor.black])
    }
}

final class Fixture: NSObject, NSApplicationDelegate {
    var window: StableContentWindow!
    let status = StableStatus(frame: NSRect(x: 20, y: 112, width: 250, height: 34))
    var clicks = 0
    var frameNumber = 0
    var animation: Timer?

    @objc func increment() { clicks += 1; record() }

    func applicationDidFinishLaunching(_ notification: Notification) {
        window = StableContentWindow(contentRect: NSRect(x: 180, y: 180, width: 420, height: 180), styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Coherence volatile status fixture"
        let content = NSView(frame: NSRect(x: 0, y: 0, width: 420, height: 180))
        let button = NSButton(title: "Increment Volatile", target: self, action: #selector(increment))
        button.frame = NSRect(x: 20, y: 62, width: 180, height: 32)
        button.setAccessibilityIdentifier("volatile-increment")
        let secure = NSSecureTextField(string: "volatile-fixture-canary")
        secure.frame = NSRect(x: 20, y: 18, width: 240, height: 28)
        secure.setAccessibilityIdentifier("volatile-secure")
        for view in [status, button, secure] as [NSView] { content.addSubview(view) }
        window.contentView = content
        // Every actual content node, including the secure field, remains exposed. The
        // synthetic test projection excludes AppKit's unrelated native title-bar children.
        window.projectedContent = content.subviews
        window.orderFrontRegardless()
        Timer.scheduledTimer(withTimeInterval: 0.03, repeats: true) { [weak self] _ in
            guard let self, let command = try? String(contentsOfFile: statePath + ".cmd", encoding: .utf8) else { return }
            try? FileManager.default.removeItem(atPath: statePath + ".cmd")
            if command.trimmingCharacters(in: .whitespacesAndNewlines) == "animate", self.animation == nil {
                self.animation = Timer.scheduledTimer(withTimeInterval: 0.03, repeats: true) { [weak self] _ in
                    guard let self else { return }
                    self.frameNumber += 1
                    self.status.text = "Frame: \(self.frameNumber)"
                    NSAccessibility.post(element: self.status, notification: .valueChanged)
                    self.record()
                }
                self.record()
            }
        }
        record()
    }

    func record() {
        let state: [String: Any] = ["pid": Int(getpid()), "windowId": window.windowNumber,
            "projectedChildren": window.projectedContent.count, "clicks": clicks,
            "frameNumber": frameNumber, "animating": animation != nil]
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
