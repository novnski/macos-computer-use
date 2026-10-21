import AppKit
import CoreGraphics
import Darwin

// A clearly identified ordinary native process, never a real macOS consent dialog. Both this
// fixture and its caller refuse the host. Tests change modes through a private command file.
var hypervisor: Int32 = 0
var hypervisorSize = MemoryLayout<Int32>.size
guard ProcessInfo.processInfo.environment["MACOS_COMPUTER_USE_E2E_VM"] == "1",
      sysctlbyname("kern.hv_vmm_present", &hypervisor, &hypervisorSize, nil, 0) == 0,
      hypervisor == 1, CommandLine.arguments.count == 2 else { exit(78) }
let statePath = CommandLine.arguments[1]
var mode = "hidden"
var reads = 0
var buttonTitleReads = 0
var secureValueReads = 0
var windowFaults = 0
var groupFaults = 0
var terminalChildrenReads = 0
var actions = 0
var inputEvents = 0
weak var fixture: Fixture?

final class PromptWindow: NSWindow {
    // Keep the AXTitle attribute adversarial without also drawing that string as a title-bar
    // AXStaticText child. The product deliberately reads eligible static text, never AXTitle.
    override func accessibilityTitle() -> String? {
        "macOS Computer Use PRIVATE_WINDOW_TITLE_CANARY — test stand-in"
    }
    override func isAccessibilitySelectorAllowed(_ selector: Selector) -> Bool {
        if mode == "window-unsupported-children" && selector == #selector(accessibilityChildren) {
            windowFaults += 1
            fixture?.writeState()
            return false
        }
        return super.isAccessibilitySelectorAllowed(selector)
    }
    override func accessibilityChildren() -> [Any]? {
        reads += 1
        fixture?.writeState()
        // Deliberate native IPC fault: the product must time out this attribute, not await it.
        if mode == "unreadable" { Thread.sleep(forTimeInterval: 0.75) }
        if mode == "window-missing-children" {
            windowFaults += 1
            fixture?.writeState()
            return nil
        }
        return super.accessibilityChildren()
    }
}

final class PromptGroup: NSView {
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .group }
    override func isAccessibilitySelectorAllowed(_ selector: Selector) -> Bool {
        if mode == "group-unsupported-children" && selector == #selector(accessibilityChildren) {
            groupFaults += 1
            fixture?.writeState()
            return false
        }
        return super.isAccessibilitySelectorAllowed(selector)
    }
    override func accessibilityChildren() -> [Any]? {
        if mode == "group-missing-children" {
            groupFaults += 1
            fixture?.writeState()
            return nil
        }
        return super.accessibilityChildren()
    }
}

final class ReceiptImage: NSView {
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .image }
    override func accessibilityChildren() -> [Any]? {
        terminalChildrenReads += 1
        fixture?.writeState()
        return nil
    }
}

final class ReceiptButton: NSButton {
    override func accessibilityTitle() -> String? {
        buttonTitleReads += 1
        fixture?.writeState()
        return "macOS Computer Use PRIVATE_BUTTON_CANARY"
    }
    override func accessibilityPerformPress() -> Bool {
        fixture?.pressed()
        return true
    }
}

final class ReceiptSecureField: NSSecureTextField {
    override func accessibilityValue() -> String? {
        secureValueReads += 1
        fixture?.writeState()
        return "macOS Computer Use PRIVATE_SECURE_CANARY"
    }
}

final class Fixture: NSObject, NSApplicationDelegate {
    var window: PromptWindow!
    let label = NSTextField(labelWithString: "Unrelated native test stand-in PRIVATE_STATIC_CANARY")
    var timer: Timer?

    func applicationDidFinishLaunching(_ notification: Notification) {
        let area = NSScreen.screens.first?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
        window = PromptWindow(contentRect: NSRect(x: area.minX + 70, y: area.minY + 60, width: 510, height: 220),
                              styleMask: [.titled], backing: .buffered, defer: false)
        window.title = "Capture confirmation test stand-in"
        window.isReleasedWhenClosed = false
        let content = PromptGroup(frame: NSRect(x: 0, y: 0, width: 510, height: 220))
        label.frame = NSRect(x: 20, y: 140, width: 470, height: 45)
        label.maximumNumberOfLines = 2
        let button = ReceiptButton(title: "Test button — must never be pressed", target: self, action: #selector(pressed))
        button.frame = NSRect(x: 20, y: 20, width: 330, height: 32)
        let secure = ReceiptSecureField(frame: NSRect(x: 20, y: 80, width: 300, height: 24))
        secure.stringValue = "PRIVATE_SECURE_CANARY"
        content.addSubview(label)
        content.addSubview(button)
        content.addSubview(secure)
        content.addSubview(ReceiptImage(frame: NSRect(x: 440, y: 20, width: 20, height: 20)))
        window.contentView = content
        NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp, .leftMouseDown, .rightMouseDown]) { event in
            inputEvents += 1
            self.writeState()
            return event
        }
        timer = Timer(timeInterval: 0.02, repeats: true) { [weak self] _ in
            self?.readCommand()
            self?.writeState()
        }
        RunLoop.main.add(timer!, forMode: .common)
        writeState()
    }

    @objc func pressed() { actions += 1; writeState() }

    func readCommand() {
        guard let command = try? String(contentsOfFile: statePath + ".cmd", encoding: .utf8), command != mode else { return }
        mode = command
        label.stringValue = mode == "matching"
            ? "macOS Computer Use is named by this test stand-in PRIVATE_STATIC_CANARY"
            : "Unrelated native test stand-in PRIVATE_STATIC_CANARY"
        if mode == "hidden" { window.orderOut(nil) } else { window.orderFrontRegardless() }
        NSAccessibility.post(element: window as Any, notification: .layoutChanged)
        writeState()
    }

    func writeState() {
        let rows = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? [])
        let visible = rows.contains { ($0[kCGWindowOwnerPID as String] as? Int) == Int(getpid()) }
        let row: [String: Any] = ["pid": Int(getpid()), "mode": mode, "visible": visible,
                                  "active": NSApp.isActive, "reads": reads, "actions": actions,
                                  "inputEvents": inputEvents, "buttonTitleReads": buttonTitleReads,
                                  "secureValueReads": secureValueReads, "windowFaults": windowFaults,
                                  "groupFaults": groupFaults, "terminalChildrenReads": terminalChildrenReads]
        guard let data = try? JSONSerialization.data(withJSONObject: row) else { return }
        try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic)
    }
}

let app = NSApplication.shared
let delegate = Fixture()
fixture = delegate
app.delegate = delegate
// Accessory apps can show native windows without activating. Real prohibited system agents are
// also considered by the product, but a normal fixture cannot create windows under that policy.
app.setActivationPolicy(.accessory)
app.run()
