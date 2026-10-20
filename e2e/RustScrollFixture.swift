// Native stand-in for Rust wheel routing. Kept separate from RustPointerFixture so adding a
// scroll responder cannot change the pre-existing mouse-event regression fixture.
import AppKit

let statePath = CommandLine.arguments.dropFirst().first ?? ""
var events: [[String: Any]] = []
var clearGeneration = 0

func hardwarePointer() -> [String: Double] {
    let point = NSEvent.mouseLocation
    let top = NSScreen.screens.map(\.frame.maxY).max() ?? 0
    return ["x": Double(point.x), "y": Double(top - point.y)]
}

func record(_ kind: String, _ values: [String: Any] = [:]) {
    var row = values
    row["kind"] = kind
    row["at"] = ProcessInfo.processInfo.systemUptime
    events.append(row)
    events = Array(events.suffix(400))
}

final class RecordingWindow: NSWindow {
    override func sendEvent(_ event: NSEvent) {
        if event.type == .scrollWheel, let cg = event.cgEvent {
            let screen = convertPoint(toScreen: event.locationInWindow)
            let top = NSScreen.screens.map(\.frame.maxY).max() ?? 0
            record("window_event", [
                "type": "scroll",
                "eventPoint": ["x": Double(cg.location.x), "y": Double(cg.location.y)],
                "screenPoint": ["x": Double(screen.x), "y": Double(top - screen.y)],
                "windowPoint": ["x": Double(event.locationInWindow.x), "y": Double(event.locationInWindow.y)],
                "windowId": cg.getIntegerValueField(.mouseEventWindowUnderMousePointer),
                "handlingWindowId": cg.getIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent),
                "targetPid": cg.getIntegerValueField(.eventTargetUnixProcessID),
                "sourcePid": cg.getIntegerValueField(.eventSourceUnixProcessID),
                "scrollingDeltaX": Double(event.scrollingDeltaX),
                "scrollingDeltaY": Double(event.scrollingDeltaY),
                "continuous": event.hasPreciseScrollingDeltas,
                "active": NSApp.isActive,
                "hardwarePointer": hardwarePointer(),
            ])
        }
        super.sendEvent(event)
    }
}

final class ScrollTarget: NSView {
    override func scrollWheel(with event: NSEvent) {
        record("view_scroll", [
            "scrollingDeltaX": Double(event.scrollingDeltaX),
            "scrollingDeltaY": Double(event.scrollingDeltaY),
        ])
    }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .group }
    override func accessibilityLabel() -> String? { "Scroll target" }
    override func accessibilityIdentifier() -> String { "rust.scroll.target" }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.systemTeal.withAlphaComponent(0.3).setFill()
        bounds.fill()
    }
}

final class Fixture: NSObject, NSApplicationDelegate {
    let target = ScrollTarget(frame: NSRect(x: 0, y: 0, width: 260, height: 160))
    var window: RecordingWindow!

    func applicationDidFinishLaunching(_ notification: Notification) {
        window = RecordingWindow(contentRect: NSRect(x: 180, y: 180, width: 420, height: 300),
                                 styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Rust Scroll Fixture"
        window.isReleasedWhenClosed = false
        target.translatesAutoresizingMaskIntoConstraints = false
        target.widthAnchor.constraint(equalToConstant: 260).isActive = true
        target.heightAnchor.constraint(equalToConstant: 160).isActive = true
        let stack = NSStackView(views: [target])
        stack.orientation = .vertical
        stack.edgeInsets = NSEdgeInsets(top: 60, left: 80, bottom: 60, right: 80)
        window.contentView = stack
        window.makeKeyAndOrderFront(nil)
        let timer = Timer(timeInterval: 0.02, repeats: true) { [weak self] _ in self?.tick() }
        RunLoop.main.add(timer, forMode: .common)
        tick()
    }

    func tick() {
        if let command = try? String(contentsOfFile: statePath + ".cmd", encoding: .utf8) {
            try? FileManager.default.removeItem(atPath: statePath + ".cmd")
            if command.trimmingCharacters(in: .whitespacesAndNewlines) == "clear" {
                events.removeAll()
                clearGeneration += 1
            }
        }
        let state: [String: Any] = [
            "pid": Int(getpid()), "active": NSApp.isActive, "events": events,
            "hardwarePointer": hardwarePointer(), "clearGeneration": clearGeneration,
        ]
        if let data = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]) {
            try? data.write(to: URL(fileURLWithPath: statePath + ".tmp"))
            rename(statePath + ".tmp", statePath)
        }
    }
}

let app = NSApplication.shared
let fixture = Fixture()
app.delegate = fixture
app.setActivationPolicy(.regular)
app.run()
