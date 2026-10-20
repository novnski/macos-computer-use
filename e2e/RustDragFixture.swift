// Native stand-in for Rust background drag paths. It records the complete AppKit event path and
// hardware pointer while staying inactive.
import AppKit

let statePath = CommandLine.arguments.dropFirst().first ?? ""
var events: [[String: Any]] = []
var clearGeneration = 0
var exitsOnDown = false
var sliderMode = "normal"

func hardwarePointer() -> [String: Double] {
    let point = NSEvent.mouseLocation
    let top = NSScreen.screens.map(\.frame.maxY).max() ?? 0
    return ["x": Double(point.x), "y": Double(top - point.y)]
}

func record(_ kind: String, _ event: NSEvent) {
    guard let cg = event.cgEvent else { return }
    let top = NSScreen.screens.map(\.frame.maxY).max() ?? 0
    let screen = event.window?.convertPoint(toScreen: event.locationInWindow) ?? .zero
    events.append([
        "kind": kind, "at": ProcessInfo.processInfo.systemUptime,
        "eventPoint": ["x": Double(cg.location.x), "y": Double(cg.location.y)],
        "screenPoint": ["x": Double(screen.x), "y": Double(top - screen.y)],
        "windowId": cg.getIntegerValueField(.mouseEventWindowUnderMousePointer),
        "handlingWindowId": cg.getIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent),
        "targetPid": cg.getIntegerValueField(.eventTargetUnixProcessID),
        "sourcePid": cg.getIntegerValueField(.eventSourceUnixProcessID),
        "active": NSApp.isActive, "hardwarePointer": hardwarePointer(),
    ])
    events = Array(events.suffix(600))
}

func recordValue(_ kind: String, _ values: [String: Any] = [:]) {
    var row = values
    row["kind"] = kind
    row["at"] = ProcessInfo.processInfo.systemUptime
    events.append(row)
    events = Array(events.suffix(600))
}

final class DragPad: NSView {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {
        record("drag_down", event)
        if exitsOnDown { exit(0) }
    }
    override func mouseDragged(with event: NSEvent) { record("drag_move", event) }
    override func mouseUp(with event: NSEvent) { record("drag_up", event) }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .group }
    override func accessibilityLabel() -> String? { "Drag pad" }
    override func accessibilityIdentifier() -> String { "rust.drag.pad" }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.systemPurple.withAlphaComponent(0.3).setFill()
        bounds.fill()
    }
}

final class DragSlider: NSView {
    weak var fixture: Fixture?
    var value = 0.5 { didSet { needsDisplay = true } }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {
        record("slider_down", event)
        if sliderMode == "changed" { fixture?.replaceSlider() }
    }
    override func mouseDragged(with event: NSEvent) {
        record("slider_move", event)
        if sliderMode == "normal" {
            value = min(1, max(0, Double(convert(event.locationInWindow, from: nil).x / bounds.width)))
        }
    }
    override func mouseUp(with event: NSEvent) { record("slider_up", event) }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .slider }
    override func accessibilityLabel() -> String? { "Drag slider" }
    override func accessibilityIdentifier() -> String { "rust.drag.slider" }
    override func accessibilityValue() -> Any? { NSNumber(value: value) }
    override func accessibilityMinValue() -> Any? { NSNumber(value: 0) }
    override func accessibilityMaxValue() -> Any? { NSNumber(value: 1) }
    override func setAccessibilityValue(_ newValue: Any?) {
        guard let number = newValue as? NSNumber else { return }
        recordValue("slider_set", ["value": number.doubleValue, "mode": sliderMode])
        value = min(1, max(0, number.doubleValue))
    }
    override func isAccessibilitySelectorAllowed(_ selector: Selector) -> Bool {
        if selector == #selector(setAccessibilityValue(_:)) { return sliderMode != "unsettable" }
        return super.isAccessibilitySelectorAllowed(selector)
    }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.darkGray.setFill(); bounds.fill()
        NSColor.systemGreen.setFill()
        NSRect(x: 0, y: 0, width: bounds.width * value, height: bounds.height).fill()
    }
}

final class Fixture: NSObject, NSApplicationDelegate {
    let pad = DragPad(frame: NSRect(x: 60, y: 70, width: 300, height: 180))
    var slider = DragSlider(frame: NSRect(x: 60, y: 270, width: 300, height: 24))
    var window: NSWindow!

    func applicationDidFinishLaunching(_ notification: Notification) {
        window = NSWindow(contentRect: NSRect(x: 180, y: 180, width: 420, height: 320),
                          styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Rust Drag Fixture"
        window.isReleasedWhenClosed = false
        window.contentView?.addSubview(pad)
        slider.fixture = self
        window.contentView?.addSubview(slider)
        window.makeKeyAndOrderFront(nil)
        let timer = Timer(timeInterval: 0.02, repeats: true) { [weak self] _ in self?.tick() }
        RunLoop.main.add(timer, forMode: .common)
        tick()
    }

    func replaceSlider() {
        slider.removeFromSuperview()
        slider = DragSlider(frame: NSRect(x: 60, y: 270, width: 300, height: 24))
        slider.fixture = self
        window.contentView?.addSubview(slider)
        recordValue("slider_replaced")
    }

    func tick() {
        if let command = try? String(contentsOfFile: statePath + ".cmd", encoding: .utf8) {
            try? FileManager.default.removeItem(atPath: statePath + ".cmd")
            switch command.trimmingCharacters(in: .whitespacesAndNewlines) {
            case "clear":
                events.removeAll(); clearGeneration += 1; exitsOnDown = false
                sliderMode = "normal"; slider.value = 0.5
            case "exit-on-down": exitsOnDown = true
            default:
                let parts = command.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: " ").map(String.init)
                if parts.first == "slider-mode", parts.count == 2 { sliderMode = parts[1] }
            }
        }
        let state: [String: Any] = [
            "pid": Int(getpid()), "active": NSApp.isActive, "events": events,
            "hardwarePointer": hardwarePointer(), "clearGeneration": clearGeneration,
            "exitsOnDown": exitsOnDown,
            "sliderMode": sliderMode, "sliderValue": slider.value,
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
