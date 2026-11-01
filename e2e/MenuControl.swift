// E2E helper: select one real worker status-menu item and prove its menu closed.
// AppKit can defer a selected item's action until tracking ends; AXCancel commits that
// already-selected item. The leaf press is never repeated, including after uncertain results.
import AppKit
import ApplicationServices

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}
func children(_ element: AXUIElement) -> (AXError, [AXUIElement]) {
    var value: CFTypeRef?
    let result = AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &value)
    return (result, value as? [AXUIElement] ?? [])
}
func frame(_ element: AXUIElement) -> CGRect? {
    guard let position = attribute(element, kAXPositionAttribute), let size = attribute(element, kAXSizeAttribute),
          CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
    var point = CGPoint.zero
    var dimensions = CGSize.zero
    guard AXValueGetValue(unsafeBitCast(position, to: AXValue.self), .cgPoint, &point),
          AXValueGetValue(unsafeBitCast(size, to: AXValue.self), .cgSize, &dimensions),
          [point.x, point.y, dimensions.width, dimensions.height].allSatisfy(\.isFinite),
          dimensions.width > 1, dimensions.height > 1 else { return nil }
    return CGRect(origin: point, size: dimensions)
}
func onScreen(_ element: AXUIElement) -> Bool {
    guard let rect = frame(element) else { return false }
    var display: CGDirectDisplayID = 0
    var count: UInt32 = 0
    return CGGetDisplaysWithPoint(CGPoint(x: rect.midX, y: rect.midY), 1, &display, &count) == .success && count > 0
}
func output(_ result: [String: Any], success: Bool = false) -> Never {
    let data = (try? JSONSerialization.data(withJSONObject: result)) ?? Data("{}".utf8)
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
    exit(success ? 0 : 1)
}
guard AXIsProcessTrusted() else { output(["trusted": false, "pressed": false, "closed": false]) }
let arguments = CommandLine.arguments
guard arguments.count == 2 || arguments.count == 3 else {
    output(["trusted": true, "pressed": false, "closed": false, "error": "usage"])
}
let requestedPID = arguments.count == 3 ? pid_t(arguments[2]) : nil
if arguments.count == 3 && (requestedPID == nil || requestedPID! <= 0) {
    output(["trusted": true, "pressed": false, "closed": false, "error": "invalid_pid"])
}
let running = NSRunningApplication.runningApplications(withBundleIdentifier: "dev.novnski.macos-computer-use.worker")
guard let app = running.first(where: { requestedPID == nil || $0.processIdentifier == requestedPID }) else {
    output(["trusted": true, "pressed": false, "closed": false, "error": "worker_not_found"])
}
let root = AXUIElementCreateApplication(app.processIdentifier)
AXUIElementSetMessagingTimeout(root, 0.3)
guard let rawBar = attribute(root, "AXExtrasMenuBar"), CFGetTypeID(rawBar) == AXUIElementGetTypeID(),
      let item = children(unsafeBitCast(rawBar, to: AXUIElement.self)).1.first else {
    output(["trusted": true, "pressed": false, "closed": false, "error": "status_item_unavailable"])
}
AXUIElementSetMessagingTimeout(item, 0.3)
func menuState() -> (AXUIElement?, Bool) {
    let (itemCode, itemChildren) = children(item)
    if itemCode == .cannotComplete { return (nil, false) }
    if let menu = itemChildren.first(where: { attribute($0, kAXRoleAttribute) as? String == kAXMenuRole as String && onScreen($0) }) {
        return (menu, true)
    }
    let (rootCode, rootChildren) = children(root)
    if rootCode != .success { return (nil, false) }
    return (rootChildren.first(where: { attribute($0, kAXRoleAttribute) as? String == kAXMenuRole as String && onScreen($0) }), true)
}
func closeMenu(grace: TimeInterval) -> (Bool, String) {
    let start = Date()
    let deadline = start.addingTimeInterval(2.5)
    var cancelled = false
    var quietSince: Date?
    while Date() < deadline {
        let (menu, responsive) = menuState()
        if let menu = menu {
            quietSince = nil
            if !cancelled && Date().timeIntervalSince(start) >= grace {
                _ = AXUIElementPerformAction(menu, kAXCancelAction as CFString)
                cancelled = true
            }
        } else if responsive {
            let since = quietSince ?? Date()
            quietSince = since
            if Date().timeIntervalSince(since) >= 0.25 {
                return (true, cancelled ? "ax_cancel" : "already_closed")
            }
        } else {
            quietSince = nil
        }
        usleep(50_000)
    }
    return (false, "close_unconfirmed")
}
let initial = menuState()
guard initial.1, initial.0 == nil else {
    output(["trusted": true, "pressed": false, "closed": false, "uncertain": true,
            "error": initial.1 ? "menu_already_open" : "owner_unresponsive"])
}
let openCode = AXUIElementPerformAction(item, kAXPressAction as CFString)
var opened: AXUIElement?
let openDeadline = Date().addingTimeInterval(2)
while Date() < openDeadline {
    if let menu = menuState().0 { opened = menu; break }
    usleep(50_000)
}
guard let menu = opened else {
    let (closed, cleanup) = closeMenu(grace: 0)
    output(["trusted": true, "pressed": false, "closed": closed, "cleanup": cleanup,
            "error": "menu_open_unconfirmed", "openCode": openCode.rawValue, "uncertain": true])
}
let matches = children(menu).1.filter { attribute($0, kAXTitleAttribute) as? String == arguments[1] }
guard matches.count == 1, let entry = matches.first,
      (attribute(entry, kAXEnabledAttribute) as? Bool) == true else {
    let (closed, cleanup) = closeMenu(grace: 0)
    output(["trusted": true, "pressed": false, "closed": closed, "cleanup": cleanup,
            "error": matches.count == 1 ? "item_disabled_or_unreadable" : "item_not_unique", "uncertain": !closed])
}
let pressCode = AXUIElementPerformAction(entry, kAXPressAction as CFString)
let (closed, cleanup) = closeMenu(grace: 0.3)
let pressed = pressCode == .success
output(["trusted": true, "pressed": pressed, "closed": closed, "cleanup": cleanup,
        "pressCode": pressCode.rawValue, "uncertain": !pressed || !closed], success: pressed && closed)
