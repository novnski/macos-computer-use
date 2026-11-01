// VM-only Accessibility stand-in. Real setter and step invocations are independently counted;
// ignored modes deliberately acknowledge one AX call without changing the visible value.
import AppKit

let statePath = CommandLine.arguments.dropFirst().first ?? ""
if statePath.isEmpty { exit(2) }

final class CounterSlider: NSView {
    weak var fixture: Fixture?
    let sliderLabel: String
    let sliderID: String
    let valueSettable: Bool
    var value = 0.75 { didSet { needsDisplay = true } }
    var setterCalls = 0
    var stepCalls = 0
    var receivedNumber = false
    var ignoreSet = false
    var ignoreStep = false

    init(label: String, identifier: String, settable: Bool, frame: NSRect) {
        self.sliderLabel = label
        self.sliderID = identifier
        self.valueSettable = settable
        super.init(frame: frame)
    }
    required init?(coder: NSCoder) { fatalError("not used") }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .slider }
    override func accessibilityLabel() -> String? { sliderLabel }
    override func accessibilityIdentifier() -> String { sliderID }
    override func accessibilityValue() -> Any? { NSNumber(value: value) }
    override func accessibilityMinValue() -> Any? { NSNumber(value: 0) }
    override func accessibilityMaxValue() -> Any? { NSNumber(value: 1) }
    override func isAccessibilitySelectorAllowed(_ selector: Selector) -> Bool {
        if selector == #selector(setAccessibilityValue(_:)) { return valueSettable }
        return super.isAccessibilitySelectorAllowed(selector)
    }
    override func setAccessibilityValue(_ input: Any?) {
        setterCalls += 1
        if let number = input as? NSNumber {
            receivedNumber = true
            if !ignoreSet { value = min(1, max(0, number.doubleValue)) }
        }
        fixture?.writeState()
    }
    override func accessibilityPerformIncrement() -> Bool { step(0.125) }
    override func accessibilityPerformDecrement() -> Bool { step(-0.125) }
    private func step(_ amount: Double) -> Bool {
        stepCalls += 1
        if !ignoreStep { value = min(1, max(0, value + amount)) }
        fixture?.writeState()
        return true
    }
    func reset() {
        value = 0.75
        setterCalls = 0
        stepCalls = 0
        receivedNumber = false
        ignoreSet = false
        ignoreStep = false
    }
    func state() -> [String: Any] {
        ["value": value, "setterCalls": setterCalls, "stepCalls": stepCalls,
         "receivedNumber": receivedNumber]
    }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.darkGray.setFill(); bounds.fill()
        NSColor.systemBlue.setFill()
        NSRect(x: 0, y: 0, width: bounds.width * value, height: bounds.height).fill()
    }
}

final class Fixture: NSObject, NSApplicationDelegate {
    var window: NSWindow!
    var sequence = 0
    let direct = CounterSlider(label: "Runtime direct slider", identifier: "runtime.slider.direct",
                               settable: true, frame: NSRect(x: 40, y: 140, width: 300, height: 28))
    let stepper = CounterSlider(label: "Runtime step slider", identifier: "runtime.slider.stepper",
                                settable: false, frame: NSRect(x: 40, y: 75, width: 300, height: 28))
    func applicationDidFinishLaunching(_ notification: Notification) {
        window = NSWindow(contentRect: NSRect(x: 180, y: 180, width: 400, height: 220),
                          styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Runtime Slider Fixture"
        window.isReleasedWhenClosed = false
        direct.fixture = self
        stepper.fixture = self
        window.contentView?.addSubview(direct)
        window.contentView?.addSubview(stepper)
        window.makeKeyAndOrderFront(nil)
        let timer = Timer(timeInterval: 0.02, repeats: true) { [weak self] _ in self?.tick() }
        RunLoop.main.add(timer, forMode: .common)
        writeState()
    }
    func tick() {
        guard let command = try? String(contentsOfFile: statePath + ".cmd", encoding: .utf8) else { return }
        try? FileManager.default.removeItem(atPath: statePath + ".cmd")
        switch command.trimmingCharacters(in: .whitespacesAndNewlines) {
        case "direct-ignore": direct.reset(); direct.ignoreSet = true
        case "direct-normal": direct.reset()
        case "step-normal": stepper.reset()
        case "step-ignore": stepper.reset(); stepper.ignoreStep = true
        default: break
        }
        sequence += 1
        writeState()
    }
    func writeState() {
        let output: [String: Any] = ["pid": Int(getpid()), "active": NSApp.isActive,
            "sequence": sequence, "direct": direct.state(), "stepper": stepper.state()]
        guard let data = try? JSONSerialization.data(withJSONObject: output, options: [.sortedKeys]) else { return }
        try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic)
    }
}

let app = NSApplication.shared
let fixture = Fixture()
app.delegate = fixture
app.setActivationPolicy(.regular)
app.run()
