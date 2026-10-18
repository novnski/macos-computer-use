import AppKit
import ApplicationServices

// set_value on a slider (docs/features/native-actions.md, "Sliders"). Round 3, 2c70d1c2 and
// eac769c0: System Settings' Output volume refused "0.5" as text (-25200), and its value is not
// settable at all; the slider moves only by AXIncrement and AXDecrement. A slider now takes a number:
// set as a number when AXValue is settable, else stepped toward it, and the value is read back.

extension Worker {
    static let sliderStepLimit = 200

    func setSlider(_ element: AXUIElement, _ text: String) throws -> [String: Any] {
        func number(_ name: String) -> Double? { (attribute(element, name) as? NSNumber)?.doubleValue }
        let before = number(kAXValueAttribute)
        let minimum = number(kAXMinValueAttribute), maximum = number(kAXMaxValueAttribute)
        let range = minimum.flatMap { low in maximum.map { " (\(Worker.number(low)) to \(Worker.number($0)))" } } ?? ""
        guard let goal = Double(text.trimmingCharacters(in: .whitespaces)), goal.isFinite else {
            try refuse("invalid_input", "A slider takes a number\(range), not \"\(text.prefix(40))\"; its value is \(before.map { Worker.number($0) } ?? "unreadable"). Nothing was sent.")
        }
        if let low = minimum, goal < low - 1e-9 { try refuse("invalid_input", "\(Worker.number(goal)) is below the slider's minimum\(range). Nothing was sent.") }
        if let high = maximum, goal > high + 1e-9 { try refuse("invalid_input", "\(Worker.number(goal)) is above the slider's maximum\(range). Nothing was sent.") }
        /// The value read until it changes from `old`, 0.3 s at most (some sliders update late).
        func settled(from old: Double?) -> Double? {
            var now = number(kAXValueAttribute)
            let deadline = Date().addingTimeInterval(0.3)
            while now == old, Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.02)); now = number(kAXValueAttribute) }
            return now
        }
        let tolerance = max(1e-6, ((maximum ?? 1) - (minimum ?? 0)) * 1e-4)
        let settable = AXActionSupport.settable(element, kAXValueAttribute)
        if settable {
            let code = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, NSNumber(value: goal))
            let now = settled(from: before)
            if code == .success, let now = now, abs(now - goal) <= tolerance || before != now {
                return ["slider": ["route": "value", "requested": goal, "value": now]]
            }
        }
        let names = actions(element)
        guard names.contains(kAXIncrementAction), names.contains(kAXDecrementAction), var value = number(kAXValueAttribute) else {
            // After a value set that did not read back, the set may still apply (review of 56dc0c8).
            if settable { try fail("value_not_confirmed", "The slider did not take \(Worker.number(goal)) within 0.3 s, and it offers no AXIncrement/AXDecrement to step instead. The set may still apply: observe before trying again, or drag its knob (macos_drag), which sets the value at the end point.") }
            try refuse("value_not_settable", "The slider's value cannot be set through Accessibility and it offers no AXIncrement/AXDecrement. Nothing was sent; drag its knob instead (macos_drag), which sets the value at the end point.")
        }
        // Step toward the goal; stop when it is reached or crossed, or the slider stops moving. After
        // crossing, the closer of the last two values is kept.
        var steps = 0
        let up = goal > value
        var previous = value
        while steps < Self.sliderStepLimit, up ? value < goal - tolerance : value > goal + tolerance {
            try checkAction()
            guard AXUIElementPerformAction(element, (up ? kAXIncrementAction : kAXDecrementAction) as CFString) == .success else { break }
            steps += 1
            guard let now = settled(from: value), now != value else { break }
            previous = value
            value = now
        }
        let crossed = up ? value > goal + tolerance : value < goal - tolerance
        if crossed, abs(previous - goal) < abs(value - goal),
           AXUIElementPerformAction(element, (up ? kAXDecrementAction : kAXIncrementAction) as CFString) == .success {
            steps += 1
            value = settled(from: value) ?? value
        }
        return ["slider": ["route": "increment", "requested": goal, "value": value, "steps": steps]]
    }
}
