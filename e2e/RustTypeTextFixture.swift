// Focused RM-040D native fixture. Faults are opt-in and never inspect or persist submitted text.
// Usage: rust-type-text-fixture <private-state.json>; commands arrive in <state>.cmd.
import AppKit

let arguments = Array(CommandLine.arguments.dropFirst())
let statePath = arguments.first ?? ""
let backgroundOnly = arguments.dropFirst().contains("--accessory")
let exitMarker = statePath + ".selected-text-exit"
let getterStallMarker = statePath + ".post-consume-getter-stall-started"
var selectedTextFault = "normal"
var selectedTextSetterCalls = 0
var selectedTextAppliedCalls = 0
var selectedTextNoopCalls = 0
var selectedTextReadbackStalls = 0
var readbackStallMs = 0
var readbackPending = false
var stallNextInsertMs = 0
var commandRevision = 0
var valueGetterCallsSinceArm = 0
var valueRaceAtGetter = 0
var valueRaceTriggers = 0
var valueStallAtGetter = 0
var valueStallMs = 0
var valueGetterStallFinishedCount = 0
var insertGateArmed = false

func enterInsertGate() {
    guard insertGateArmed else { return }
    insertGateArmed = false
    let entered = statePath + ".insert-gate-entered"
    let released = statePath + ".insert-gate-release"
    _ = FileManager.default.createFile(atPath: entered, contents: Data())
    let deadline = Date().addingTimeInterval(20)
    while !FileManager.default.fileExists(atPath: released), Date() < deadline { usleep(10_000) }
    if !FileManager.default.fileExists(atPath: released) {
        _ = FileManager.default.createFile(atPath: statePath + ".insert-gate-timeout", contents: Data())
    }
    try? FileManager.default.removeItem(atPath: released)
}

final class TextView: NSTextView {
    override func setAccessibilitySelectedText(_ text: String?) {
        selectedTextSetterCalls += 1
        enterInsertGate()
        if selectedTextFault == "exit" {
            let counts = try? JSONSerialization.data(withJSONObject: ["setterCalls": selectedTextSetterCalls, "appliedCalls": selectedTextAppliedCalls])
            _ = FileManager.default.createFile(atPath: exitMarker, contents: counts, attributes: [.posixPermissions: 0o600])
            exit(0)
        }
        if selectedTextFault == "noop" {
            selectedTextNoopCalls += 1
            return
        }
        if stallNextInsertMs > 0 {
            let ms = stallNextInsertMs
            stallNextInsertMs = 0
            usleep(useconds_t(ms * 1000))
        }
        super.setAccessibilitySelectedText(text)
        selectedTextAppliedCalls += 1
        if selectedTextFault == "substitute" { string = "Fixture substituted the inserted value" }
        if readbackStallMs > 0 { readbackPending = true }
    }

    override func accessibilityValue() -> String? {
        if valueRaceAtGetter > 0 || valueStallAtGetter > 0 {
            valueGetterCallsSinceArm += 1
            if valueGetterCallsSinceArm == valueRaceAtGetter {
                valueRaceAtGetter = 0
                valueRaceTriggers += 1
                string = "Race changed after consumption"
            }
            if valueGetterCallsSinceArm == valueStallAtGetter {
                valueStallAtGetter = 0
                _ = FileManager.default.createFile(atPath: getterStallMarker, contents: Data())
                usleep(useconds_t(valueStallMs * 1000))
                valueGetterStallFinishedCount += 1
                valueStallMs = 0
            }
        }
        if readbackPending {
            readbackPending = false
            let ms = readbackStallMs
            readbackStallMs = 0
            selectedTextReadbackStalls += 1
            usleep(useconds_t(ms * 1000))
        }
        return string
    }
}

final class Checkbox: NSButton {
    override var canBecomeKeyView: Bool { true }
    override var acceptsFirstResponder: Bool { true }
}

final class Canvas: NSView {
    override var acceptsFirstResponder: Bool { true }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { NSAccessibility.Role(rawValue: "AXLayoutArea") }
    override func accessibilityLabel() -> String? { "Canvas" }
}

final class Fixture: NSObject, NSApplicationDelegate {
    var window: NSWindow!
    var follow: TextView!
    let field = NSTextField(string: "")
    let prefilled = NSTextField(string: "Keep this text")
    let secure = NSSecureTextField(string: "hunter2")
    let checkbox = Checkbox(checkboxWithTitle: "Checkbox", target: nil, action: nil)
    let canvas = Canvas(frame: NSRect(x: 0, y: 0, width: 100, height: 30))

