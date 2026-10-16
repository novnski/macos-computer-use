// E2E helper: press an item of macOS Computer Use Worker's menu-bar menu through Accessibility, as a user
// would. Prints {"trusted":Bool,"pressed":Bool}. Requires the test process to have Accessibility.
import AppKit
func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}
func finish(_ trusted: Bool, _ pressed: Bool) -> Never {
    print("{\"trusted\":\(trusted),\"pressed\":\(pressed)}"); exit(pressed ? 0 : 1)
}
guard AXIsProcessTrusted() else { finish(false, false) }
let requestedPID = CommandLine.arguments.count > 2 ? pid_t(CommandLine.arguments[2]) : nil
let running = NSRunningApplication.runningApplications(withBundleIdentifier: "dev.novnski.macos-computer-use.worker")
guard CommandLine.arguments.count > 1,
      let app = running.first(where: { requestedPID == nil || $0.processIdentifier == requestedPID }),
      let bar = attribute(AXUIElementCreateApplication(app.processIdentifier), "AXExtrasMenuBar"),
      let item = (attribute(bar as! AXUIElement, kAXChildrenAttribute) as? [AXUIElement])?.first else { finish(true, false) }
AXUIElementPerformAction(item, kAXPressAction as CFString)
usleep(300_000)
let menu = (attribute(item, kAXChildrenAttribute) as? [AXUIElement])?.first
for entry in menu.flatMap({ attribute($0, kAXChildrenAttribute) as? [AXUIElement] }) ?? [] where attribute(entry, kAXTitleAttribute) as? String == CommandLine.arguments[1] {
    finish(true, AXUIElementPerformAction(entry, kAXPressAction as CFString) == .success)
}
if let menu = menu { AXUIElementPerformAction(menu, kAXCancelAction as CFString) }
finish(true, false)
