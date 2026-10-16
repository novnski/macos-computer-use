// E2E helper: read and press the worker's Activity Timeline window through Accessibility, as a
// user would, without opening any menu. Usage: TimelineAX <worker pid> rows | press <title> |
// press-sheet <title>. Prints JSON; requires Accessibility for the test process.
import AppKit

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}
func children(_ element: AXUIElement) -> [AXUIElement] { attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] }
func output(_ object: [String: Any]) -> Never {
    let data = try! JSONSerialization.data(withJSONObject: object)
    FileHandle.standardOutput.write(data)
    exit(0)
}
guard AXIsProcessTrusted() else { output(["trusted": false]) }
let arguments = CommandLine.arguments
guard arguments.count > 2, let pid = pid_t(arguments[1]) else { output(["trusted": true, "error": "usage"]) }
let application = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(application, 3)
let windows = attribute(application, kAXWindowsAttribute) as? [AXUIElement] ?? []
guard let window = windows.first(where: { attribute($0, kAXTitleAttribute) as? String == "Activity Timeline" }) else {
    output(["trusted": true, "window": false, "windows": windows.compactMap { attribute($0, kAXTitleAttribute) as? String }])
}
func find(_ root: AXUIElement, depth: Int = 0, _ match: (AXUIElement) -> Bool) -> AXUIElement? {
    if match(root) { return root }
    guard depth < 12 else { return nil }
    for child in children(root) { if let found = find(child, depth: depth + 1, match) { return found } }
    return nil
}
func buttons(_ root: AXUIElement) -> [String] {
    var titles: [String] = []
    func walk(_ element: AXUIElement, _ depth: Int) {
        if attribute(element, kAXRoleAttribute) as? String == kAXButtonRole, let title = attribute(element, kAXTitleAttribute) as? String { titles.append(title) }
        if depth < 12 { for child in children(element) { walk(child, depth + 1) } }
    }
    walk(root, 0)
    return titles
}
switch arguments[2] {
case "rows":
    let table = find(window) { attribute($0, kAXIdentifierAttribute) as? String == "activity.table" }
    let rows = table.flatMap { attribute($0, kAXRowsAttribute) as? [AXUIElement] }?.count
    let count = find(window) { attribute($0, kAXIdentifierAttribute) as? String == "activity.count" }.flatMap { attribute($0, kAXValueAttribute) as? String }
    let sheets = children(window).filter { attribute($0, kAXRoleAttribute) as? String == "AXSheet" }
    output(["trusted": true, "window": true, "rows": rows ?? -1, "count": count ?? "", "buttons": buttons(window), "sheet": !sheets.isEmpty,
            "main": attribute(window, kAXMainAttribute) as? Bool ?? false, "focused": attribute(window, kAXFocusedAttribute) as? Bool ?? false])
case "press", "press-sheet":
    guard arguments.count > 3 else { output(["trusted": true, "error": "usage"]) }
    var root = window
    if arguments[2] == "press-sheet" {
        var sheet: AXUIElement?
        for _ in 0..<30 {
            sheet = children(window).first { attribute($0, kAXRoleAttribute) as? String == "AXSheet" }
            if sheet != nil { break }
            usleep(100_000)
        }
        guard let found = sheet else { output(["trusted": true, "window": true, "pressed": false, "error": "no sheet"]) }
        root = found
    }
    guard let button = find(root, { attribute($0, kAXRoleAttribute) as? String == kAXButtonRole && attribute($0, kAXTitleAttribute) as? String == arguments[3] }) else {
        output(["trusted": true, "window": true, "pressed": false, "buttons": buttons(root)])
    }
    output(["trusted": true, "window": true, "pressed": AXUIElementPerformAction(button, kAXPressAction as CFString) == .success])
default:
    output(["trusted": true, "error": "unknown command"])
}
