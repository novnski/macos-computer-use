// RM-040D2 VM fixture. Its state stays in the suite's private directory; key logs omit text.
// Usage: rust-type-text-keys-fixture <private-state.json>; commands arrive in <state>.cmd.
import AppKit

let statePath = CommandLine.arguments.dropFirst().first ?? ""
var commandRevision = 0
var keyEvents: [[String: Any]] = []
var stallNextKeyMs = 0
var exitNextKey = false
var canvasKeys = ""
let keyStallMarker = statePath + ".key-stall-started"
let keyExitMarker = statePath + ".key-exit-started"

final class RecordingWindow: NSWindow {
    override func sendEvent(_ event: NSEvent) {
        if event.type == .keyDown || event.type == .keyUp {
            keyEvents.append(["kind": event.type == .keyDown ? "down" : "up",
                              "keyCode": Int(event.keyCode), "active": NSApp.isActive,
                              "flags": event.modifierFlags.rawValue,
                              "units": event.characters?.utf16.count ?? 0])
            keyEvents = Array(keyEvents.suffix(300))
            if event.type == .keyDown {
                if exitNextKey {
                    exitNextKey = false
                    _ = FileManager.default.createFile(atPath: keyExitMarker, contents: Data())
                    exit(0)
                }
                if stallNextKeyMs > 0 {
                    let ms = stallNextKeyMs
                    stallNextKeyMs = 0
                    _ = FileManager.default.createFile(atPath: keyStallMarker, contents: Data())
                    usleep(useconds_t(ms * 1000))
                }
            }
        }
        super.sendEvent(event)
    }
}

final class Canvas: NSView {
    override var acceptsFirstResponder: Bool { true }
    override func keyDown(with event: NSEvent) { canvasKeys += event.characters ?? "" }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { NSAccessibility.Role(rawValue: "AXLayoutArea") }
    override func accessibilityLabel() -> String? { "Typing canvas" }
}

final class Checkbox: NSButton {
    override var canBecomeKeyView: Bool { true }
    override var acceptsFirstResponder: Bool { true }
}

final class Grid: NSView {
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .table }
    override func accessibilityLabel() -> String? { "Typing grid" }
}

final class Fixture: NSObject, NSApplicationDelegate, NSTextFieldDelegate {
    var window: RecordingWindow!
    let field = NSTextField(string: "")
    let next = NSTextField(string: "")
    let secure = NSSecureTextField(string: "locked-secret")
    let checkbox = Checkbox(checkboxWithTitle: "Typing checkbox", target: nil, action: nil)
    let canvas = Canvas(frame: NSRect(x: 0, y: 0, width: 160, height: 30))
    let multi = NSTextView(frame: NSRect(x: 0, y: 0, width: 380, height: 100))
    let grid = Grid(frame: NSRect(x: 20, y: 50, width: 400, height: 58))
    let grid1 = NSTextField(string: "")
    let grid2 = NSTextField(string: "")
    var rowWindow: RecordingWindow?
    var rowFields: [NSTextField] = []
    var tabTarget = "next"
    var tabs = 0
    var returns = 0

