// Native stand-in for Rust pointer routing. It records window- and view-level pointer events,
// CoreGraphics routing fields, event source PID, active state and the real hardware pointer.
import AppKit

let statePath = CommandLine.arguments.dropFirst().first ?? ""
let settlementFixture = CommandLine.arguments.contains("--settlement-fixture")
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
        let names: [NSEvent.EventType: String] = [
            .mouseMoved: "moved", .leftMouseDown: "left_down", .leftMouseUp: "left_up",
            .rightMouseDown: "right_down", .rightMouseUp: "right_up",
            .otherMouseDown: "middle_down", .otherMouseUp: "middle_up",
        ]
        if let name = names[event.type], let cg = event.cgEvent {
            let screen = convertPoint(toScreen: event.locationInWindow)
            let top = NSScreen.screens.map(\.frame.maxY).max() ?? 0
            record("window_event", [
                "type": name,
                "eventPoint": ["x": Double(cg.location.x), "y": Double(cg.location.y)],
                "screenPoint": ["x": Double(screen.x), "y": Double(top - screen.y)],
                "windowPoint": ["x": Double(event.locationInWindow.x), "y": Double(event.locationInWindow.y)],
                "windowId": cg.getIntegerValueField(.mouseEventWindowUnderMousePointer),
                "handlingWindowId": cg.getIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent),
                "targetPid": cg.getIntegerValueField(.eventTargetUnixProcessID),
                "sourcePid": cg.getIntegerValueField(.eventSourceUnixProcessID),
                "clickState": cg.getIntegerValueField(.mouseEventClickState),
                "button": cg.getIntegerValueField(.mouseEventButtonNumber),
                "active": NSApp.isActive,
                "hardwarePointer": hardwarePointer(),
            ])
        }
        super.sendEvent(event)
    }
}

final class PointerTarget: NSView {
    var onLeftUp: (() -> Void)?
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseMoved(with event: NSEvent) { record("view_moved") }
    override func mouseDown(with event: NSEvent) { record("view_left_down") }
    override func mouseUp(with event: NSEvent) {
        record("view_left_up")
        onLeftUp?()
    }
    override func rightMouseDown(with event: NSEvent) { record("view_right_down") }
    override func rightMouseUp(with event: NSEvent) { record("view_right_up") }
    override func otherMouseDown(with event: NSEvent) { record("view_middle_down") }
    override func otherMouseUp(with event: NSEvent) { record("view_middle_up") }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .group }
    override func accessibilityLabel() -> String? { "Pointer target" }
    override func accessibilityIdentifier() -> String { "rust.pointer.target" }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.systemIndigo.withAlphaComponent(0.3).setFill()
        bounds.fill()
    }
}

final class Fixture: NSObject, NSApplicationDelegate {
    let target = PointerTarget(frame: NSRect(x: 0, y: 0, width: 260, height: 160))
    let settlementStatus = NSTextField(labelWithString: "Settled: 0")
    var pendingGeneration = 0
    var settledGeneration = 0
    var window: RecordingWindow!

    func applicationDidFinishLaunching(_ notification: Notification) {
        window = RecordingWindow(contentRect: NSRect(x: 180, y: 180, width: 420, height: 300),
                                 styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Rust Pointer Fixture"
        window.isReleasedWhenClosed = false
        target.translatesAutoresizingMaskIntoConstraints = false
        target.widthAnchor.constraint(equalToConstant: 260).isActive = true
        target.heightAnchor.constraint(equalToConstant: 160).isActive = true
        settlementStatus.setAccessibilityIdentifier("rust.pointer.settlement")
        if settlementFixture { target.onLeftUp = { [weak self] in self?.scheduleSettlement() } }
        let stack = NSStackView(views: settlementFixture ? [target, settlementStatus] : [target])
        stack.orientation = .vertical
        stack.edgeInsets = NSEdgeInsets(top: settlementFixture ? 50 : 60,
                                        left: 80, bottom: settlementFixture ? 50 : 60, right: 80)
        window.contentView = stack
        window.acceptsMouseMovedEvents = true
        window.makeKeyAndOrderFront(nil)
        let timer = Timer(timeInterval: 0.02, repeats: true) { [weak self] _ in self?.tick() }
        RunLoop.main.add(timer, forMode: .common)
        tick()
    }

    func scheduleSettlement() {
        pendingGeneration += 1
        let generation = pendingGeneration
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(600)) { [weak self] in
            guard let self else { return }
            self.settledGeneration = generation
            self.settlementStatus.stringValue = "Settled: \(generation)"
        }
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
            "pendingGeneration": pendingGeneration, "settledGeneration": settledGeneration,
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
