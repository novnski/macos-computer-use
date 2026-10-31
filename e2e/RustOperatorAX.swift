// VM-only native Accessibility driver. Exercises actual NSButton/NSTableView actions and values.
import AppKit
import ApplicationServices

guard ProcessInfo.processInfo.environment["MACOS_COMPUTER_USE_E2E_VM"] == "1",
      CommandLine.arguments.count >= 3, let pid = Int32(CommandLine.arguments[1]), pid > 0 else { exit(64) }
let operation = CommandLine.arguments[2]
let identifier = CommandLine.arguments.count > 3 ? CommandLine.arguments[3] : ""
let app = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(app, 0.5)
func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success ? value : nil
}
func children(_ element: AXUIElement) -> [AXUIElement] { attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] }
let windows = attribute(app, kAXWindowsAttribute) as? [AXUIElement] ?? []
var nodes: [[String: Any]] = []
var found: AXUIElement?
var visited = 0
func walk(_ element: AXUIElement, _ depth: Int) {
    visited += 1
    guard visited <= 12000, depth <= 40 else { return }
    let id = attribute(element, "AXIdentifier") as? String ?? ""
    let role = attribute(element, kAXRoleAttribute) as? String ?? ""
    let title = attribute(element, kAXTitleAttribute) as? String ?? ""
    let value = attribute(element, kAXValueAttribute)
    var node: [String: Any] = ["id": id, "role": role, "title": title]
    if let number = value as? NSNumber { node["value"] = number }
    else if let string = value as? String { node["value"] = String(string.prefix(500)) }
    nodes.append(node)
    if id == identifier { found = element }
    for child in children(element) { walk(child, depth + 1) }
}
for window in windows { walk(window, 0) }
if operation == "dump" {
    let data = try JSONSerialization.data(withJSONObject: nodes, options: [.sortedKeys])
    print(String(decoding: data, as: UTF8.self)); exit(0)
}
guard let element = found else { fputs("operator_control_not_found\n", stderr); exit(2) }
if operation == "press" {
    guard AXUIElementPerformAction(element, kAXPressAction as CFString) == .success else { exit(3) }
    print("pressed"); exit(0)
}
if operation == "value" {
    let value = attribute(element, kAXValueAttribute)
    let result: Any
    if let number = value as? NSNumber { result = number }
    else if let string = value as? String { result = string }
    else { result = NSNull() }
    let data = try JSONSerialization.data(withJSONObject: ["value": result], options: [.sortedKeys])
    print(String(decoding: data, as: UTF8.self)); exit(0)
}
exit(64)
