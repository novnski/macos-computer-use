// Native fixture for cooperative cancellation of a synchronous Accessibility read. Its container
// takes 750 ms to return real children; Rust must check cancellation after that native call.
import AppKit

let statePath = CommandLine.arguments.dropFirst().first ?? ""
var slowReadCount = 0

final class SlowContainer: NSView {
    override func isAccessibilityElement() -> Bool { false }
    override func accessibilityChildren() -> [Any]? {
        slowReadCount += 1
        try? Data(String(slowReadCount).utf8)
            .write(to: URL(fileURLWithPath: statePath + ".slow-read-count"), options: .atomic)
        usleep(750_000)
        return super.accessibilityChildren()
    }
}

final class Fixture: NSObject, NSApplicationDelegate {
    var window: NSWindow!

    func applicationDidFinishLaunching(_ notification: Notification) {
        let area = NSScreen.screens.first?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
        window = NSWindow(contentRect: NSRect(x: area.minX + 80, y: area.maxY - 360, width: 520, height: 280),
                          styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Rust Slow Read Fixture"
        window.isReleasedWhenClosed = false
        let container = SlowContainer(frame: NSRect(x: 0, y: 0, width: 500, height: 250))
        for index in 0..<40 {
            let label = NSTextField(labelWithString: "Slow row \(index)")
            label.frame = NSRect(x: 12 + CGFloat(index % 4) * 120, y: 12 + CGFloat(index / 4) * 22,
                                 width: 110, height: 20)
            label.setAccessibilityIdentifier("slow.row.\(index)")
            container.addSubview(label)
        }
        window.contentView = container
        window.makeKeyAndOrderFront(nil)
        writeState()
        let timer = Timer(timeInterval: 0.1, repeats: true) { [weak self] _ in self?.writeState() }
        RunLoop.main.add(timer, forMode: .common)
    }

    func writeState() {
        let id = CGWindowID(window.windowNumber)
        let rows = CGWindowListCopyWindowInfo(.optionIncludingWindow, id) as? [[String: Any]] ?? []
        let published = rows.contains { ($0[kCGWindowOwnerPID as String] as? Int) == Int(getpid()) && ($0[kCGWindowIsOnscreen as String] as? Bool) == true }
        let state: [String: Any] = ["pid": Int(getpid()), "active": NSApp.isActive, "windowNumber": window.windowNumber, "compositorReady": published]
        if let data = try? JSONSerialization.data(withJSONObject: state) {
            try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic)
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let fixture = Fixture()
app.delegate = fixture
app.run()
