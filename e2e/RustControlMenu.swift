// VM-only end-to-end driver for the preview's real native application menu.
import AppKit
import ApplicationServices

guard ProcessInfo.processInfo.environment["MACOS_COMPUTER_USE_E2E_VM"] == "1",
      CommandLine.arguments.count == 3,
      let pid = Int32(CommandLine.arguments[1]), pid > 0 else { exit(64) }
let title = CommandLine.arguments[2]
guard ["Pause computer use", "Resume computer use", "Stop all computer use", "Refresh status", "Quit Computer Use", "Settings…", "Activity Timeline…", "Permissions and control…", "Capture Privacy…"].contains(title) else { exit(64) }
let app = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(app, 0.5)
func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}
func children(_ element: AXUIElement) -> [AXUIElement] {
    (attribute(element, kAXChildrenAttribute) as? [AXUIElement]) ?? []
}
var visited = 0
func find(_ element: AXUIElement, _ depth: Int) -> AXUIElement? {
    visited += 1
    guard depth < 8, visited < 1000 else { return nil }
    if attribute(element, kAXTitleAttribute) as? String == title { return element }
    for child in children(element) { if let item = find(child, depth + 1) { return item } }
    return nil
}
guard let raw = attribute(app, kAXMenuBarAttribute), CFGetTypeID(raw) == AXUIElementGetTypeID() else { exit(2) }
let bar = unsafeBitCast(raw, to: AXUIElement.self)
for menu in children(bar).prefix(12) {
    _ = AXUIElementPerformAction(menu, kAXPressAction as CFString)
    Thread.sleep(forTimeInterval: 0.08)
    visited = 0
    if let item = find(menu, 0), AXUIElementPerformAction(item, kAXPressAction as CFString) == .success {
        print("pressed")
        exit(0)
    }
}
fputs("menu_item_unavailable\n", stderr)
exit(1)
