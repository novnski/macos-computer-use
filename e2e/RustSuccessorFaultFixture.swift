// Native AXPress fixture for the RM-039C paired-read failure contract. Each process runs one
// armed mode. The press returns normally; only the following Accessibility traversal is delayed.
import AppKit
import Foundation

final class Fixture: NSObject, NSApplicationDelegate {
    let statePath = CommandLine.arguments.dropFirst().first ?? ""
    let lock = NSLock()
    var mode = CommandLine.arguments.dropFirst(2).first ?? "normal"
    var pressCount = 0
    var rootReads = 0
    var childReads = 0
    var completedPasses = 0
    var firstPassAtMs = 0.0
    var rootFaultAtMs = 0.0
    var generation = 0
    var status = NSTextField(labelWithString: "Generation: 0")
    var window: FaultWindow!

    func applicationDidFinishLaunching(_ notification: Notification) {
        let area = NSScreen.screens.first?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
        window = FaultWindow(contentRect: NSRect(x: area.minX + 80, y: area.maxY - 310, width: 360, height: 240),
                             styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Rust Successor Fault Fixture"
        window.isReleasedWhenClosed = false
        window.fixture = self
        let button = PressTarget(frame: NSRect(x: 20, y: 155, width: 260, height: 35))
        button.fixture = self
        status.frame = NSRect(x: 20, y: 105, width: 260, height: 30)
        status.setAccessibilityIdentifier("rust.successor.status")
        let ordinary = NSTextField(labelWithString: "Ordinary row")
        ordinary.frame = NSRect(x: 20, y: 70, width: 260, height: 25)
        ordinary.setAccessibilityIdentifier("rust.successor.ordinary")
        let trailing = FaultChild(frame: NSRect(x: 20, y: 25, width: 260, height: 25))
        trailing.fixture = self
        let content = NSView(frame: NSRect(x: 0, y: 0, width: 360, height: 210))
        content.addSubview(button)
        content.addSubview(status)
        content.addSubview(ordinary)
        content.addSubview(trailing)
        window.contentView = content
        window.makeKeyAndOrderFront(nil)
        let timer = Timer(timeInterval: 0.02, repeats: true) { [weak self] _ in self?.tick() }
        RunLoop.main.add(timer, forMode: .common)
        tick()
    }

    func pressed() {
        lock.lock()
        pressCount += 1
        let next = pressCount
        let selected = mode
        lock.unlock()
        writeState()
        if selected == "normal" || selected == "cap" {
            let delay = selected == "cap" ? 2.0 : 0.6
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                guard let self else { return }
                self.lock.lock()
                self.generation = next
                self.lock.unlock()
                self.status.stringValue = "Generation: \(next)"
                self.writeState()
            }
        }
    }

    func rootRole() -> NSAccessibility.Role? {
        lock.lock()
        if pressCount > 0 { rootReads += 1 }
        let shouldHang = pressCount > 0 && (mode == "first_fail" ||
                         (mode == "later_fail" && completedPasses >= 1 && rootReads >= 2))
        if shouldHang && rootFaultAtMs == 0 { rootFaultAtMs = ProcessInfo.processInfo.systemUptime * 1000 }
        lock.unlock()
        writeState()
        if shouldHang { Thread.sleep(forTimeInterval: 4.0) }
        return .window
    }

    func childRole() -> NSAccessibility.Role? {
        lock.lock()
        if pressCount > 0 {
            childReads += 1
            if mode == "later_fail" {
                completedPasses += 1
                if firstPassAtMs == 0 { firstPassAtMs = ProcessInfo.processInfo.systemUptime * 1000 }
            }
        }
        let shouldHang = pressCount > 0 && mode == "partial"
        lock.unlock()
        writeState()
        if shouldHang { Thread.sleep(forTimeInterval: 4.0) }
        return .staticText
    }

    func tick() {
        let commandPath = statePath + ".cmd"
        if let command = try? String(contentsOfFile: commandPath, encoding: .utf8) {
            try? FileManager.default.removeItem(atPath: commandPath)
            let requested = command.trimmingCharacters(in: .whitespacesAndNewlines)
            if requested == "normal" {
                lock.lock()
                mode = requested
                lock.unlock()
            }
        }
        writeState()
    }

    func writeState() {
        guard !statePath.isEmpty else { return }
        lock.lock()
        let value: [String: Any] = ["pid": Int(getpid()), "active": NSApp.isActive,
                                    "mode": mode, "pressCount": pressCount,
                                    "rootReads": rootReads, "childReads": childReads,
                                    "completedPasses": completedPasses,
                                    "firstPassAtMs": firstPassAtMs, "rootFaultAtMs": rootFaultAtMs,
                                    "generation": generation]
        lock.unlock()
        if let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) {
            try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic)
        }
    }
}

final class FaultWindow: NSWindow {
    weak var fixture: Fixture?
    override func accessibilityRole() -> NSAccessibility.Role? {
        fixture?.rootRole() ?? .window
    }
}

final class PressTarget: NSView {
    weak var fixture: Fixture?
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .button }
    override func accessibilityTitle() -> String? { "Press once" }
    override func accessibilityIdentifier() -> String { "rust.successor.press" }
    override func accessibilityPerformPress() -> Bool { fixture?.pressed(); return true }
}

final class FaultChild: NSView {
    weak var fixture: Fixture?
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { fixture?.childRole() ?? .staticText }
    override func accessibilityLabel() -> String? { "Trailing required row" }
    override func accessibilityIdentifier() -> String { "rust.successor.trailing" }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let fixture = Fixture()
app.delegate = fixture
app.run()
