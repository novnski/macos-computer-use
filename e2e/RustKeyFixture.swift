// Native fixture for the first Rust physical-key route. It records key down/up independently from
// the server and exposes a secure field for the pre-dispatch refusal contract.
import AppKit

let statePath = CommandLine.arguments.dropFirst().first ?? ""
var events: [[String: Any]] = []
func record(_ kind: String, _ event: NSEvent) {
    events.append(["kind": kind, "keyCode": Int(event.keyCode),
                   "characters": event.characters ?? "", "active": NSApp.isActive,
                   "flags": event.modifierFlags.rawValue])
}

final class KeyTarget: NSView {
    override var acceptsFirstResponder: Bool { true }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .group }
    override func accessibilityLabel() -> String? { "Key target" }
    override func accessibilityIdentifier() -> String { "rust.key.target" }
    override func keyDown(with event: NSEvent) { record("key_down", event) }
    override func keyUp(with event: NSEvent) { record("key_up", event) }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.systemTeal.withAlphaComponent(0.25).setFill()
        bounds.fill()
    }
}

final class Fixture: NSObject, NSApplicationDelegate {
    let target = KeyTarget(frame: NSRect(x: 0, y: 0, width: 260, height: 100))
    let secure = NSSecureTextField(string: "fixture-secret")
    var window: NSWindow!

    func applicationDidFinishLaunching(_ notification: Notification) {
        window = NSWindow(contentRect: NSRect(x: 100, y: 100, width: 340, height: 220),
                          styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Rust Key Fixture"
        window.isReleasedWhenClosed = false
        target.translatesAutoresizingMaskIntoConstraints = false
        target.widthAnchor.constraint(equalToConstant: 260).isActive = true
        target.heightAnchor.constraint(equalToConstant: 100).isActive = true
        secure.setAccessibilityIdentifier("rust.key.secure")
        secure.setAccessibilityLabel("Secure key target")
        secure.widthAnchor.constraint(equalToConstant: 260).isActive = true
        let stack = NSStackView(views: [target, secure])
        stack.orientation = .vertical
        stack.spacing = 16
        stack.edgeInsets = NSEdgeInsets(top: 20, left: 20, bottom: 20, right: 20)
        window.contentView = stack
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(target)
        let timer = Timer(timeInterval: 0.02, repeats: true) { [weak self] _ in self?.tick() }
        RunLoop.main.add(timer, forMode: .common)
        tick()
    }

    func tick() {
        if let command = try? String(contentsOfFile: statePath + ".cmd", encoding: .utf8) {
            try? FileManager.default.removeItem(atPath: statePath + ".cmd")
            switch command.trimmingCharacters(in: .whitespacesAndNewlines) {
            case "focus target": window.makeFirstResponder(target)
            case "focus secure": window.makeFirstResponder(secure)
            case "clear": events.removeAll()
            default: break
            }
        }
        let responder = window.firstResponder
        let editorOwner = (responder as? NSTextView)?.delegate as? NSObject
        let focus = responder === target ? "target"
            : responder === secure || editorOwner === secure ? "secure" : "other"
        let state: [String: Any] = ["pid": Int(getpid()), "active": NSApp.isActive,
                                    "focus": focus, "events": events,
                                    "secureUnchanged": secure.stringValue == "fixture-secret"]
        if let data = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]) {
            try? data.write(to: URL(fileURLWithPath: statePath + ".tmp"))
            rename(statePath + ".tmp", statePath)
        }
    }
}

let app = NSApplication.shared
let delegate = Fixture()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