    func applicationDidFinishLaunching(_ notification: Notification) {
        let area = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1200, height: 900)
        window = NSWindow(contentRect: NSRect(x: area.minX + 40, y: area.minY + 40, width: 520, height: 440),
                          styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Rust Type Text Fixture"
        window.isReleasedWhenClosed = false
        guard let content = window.contentView else { fatalError("missing content view") }
        let scroll = NSScrollView(frame: NSRect(x: 20, y: 290, width: 400, height: 110))
        follow = TextView(frame: NSRect(x: 0, y: 0, width: 400, height: 110))
        follow.setAccessibilityLabel("AppKit text view")
        scroll.documentView = follow
        scroll.hasVerticalScroller = true
        content.addSubview(scroll)
        for (item, name, y) in [(field, "AppKit text field", 245.0),
                                (prefilled, "Prefilled field", 205.0),
                                (secure, "Secret field", 165.0)] {
            item.frame = NSRect(x: 20, y: y, width: 300, height: 26)
            item.setAccessibilityLabel(name)
            content.addSubview(item)
        }
        checkbox.frame = NSRect(x: 20, y: 120, width: 180, height: 26)
        checkbox.setAccessibilityLabel("Checkbox")
        content.addSubview(checkbox)
        canvas.frame = NSRect(x: 20, y: 70, width: 180, height: 30)
        content.addSubview(canvas)
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(prefilled)
        let timer = Timer(timeInterval: 0.1, repeats: true) { [weak self] _ in self?.write() }
        RunLoop.main.add(timer, forMode: .common)
    }

    func command(_ text: String) {
        commandRevision += 1
        let parts = text.split(separator: " ", maxSplits: 1).map(String.init)
        let argument = parts.count > 1 ? parts[1] : ""
        switch parts.first ?? "" {
        case "focus":
            switch argument {
            case "follow": window.makeFirstResponder(follow)
            case "field": window.makeFirstResponder(field)
            case "prefilled": window.makeFirstResponder(prefilled)
            case "secure": window.makeFirstResponder(secure)
            case "checkbox": window.makeFirstResponder(checkbox)
            case "canvas": window.makeFirstResponder(canvas)
            case "none": window.makeFirstResponder(nil)
            default: break
            }
        case "clear":
            follow.string = ""
            field.stringValue = ""
            prefilled.stringValue = "Keep this text"
        case "seed-utf16":
            prefilled.stringValue = "A🙂e\u{301}B"
            window.makeFirstResponder(prefilled)
        case "race-value": follow.string = "Race changed"
        case "race-selection": follow.setSelectedRange(NSRange(location: 0, length: 0))
        case "selected-text-fault": selectedTextFault = ["noop", "exit", "substitute"].contains(argument) ? argument : "normal"
        case "insert-gate":
            for suffix in [".insert-gate-entered", ".insert-gate-release"] {
                try? FileManager.default.removeItem(atPath: statePath + suffix)
            }
            insertGateArmed = true
        case "selected-text-readback-stall": readbackStallMs = Int(argument) ?? 0
        case "post-consume-value-race":
            valueGetterCallsSinceArm = 0
            valueRaceAtGetter = Int(argument) ?? 0
            valueStallAtGetter = 0
        case "post-consume-value-stall":
            let words = argument.split(separator: " ")
            valueGetterCallsSinceArm = 0
            valueRaceAtGetter = 0
            valueStallAtGetter = Int(words.first ?? "") ?? 0
            valueStallMs = Int(words.last ?? "") ?? 0
        case "stall": stallNextInsertMs = Int(argument) ?? 0
        default: break
        }
    }

    func write() {
        if let text = try? String(contentsOfFile: statePath + ".cmd", encoding: .utf8), !text.isEmpty {
            try? FileManager.default.removeItem(atPath: statePath + ".cmd")
            for line in text.split(separator: "\n") { command(String(line)) }
        }
        let responder = window.firstResponder
        let editing = (responder as? NSTextView)?.delegate as? NSTextField
        let focusTag = editing === field || responder === field ? "field" :
            editing === prefilled || responder === prefilled ? "prefilled" :
            editing === secure || responder === secure ? "secure" :
            responder === follow ? "follow" : responder === canvas ? "canvas" :
            responder === checkbox ? "checkbox" : "none"
        let state: [String: Any] = [
            "pid": Int(getpid()), "active": NSApp.isActive, "focusTag": focusTag,
            "commandRevision": commandRevision, "field": field.stringValue,
            "prefilled": prefilled.stringValue, "follow": follow.string,
            "followSelectedRange": ["location": follow.selectedRange().location, "length": follow.selectedRange().length],
            "secureUnchanged": secure.stringValue == "hunter2", "selectedTextFault": selectedTextFault,
            "selectedTextSetterCalls": selectedTextSetterCalls,
            "selectedTextAppliedCalls": selectedTextAppliedCalls,
            "selectedTextNoopCalls": selectedTextNoopCalls,
            "selectedTextReadbackStalls": selectedTextReadbackStalls,
            "valueGetterCallsSinceArm": valueGetterCallsSinceArm,
            "valueRaceTriggers": valueRaceTriggers,
            "valueGetterStallFinishedCount": valueGetterStallFinishedCount,
        ]
        if let data = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]) {
            try? data.write(to: URL(fileURLWithPath: statePath + ".tmp"))
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: statePath + ".tmp")
            rename(statePath + ".tmp", statePath)
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(backgroundOnly ? .accessory : .regular)
let fixture = Fixture()
app.delegate = fixture
app.run()