    func applicationDidFinishLaunching(_ notification: Notification) {
        let area = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1200, height: 900)
        window = RecordingWindow(contentRect: NSRect(x: area.minX + 40, y: area.minY + 40, width: 520, height: 490),
                                 styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Rust Type Text Keys Fixture"
        window.isReleasedWhenClosed = false
        guard let content = window.contentView else { fatalError("missing content view") }
        let scroll = NSScrollView(frame: NSRect(x: 20, y: 345, width: 400, height: 105))
        multi.setAccessibilityLabel("Multiline editor")
        scroll.documentView = multi
        scroll.hasVerticalScroller = true
        content.addSubview(scroll)
        for (item, name, y) in [(field, "Primary one-line field", 305.0),
                                (next, "Next one-line field", 265.0),
                                (secure, "Secret field", 225.0)] {
            item.frame = NSRect(x: 20, y: y, width: 300, height: 26)
            item.setAccessibilityLabel(name)
            content.addSubview(item)
        }
        field.delegate = self
        next.delegate = self
        checkbox.frame = NSRect(x: 20, y: 180, width: 180, height: 26)
        content.addSubview(checkbox)
        canvas.frame = NSRect(x: 20, y: 140, width: 180, height: 30)
        content.addSubview(canvas)
        grid1.frame = NSRect(x: 0, y: 30, width: 170, height: 25)
        grid2.frame = NSRect(x: 190, y: 30, width: 170, height: 25)
        grid1.setAccessibilityLabel("Grid cell 1")
        grid2.setAccessibilityLabel("Grid cell 2")
        grid1.delegate = self
        grid2.delegate = self
        grid.addSubview(grid1)
        grid.addSubview(grid2)
        content.addSubview(grid)
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(field)
        let timer = Timer(timeInterval: 0.05, repeats: true) { [weak self] _ in self?.write() }
        RunLoop.main.add(timer, forMode: .common)
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
        if selector == #selector(NSResponder.insertTab(_:)),
           let index = rowFields.firstIndex(where: { $0 === control }) {
            tabs += 1
            if index + 1 < rowFields.count { rowWindow?.makeFirstResponder(rowFields[index + 1]) }
            return true
        }
        if selector == #selector(NSResponder.insertTab(_:)), control === field {
            tabs += 1
            switch tabTarget {
            case "next": window.makeFirstResponder(next)
            case "secure": window.makeFirstResponder(secure)
            case "checkbox": window.makeFirstResponder(checkbox)
            case "none": break
            default: break
            }
            return true
        }
        if selector == #selector(NSResponder.insertNewline(_:)) {
            returns += 1
            if control === grid1 { window.makeFirstResponder(grid2) }
            return true
        }
        return false
    }

    func command(_ text: String) {
        commandRevision += 1
        let parts = text.split(separator: " ", maxSplits: 1).map(String.init)
        let argument = parts.count > 1 ? parts[1] : ""
        switch parts.first ?? "" {
        case "clear":
            field.stringValue = ""; next.stringValue = ""; multi.string = ""
            grid1.stringValue = ""; grid2.stringValue = ""; canvasKeys = ""
            checkbox.state = .off; keyEvents.removeAll(); tabs = 0; returns = 0
            stallNextKeyMs = 0; exitNextKey = false
        case "focus":
            switch argument {
            case "field": window.makeFirstResponder(field)
            case "next": window.makeFirstResponder(next)
            case "secure": window.makeFirstResponder(secure)
            case "checkbox": window.makeFirstResponder(checkbox)
            case "canvas": window.makeFirstResponder(canvas)
            case "multi": window.makeFirstResponder(multi)
            case "grid1": window.makeFirstResponder(grid1)
            case "grid2": window.makeFirstResponder(grid2)
            case "none": window.makeFirstResponder(nil)
            default: break
            }
        case "tab-to": tabTarget = argument
        case "seed-field":
            field.stringValue = argument
            window.makeFirstResponder(field)
        case "row":
            guard rowWindow == nil else { break }
            let row = RecordingWindow(contentRect: NSRect(x: 90, y: 90, width: 240, height: 640),
                               styleMask: [.titled], backing: .buffered, defer: false)
            row.title = "Typing Row"
            row.isReleasedWhenClosed = false
            let stack = NSStackView()
            stack.orientation = .vertical
            stack.spacing = 3
            rowFields = (1...20).map { index in
                let cell = NSTextField(string: "")
                cell.setAccessibilityLabel("Row cell \(index)")
                cell.delegate = self
                cell.widthAnchor.constraint(equalToConstant: 180).isActive = true
                return cell
            }
            rowFields.forEach(stack.addArrangedSubview)
            row.contentView = stack
            rowWindow = row
            row.makeKeyAndOrderFront(nil)
            row.makeFirstResponder(rowFields[0])
        case "closerow":
            rowWindow?.close(); rowWindow = nil; rowFields = []
        case "stall-key": stallNextKeyMs = Int(argument) ?? 0
        case "exit-next-key": exitNextKey = true
        default: break
        }
    }

    func write() {
        if let text = try? String(contentsOfFile: statePath + ".cmd", encoding: .utf8), !text.isEmpty {
            try? FileManager.default.removeItem(atPath: statePath + ".cmd")
            for line in text.split(separator: "\n") { command(String(line)) }
        }
        let responder = rowWindow?.firstResponder ?? window.firstResponder
        let editing = (responder as? NSTextView)?.delegate as? NSTextField
        let rowIndex = rowFields.firstIndex(where: { $0 === editing || $0 === responder })
        let focus = rowIndex.map { "row\($0 + 1)" } ?? (editing === field || responder === field ? "field" :
            editing === next || responder === next ? "next" :
            editing === secure || responder === secure ? "secure" :
            editing === grid1 || responder === grid1 ? "grid1" :
            editing === grid2 || responder === grid2 ? "grid2" :
            responder === multi ? "multi" : responder === canvas ? "canvas" :
            responder === checkbox ? "checkbox" : "none")
        let state: [String: Any] = [
            "pid": Int(getpid()), "active": NSApp.isActive,
            "commandRevision": commandRevision, "focus": focus,
            "field": field.stringValue, "next": next.stringValue, "multi": multi.string,
            "grid1": grid1.stringValue, "grid2": grid2.stringValue,
            "secureUnchanged": secure.stringValue == "locked-secret",
            "checkbox": checkbox.state == .on, "canvasKeys": canvasKeys,
            "tabs": tabs, "returns": returns, "keyEvents": keyEvents,
            "row": rowFields.map(\.stringValue),
        ]
        if let data = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]) {
            try? data.write(to: URL(fileURLWithPath: statePath + ".tmp"))
            rename(statePath + ".tmp", statePath)
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let fixture = Fixture()
app.delegate = fixture
app.run()
