// DRAFT native fixture. Build/package only in the existing macOS 27 VM harness.
import AppKit
import CoreGraphics
import Foundation
let statePath = CommandLine.arguments[1]
let mode = CommandLine.arguments.count > 2 ? CommandLine.arguments[2] : "claim"
var actionCount = 0
var secureValueReads = 0
var editableValueReads = 0
var buttonTitleReads = 0
var roleReads = 0
var mainWindowId = 0
var duplicateWindowId = 0
var windowSubrole = ""
var compositorReady = false
func updateCompositorReadiness() {
    let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    func ready(_ id: Int) -> Bool {
        rows.contains { row in
            (row[kCGWindowNumber as String] as? NSNumber)?.intValue == id
                && (row[kCGWindowOwnerPID as String] as? NSNumber)?.intValue == Int(getpid())
                && ((row[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 0) > 0.01
        }
    }
    compositorReady = mainWindowId > 0 && ready(mainWindowId)
        && (duplicateWindowId == 0 || ready(duplicateWindowId))
}
func record() {
    let value: [String: Any] = ["pid": Int(getpid()), "actions": actionCount,
        "secureValueReads": secureValueReads, "editableValueReads": editableValueReads,
        "buttonTitleReads": buttonTitleReads, "roleReads": roleReads, "mode": mode,
        "windowId": mainWindowId, "duplicateWindowId": duplicateWindowId,
        "windowSubrole": windowSubrole, "compositorReady": compositorReady]
    if let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) {
        try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic)
    }
}
final class SecureCanary: NSView {
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .textField }
    override func accessibilitySubrole() -> NSAccessibility.Subrole? { .secureTextField }
    override func accessibilityValue() -> Any? {
        secureValueReads += 1; record(); return "NEVER-READ-THIS-CANARY"
    }
}
final class EditableCanary: NSView {
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .textField }
    override func accessibilityValue() -> Any? {
        editableValueReads += 1; record(); return "NEVER-READ-EDITABLE-CANARY"
    }
}
final class TrackedPopupButton: NSButton {
    override func accessibilityTitle() -> String? {
        buttonTitleReads += 1; record(); return super.accessibilityTitle()
    }
}
class TrackedLabel: NSTextField {
    override func accessibilityRole() -> NSAccessibility.Role? {
        roleReads += 1; record(); return .staticText
    }
}
final class SlowLabel: TrackedLabel {
    override func accessibilityRole() -> NSAccessibility.Role? {
        Thread.sleep(forTimeInterval: 0.8); return super.accessibilityRole()
    }
}
final class Fixture: NSObject, NSApplicationDelegate {
    var window: NSWindow!
    var duplicate: NSPanel?
    @objc func action() { actionCount += 1; record() }
    func applicationDidFinishLaunching(_ notification: Notification) {
        if mode == "target" {
            window = NSWindow(contentRect: NSRect(x: 350, y: 200, width: 440, height: 210),
                styleMask: [.titled], backing: .buffered, defer: false)
        } else {
            window = NSPanel(contentRect: NSRect(x: 350, y: 200, width: 440, height: 210),
                styleMask: [.titled, .nonactivatingPanel], backing: .buffered, defer: false)
        }
        window.title = "" // Classification must read AX content, not rely on a Quartz title.
        let root = NSView(frame: NSRect(x: 0, y: 0, width: 440, height: 210))
        let text = (mode == "ordinary" || mode == "target") ? "Weekly meeting reminder" : "macOS Security Alert"
        let label: NSTextField = mode == "slow" ? SlowLabel(labelWithString: text) : TrackedLabel(labelWithString: text)
        label.frame = NSRect(x: 20, y: 150, width: 400, height: 30)
        root.addSubview(label)
        let notice = NSTextField(labelWithString: "TEST FIXTURE - NO REAL SYSTEM REQUEST")
        notice.frame = NSRect(x: 20, y: 115, width: 400, height: 24)
        root.addSubview(notice)
        let button = TrackedPopupButton(title: "Allow", target: self, action: #selector(action))
        button.frame = NSRect(x: 280, y: 25, width: 120, height: 30)
        root.addSubview(button)
        let secure = SecureCanary(frame: NSRect(x: 20, y: 65, width: 250, height: 25))
        root.addSubview(secure)
        if mode != "target" {
            root.addSubview(EditableCanary(frame: NSRect(x: 20, y: 35, width: 180, height: 20)))
        }
        window.contentView = root
        window.orderFrontRegardless()
        mainWindowId = window.windowNumber
        windowSubrole = window.accessibilitySubrole()?.rawValue ?? ""
        if mode == "ambiguous" {
            let other = NSPanel(contentRect: NSRect(x: 350, y: 200, width: 440, height: 210),
                styleMask: [.titled, .nonactivatingPanel], backing: .buffered, defer: false)
            other.title = ""
            other.orderFrontRegardless()
            duplicateWindowId = other.windowNumber
            duplicate = other
        }
        Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { _ in
            updateCompositorReadiness()
            record()
        }
        updateCompositorReadiness()
        record()
    }
}
let app = NSApplication.shared
let fixture = Fixture()
app.delegate = fixture
app.setActivationPolicy(.accessory)
app.run()
