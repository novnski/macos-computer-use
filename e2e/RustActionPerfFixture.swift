// VM-only native target for the Rust action timing gate. Escape is delivered to a background
// window; the state file independently proves physical delivery and the visible AX generation.
import AppKit

let statePath = CommandLine.arguments.dropFirst().first ?? ""

final class KeyTarget: NSView {
    var onEscapeUp: (() -> Void)?
    override var acceptsFirstResponder: Bool { true }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .group }
    override func accessibilityLabel() -> String? { "Performance key target" }
    override func accessibilityIdentifier() -> String { "rust.action-perf.target" }
    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53 { fixture.events.append("key_down") }
    }
    override func keyUp(with event: NSEvent) {
        if event.keyCode == 53 {
            fixture.events.append("key_up")
            onEscapeUp?()
        }
    }
}

// Delays only the successor read selected by the scenario. Each stall exceeds the strict action
// deadline; its completion is recorded so the next sample can wait for fixture recovery.
final class SlowStack: NSStackView {
    weak var owner: Fixture?
    override func accessibilityChildren() -> [Any]? {
        if let owner, owner.successorArmed {
            owner.successorReads += 1
            let now = ProcessInfo.processInfo.systemUptime
            if owner.lastReadAt == 0 || now - owner.lastReadAt > 0.5 {
                owner.readPasses += 1
            }
            owner.lastReadAt = now
            if (owner.mode == "hung-first" && owner.readPasses == 1 && owner.hungReads == 0) ||
               (owner.mode == "hung-later" && owner.readPasses == 2 && owner.hungReads == 0) {
                owner.hungReads += 1
                let began = ProcessInfo.processInfo.systemUptime
                usleep(1_800_000)
                owner.hungDurationMs = Int((ProcessInfo.processInfo.systemUptime - began) * 1_000)
                owner.hungCompleted += 1
            }
        }
        return super.accessibilityChildren()
    }
}

final class Fixture: NSObject, NSApplicationDelegate {
    let target = KeyTarget(frame: NSRect(x: 0, y: 0, width: 240, height: 90))
    let status = NSTextField(labelWithString: "Generation: 0")
    var window: NSWindow!
    var events: [String] = []
    var mode = "immediate"
    var generation = 0
    var visibleGeneration = 0
    var successorReads = 0
    var readPasses = 0
    var hungReads = 0
    var hungCompleted = 0
    var hungDurationMs = 0
    var lastReadAt = 0.0
    var commandSerial = 0
    var successorArmed = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        window = NSWindow(contentRect: NSRect(x: 110, y: 140, width: 360, height: 220),
                          styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Rust Action Performance Fixture"
        window.isReleasedWhenClosed = false
        status.setAccessibilityIdentifier("rust.action-perf.generation")
        target.translatesAutoresizingMaskIntoConstraints = false
        target.widthAnchor.constraint(equalToConstant: 240).isActive = true
        target.heightAnchor.constraint(equalToConstant: 90).isActive = true
        target.onEscapeUp = { [weak self] in self?.delivered() }
        let stack = SlowStack(views: [target, status])
        stack.owner = self
        stack.orientation = .vertical
        stack.spacing = 12
        stack.edgeInsets = NSEdgeInsets(top: 25, left: 35, bottom: 25, right: 35)
        window.contentView = stack
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(target)
        let timer = Timer(timeInterval: 0.01, repeats: true) { [weak self] _ in self?.tick() }
        RunLoop.main.add(timer, forMode: .common)
        tick()
    }

    func delivered() {
        generation += 1
        successorArmed = true
        successorReads = 0
        readPasses = 0
        hungReads = 0
        hungCompleted = 0
        hungDurationMs = 0
        lastReadAt = 0
        let next = generation
        switch mode {
        case "immediate":
            visibleGeneration = next
            status.stringValue = "Generation: \(next)"
        case "delayed":
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(600)) { [weak self] in
                guard let self, self.generation == next else { return }
                self.visibleGeneration = next
                self.status.stringValue = "Generation: \(next)"
            }
        default: break
        }
    }

    func tick() {
        let commandPath = statePath + ".cmd"
        if let command = try? String(contentsOfFile: commandPath, encoding: .utf8) {
            try? FileManager.default.removeItem(atPath: commandPath)
            let value = command.trimmingCharacters(in: .whitespacesAndNewlines)
            if ["immediate", "unchanged", "delayed", "hung-first", "hung-later"].contains(value) {
                successorArmed = false
                events.removeAll(keepingCapacity: true)
                successorReads = 0
                readPasses = 0
                hungReads = 0
                hungCompleted = 0
                hungDurationMs = 0
                lastReadAt = 0
                mode = value
                commandSerial += 1
            }
        }
        let state: [String: Any] = [
            "pid": Int(getpid()), "active": NSApp.isActive, "mode": mode,
            "commandSerial": commandSerial, "generation": generation,
            "visibleGeneration": visibleGeneration, "events": events,
            "successorReads": successorReads, "readPasses": readPasses,
            "hungReads": hungReads, "hungCompleted": hungCompleted,
            "hungDurationMs": hungDurationMs,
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
