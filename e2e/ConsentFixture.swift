import AppKit

// Consent E2E fixture: one binary in several bundles (e2e/consent.ts); the bundle ID's last
// component is the role. Every role shows a window with a text field and a button and reports the
// key events, presses and field value it received to a state file, so a refused request can be
// shown to have delivered nothing. Role "chords" is an accessory app without a main menu, so a
// system chord that slipped through could never reach an Apple-menu command.
let role = Bundle.main.bundleIdentifier?.split(separator: ".").last.map(String.init) ?? "plain"
let statePath = CommandLine.arguments.dropFirst().first(where: { !$0.hasPrefix("-") }) ?? ""
if statePath.isEmpty { exit(2) }

var events: [[String: Any]] = []
var presses = 0

final class FixtureWindow: NSWindow {
    override func sendEvent(_ event: NSEvent) {
        if [.keyDown, .keyUp].contains(event.type) {
            events.append(["type": event.type == .keyDown ? "down" : "up", "key": Int(event.keyCode), "flags": Int(event.modifierFlags.rawValue & 0xffff0000)])
            events = Array(events.suffix(80))
        }
        super.sendEvent(event)
    }
}

final class Delegate: NSObject, NSApplicationDelegate {
    var window: FixtureWindow!
    let field = NSTextField(string: "")
    let counter = NSTextField(labelWithString: "Presses: 0")

    func applicationDidFinishLaunching(_ notification: Notification) {
        if role == "chords" { NSApp.mainMenu = nil }
        // Away from the user's pointer, cascaded by role so windows do not cover each other fully.
        let mouse = NSEvent.mouseLocation
        let screen = NSScreen.screens.first { !NSMouseInRect(mouse, $0.frame, false) } ?? NSScreen.main ?? NSScreen.screens[0]
        var area = screen.visibleFrame
        if NSMouseInRect(mouse, screen.frame, false), area.width > 1100 {
            area = mouse.x > area.midX ? NSRect(x: area.minX, y: area.minY, width: area.width / 2, height: area.height)
                : NSRect(x: area.midX, y: area.minY, width: area.width / 2, height: area.height)
        }
        let offset = CGFloat(role.unicodeScalars.reduce(0) { $0 + Int($1.value) } % 8) * 26
        window = FixtureWindow(contentRect: NSRect(x: area.minX + 20 + offset, y: area.minY + 20 + offset, width: 380, height: 160),
                               styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Consent \(role)"
        window.isReleasedWhenClosed = false
        field.placeholderString = "Type here"
        field.setAccessibilityIdentifier("consent-field")
        let button = NSButton(title: "Press", target: self, action: #selector(pressed))
        button.setAccessibilityIdentifier("consent-press")
        let stack = NSStackView(views: [field, button, counter])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.edgeInsets = NSEdgeInsets(top: 16, left: 16, bottom: 16, right: 16)
        field.widthAnchor.constraint(equalToConstant: 340).isActive = true
        window.contentView = stack
        window.orderFrontRegardless()
        window.makeFirstResponder(field)
        Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { _ in self.write() }
        write()
    }
    @objc func pressed() {
        presses += 1
        counter.stringValue = "Presses: \(presses)"
        write()
    }
    func write() {
        let state: [String: Any] = ["pid": Int(getpid()), "role": role, "presses": presses, "field": field.stringValue, "events": events,
                                    "hasMainMenu": NSApp.mainMenu != nil, "windowNumber": window?.windowNumber ?? 0]
        if let data = try? JSONSerialization.data(withJSONObject: state) { try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic) }
    }
}

let app = NSApplication.shared
let delegate = Delegate()
app.delegate = delegate
app.setActivationPolicy(role == "chords" ? .accessory : .regular)
app.run()
