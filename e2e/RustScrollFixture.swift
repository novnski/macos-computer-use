// Native stand-in for Rust wheel routing and effect repair. Its real two-axis NSScrollView can
// accept, ignore, reverse or delay one wheel so the engine's AX readback is deterministic.
import AppKit

let statePath = CommandLine.arguments.dropFirst().first ?? ""
var events: [[String: Any]] = []
var clearGeneration = 0
var deliveryMode = "normal"
var accessibilitySettable = true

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

final class ScrollBarProxy: NSView {
    let axis: String
    weak var scrollView: NSScrollView?

    init(axis: String) {
        self.axis = axis
        super.init(frame: .zero)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .scrollBar }
    override func accessibilityLabel() -> String? { "(axis) scroll bar" }
    override func accessibilityMinValue() -> Any? { NSNumber(value: 0) }
    override func accessibilityMaxValue() -> Any? { NSNumber(value: 1) }

    override func accessibilityValue() -> Any? {
        guard let scrollView, let document = scrollView.documentView else { return nil }
        let visible = scrollView.contentView.documentVisibleRect
        let range = axis == "vertical"
            ? document.bounds.height - visible.height
            : document.bounds.width - visible.width
        let origin = axis == "vertical" ? visible.origin.y : visible.origin.x
        return NSNumber(value: range > 0 ? origin / range : 0)
    }

    override func setAccessibilityValue(_ value: Any?) {
        guard accessibilitySettable, let scrollView, let document = scrollView.documentView,
              let number = value as? NSNumber else { return }
        let clip = scrollView.contentView
        let visible = clip.documentVisibleRect
        let range = axis == "vertical"
            ? document.bounds.height - visible.height
            : document.bounds.width - visible.width
        var point = visible.origin
        if axis == "vertical" { point.y = range * number.doubleValue }
        else { point.x = range * number.doubleValue }
        clip.scroll(to: point)
        scrollView.reflectScrolledClipView(clip)
        record("bar_set", ["axis": axis, "value": number.doubleValue])
    }

    override func isAccessibilitySelectorAllowed(_ selector: Selector) -> Bool {
        if selector == #selector(setAccessibilityValue(_:)) { return accessibilitySettable }
        return super.isAccessibilitySelectorAllowed(selector)
    }
}

final class ControlledScrollView: NSScrollView {
    var verticalProxy: ScrollBarProxy!
    var horizontalProxy: ScrollBarProxy!

    override func accessibilityVerticalScrollBar() -> Any? {
        deliveryMode == "missing" ? nil : verticalProxy
    }

    override func accessibilityHorizontalScrollBar() -> Any? {
        deliveryMode == "missing" ? nil : horizontalProxy
    }
}

final class FlippedDocument: NSView {
    override var isFlipped: Bool { true }
}

final class ScrollTarget: NSView {
    weak var scrollView: NSScrollView?

    override func scrollWheel(with event: NSEvent) {
        record("view_scroll", [
            "mode": deliveryMode,
            "scrollingDeltaX": Double(event.scrollingDeltaX),
            "scrollingDeltaY": Double(event.scrollingDeltaY),
        ])
        let dx = Double(event.scrollingDeltaX)
        let dy = Double(event.scrollingDeltaY)
        switch deliveryMode {
        case "ignored", "missing", "unsettable": return
        case "opposite": apply(dx: dx, dy: dy, reversed: true)
        case "delayed":
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { [weak self] in
                self?.apply(dx: dx, dy: dy, reversed: false)
            }
        default: apply(dx: dx, dy: dy, reversed: false)
        }
    }

    private func apply(dx: Double, dy: Double, reversed: Bool) {
        guard let scrollView, let document = scrollView.documentView else { return }
        let clip = scrollView.contentView
        let visible = clip.documentVisibleRect
        let sign = reversed ? -1.0 : 1.0
        let maxX = max(0, document.bounds.width - visible.width)
        let maxY = max(0, document.bounds.height - visible.height)
        let next = NSPoint(
            x: min(maxX, max(0, visible.origin.x - dx * sign)),
            y: min(maxY, max(0, visible.origin.y - dy * sign))
        )
        clip.scroll(to: next)
        scrollView.reflectScrolledClipView(clip)
        record("content_scroll", ["mode": deliveryMode, "x": Double(next.x), "y": Double(next.y)])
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
    let target = ScrollTarget(frame: NSRect(x: 350, y: 290, width: 180, height: 100))
    let document = FlippedDocument(frame: NSRect(x: 0, y: 0, width: 900, height: 700))
    let scrollView = ControlledScrollView(frame: NSRect(x: 80, y: 60, width: 260, height: 160))
    var window: RecordingWindow!

    func applicationDidFinishLaunching(_ notification: Notification) {
        window = RecordingWindow(contentRect: NSRect(x: 180, y: 180, width: 420, height: 300),
                                 styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Rust Scroll Fixture"
        window.isReleasedWhenClosed = false
        target.scrollView = scrollView
        document.addSubview(target)
        scrollView.documentView = document
        scrollView.hasVerticalScroller = true
        scrollView.hasHorizontalScroller = true
        scrollView.autohidesScrollers = false
        scrollView.verticalProxy = ScrollBarProxy(axis: "vertical")
        scrollView.horizontalProxy = ScrollBarProxy(axis: "horizontal")
        scrollView.verticalProxy.scrollView = scrollView
        scrollView.horizontalProxy.scrollView = scrollView
        window.contentView?.addSubview(scrollView)
        reset()
        window.makeKeyAndOrderFront(nil)
        let timer = Timer(timeInterval: 0.02, repeats: true) { [weak self] _ in self?.tick() }
        RunLoop.main.add(timer, forMode: .common)
        tick()
    }

    func reset() {
        deliveryMode = "normal"
        accessibilitySettable = true
        scrollView.hasVerticalScroller = true
        scrollView.hasHorizontalScroller = true
        scrollView.contentView.scroll(to: NSPoint(x: 300, y: 250))
        scrollView.reflectScrolledClipView(scrollView.contentView)
    }

    func setMode(_ mode: String) {
        deliveryMode = mode
        accessibilitySettable = mode != "unsettable"
        scrollView.hasVerticalScroller = true
        scrollView.hasHorizontalScroller = true
    }

    func tick() {
        if let command = try? String(contentsOfFile: statePath + ".cmd", encoding: .utf8) {
            try? FileManager.default.removeItem(atPath: statePath + ".cmd")
            let parts = command.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: " ").map(String.init)
            if parts.first == "clear" {
                events.removeAll()
                clearGeneration += 1
                reset()
            } else if parts.first == "mode", parts.count == 2 {
                setMode(parts[1])
            }
        }
        let visible = scrollView.contentView.documentVisibleRect
        let state: [String: Any] = [
            "pid": Int(getpid()), "active": NSApp.isActive, "events": events,
            "hardwarePointer": hardwarePointer(), "clearGeneration": clearGeneration,
            "mode": deliveryMode, "scrollX": Double(visible.origin.x),
            "scrollY": Double(visible.origin.y),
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
