// Native fixture for the first Rust physical-key route. It records key down/up independently from
// the server and exposes a secure field for the pre-dispatch refusal contract.
import AppKit

let statePath = CommandLine.arguments.dropFirst().first ?? ""
let settlementFixture = CommandLine.arguments.contains("--settlement-fixture")
var events: [[String: Any]] = []
var localEvents: [[String: Any]] = []
func record(_ kind: String, _ event: NSEvent) {
    events.append(["kind": kind, "keyCode": Int(event.keyCode),
                   "characters": event.characters ?? "", "active": NSApp.isActive,
                   "flags": event.modifierFlags.rawValue])
}

final class KeyTarget: NSView {
    var onEscapeUp: (() -> Void)?
    override var acceptsFirstResponder: Bool { true }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .group }
    override func accessibilityLabel() -> String? { "Key target" }
    override func accessibilityIdentifier() -> String { "rust.key.target" }
    override func keyDown(with event: NSEvent) { record("key_down", event) }
    override func keyUp(with event: NSEvent) {
        record("key_up", event)
        if event.keyCode == 53 { onEscapeUp?() }
    }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.systemTeal.withAlphaComponent(0.25).setFill()
        bounds.fill()
    }
}

final class Fixture: NSObject, NSApplicationDelegate {
    let target = KeyTarget(frame: NSRect(x: 0, y: 0, width: 260, height: 100))
    let secure = NSSecureTextField(string: "fixture-secret")
    let settlementStatus = NSTextField(labelWithString: "Settled: 0")
    var pendingGeneration = 0
    var settledGeneration = 0
    var window: NSWindow!
    var menuInvocations = 0
    var activatingMenuInvocations = 0
    var sequenceMenuInvocations = 0

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp]) { event in
            if event.keyCode == 11 {
                localEvents.append(["kind": event.type == .keyDown ? "key_down" : "key_up",
                                    "keyCode": Int(event.keyCode), "active": NSApp.isActive,
                                    "flags": event.modifierFlags.rawValue])
            }
            return event
        }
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
        settlementStatus.setAccessibilityIdentifier("rust.key.settlement")
        if settlementFixture { target.onEscapeUp = { [weak self] in self?.scheduleSettlement() } }
        let stack = NSStackView(views: settlementFixture ? [target, secure, settlementStatus] : [target, secure])
        stack.orientation = .vertical
        stack.spacing = 16
        stack.edgeInsets = NSEdgeInsets(top: 20, left: 20, bottom: 20, right: 20)
        window.contentView = stack
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(target)
        installMenus()
        let timer = Timer(timeInterval: 0.02, repeats: true) { [weak self] _ in self?.tick() }
        RunLoop.main.add(timer, forMode: .common)
        tick()
    }

    func installMenus() {
        let bar = NSMenu(title: "Main")
        let appItem = NSMenuItem(title: "Rust Key Fixture", action: nil, keyEquivalent: "")
        let appMenu = NSMenu(title: "Rust Key Fixture")
        appItem.submenu = appMenu
        bar.addItem(appItem)

        let actionsItem = NSMenuItem(title: "Actions", action: nil, keyEquivalent: "")
        let actions = NSMenu(title: "Actions")
        actions.autoenablesItems = false
        actionsItem.submenu = actions
        bar.addItem(actionsItem)

        let record = NSMenuItem(title: "Record Menu Shortcut", action: #selector(recordMenu), keyEquivalent: "m")
        record.keyEquivalentModifierMask = [.command, .shift]
        record.target = self
        actions.addItem(record)

        let activate = NSMenuItem(title: "Activate Via Menu", action: #selector(activateFromMenu), keyEquivalent: "a")
        activate.keyEquivalentModifierMask = [.command, .shift]
        activate.target = self
        actions.addItem(activate)

        let disabled = NSMenuItem(title: "Disabled Menu Shortcut", action: #selector(recordMenu), keyEquivalent: "d")
        disabled.keyEquivalentModifierMask = [.command, .shift]
        disabled.target = self
        disabled.isEnabled = false
        actions.addItem(disabled)

        let sequence = NSMenuItem(title: "Sequence Command [⌘K ⌘T]", action: #selector(recordSequenceMenu), keyEquivalent: "")
        sequence.target = self
        actions.addItem(sequence)
        NSApp.mainMenu = bar
    }

    @objc func recordMenu() {
        menuInvocations += 1
    }

    @objc func activateFromMenu() {
        activatingMenuInvocations += 1
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        activateWindowServer()
    }

    @objc func recordSequenceMenu() {
        sequenceMenuInvocations += 1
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

    func activateWindowServer() {
        typealias ProcessFor = @convention(c) (pid_t, UnsafeMutablePointer<ProcessSerialNumber>) -> OSStatus
        typealias SetFront = @convention(c) (UnsafeMutablePointer<ProcessSerialNumber>, UInt32, UInt32) -> Int32
        guard let handle = dlopen(nil, RTLD_LAZY),
              let lookup = dlsym(handle, "GetProcessForPID"),
              let front = dlsym(handle, "_SLPSSetFrontProcessWithOptions") else { return }
        var serial = ProcessSerialNumber()
        guard unsafeBitCast(lookup, to: ProcessFor.self)(getpid(), &serial) == noErr else { return }
        _ = unsafeBitCast(front, to: SetFront.self)(&serial, 0, 0x200)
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
                                    "localEvents": localEvents,
                                    "pendingGeneration": pendingGeneration,
                                    "settledGeneration": settledGeneration,
                                    "menuInvocations": menuInvocations,
                                    "activatingMenuInvocations": activatingMenuInvocations,
                                    "sequenceMenuInvocations": sequenceMenuInvocations,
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
