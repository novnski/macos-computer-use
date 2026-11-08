// E2E helper: reads and presses macOS Computer Use Worker's setup window and status menu through
// Accessibility, as a user would, for one exact process ID. Prints one JSON object.
//   dump <pid>                       windows with their texts and buttons
//   press <pid> <button title>       press a button in the setup window
//   close <pid>                      press the setup window's close button
//   menu <pid> [title…]              open the status menu, read it, then press each title in turn
//                                    (a row title opens its submenu); without titles it only reads
//   popup <pid> <identifier> <item>  choose an item of a window's pop-up button by its AXIdentifier
import AppKit

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}
func children(_ element: AXUIElement) -> [AXUIElement] { attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] }
func string(_ element: AXUIElement, _ name: String) -> String? { attribute(element, name) as? String }
func emit(_ object: [String: Any]) -> Never {
    let data = (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data("{}".utf8)
    print(String(decoding: data, as: UTF8.self))
    exit(object["ok"] as? Bool == false ? 1 : 0)
}
guard AXIsProcessTrusted() else { emit(["ok": false, "error": "not_trusted"]) }
let arguments = CommandLine.arguments
guard arguments.count > 2, let pid = pid_t(arguments[2]) else { emit(["ok": false, "error": "usage"]) }
let app = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(app, 3)

func walk(_ element: AXUIElement, _ out: inout [[String: Any]], depth: Int = 0) {
    guard depth < 25 else { return }
    let role = string(element, kAXRoleAttribute) ?? ""
    if role == kAXStaticTextRole as String, let value = string(element, kAXValueAttribute), !value.isEmpty { out.append(["text": value]) }
    if role == kAXButtonRole as String {
        let title = string(element, kAXTitleAttribute) ?? ""
        let subrole = string(element, kAXSubroleAttribute) ?? ""
        if !title.isEmpty || subrole == kAXCloseButtonSubrole as String { out.append(["button": title.isEmpty ? subrole : title, "enabled": attribute(element, kAXEnabledAttribute) as? Bool ?? false]) }
    }
    for child in children(element) { walk(child, &out, depth: depth + 1) }
}
func windows() -> [AXUIElement] { attribute(app, kAXWindowsAttribute) as? [AXUIElement] ?? [] }
func dump() -> [[String: Any]] {
    windows().map { window in
        var items: [[String: Any]] = []
        walk(window, &items)
        return ["title": string(window, kAXTitleAttribute) ?? "", "items": items]
    }
}
func find(_ element: AXUIElement, button title: String) -> AXUIElement? {
    if string(element, kAXRoleAttribute) == kAXButtonRole as String, string(element, kAXTitleAttribute) == title { return element }
    for child in children(element) { if let found = find(child, button: title) { return found } }
    return nil
}
func menuItems(_ menu: AXUIElement) -> [[String: Any]] {
    children(menu).map { item in
        var row: [String: Any] = ["title": string(item, kAXTitleAttribute) ?? "", "enabled": attribute(item, kAXEnabledAttribute) as? Bool ?? false]
        if let submenu = children(item).first, string(submenu, kAXRoleAttribute) == kAXMenuRole as String { row["submenu"] = children(submenu).map { string($0, kAXTitleAttribute) ?? "" } }
        return row
    }
}

switch arguments[1] {
case "dump":
    emit(["ok": true, "windows": dump()])
case "press":
    guard arguments.count > 3 else { emit(["ok": false, "error": "usage"]) }
    for window in windows() { if let button = find(window, button: arguments[3]) {
        let enabled = attribute(button, kAXEnabledAttribute) as? Bool ?? false
        guard enabled else { emit(["ok": false, "error": "disabled", "button": arguments[3]]) }
        emit(["ok": AXUIElementPerformAction(button, kAXPressAction as CFString) == .success, "button": arguments[3]])
    } }
    emit(["ok": false, "error": "not_found", "button": arguments[3], "windows": dump()])
case "close":
    for window in windows() { if let close = attribute(window, kAXCloseButtonAttribute) {
        emit(["ok": AXUIElementPerformAction(close as! AXUIElement, kAXPressAction as CFString) == .success])
    } }
    emit(["ok": false, "error": "no_window"])
case "menu":
    guard let bar = attribute(app, "AXExtrasMenuBar"), let item = children(bar as! AXUIElement).first else { emit(["ok": false, "error": "no_status_item"]) }
    AXUIElementPerformAction(item, kAXPressAction as CFString)
    usleep(400_000)
    guard var menu = children(item).first else { emit(["ok": false, "error": "menu_not_open"]) }
    let read = menuItems(menu)
    var pressed: [String] = []
    for title in arguments.dropFirst(3) {
        // Items with a subtitle report "title, subtitle".
        guard let entry = children(menu).first(where: { string($0, kAXTitleAttribute) == title || string($0, kAXTitleAttribute)?.hasPrefix("\(title), ") == true }) else {
            AXUIElementPerformAction(menu, kAXCancelAction as CFString)
            emit(["ok": false, "error": "item_not_found", "title": title, "menu": read, "pressed": pressed])
        }
        if let submenu = children(entry).first, string(submenu, kAXRoleAttribute) == kAXMenuRole as String {
            AXUIElementPerformAction(entry, kAXPressAction as CFString)
            usleep(300_000)
            menu = submenu
        } else {
            guard AXUIElementPerformAction(entry, kAXPressAction as CFString) == .success else { emit(["ok": false, "error": "press_failed", "title": title]) }
        }
        pressed.append(title)
    }
    if pressed.isEmpty || pressed.count < arguments.count - 3 { AXUIElementPerformAction(menu, kAXCancelAction as CFString) }
    if arguments.count == 3 { AXUIElementPerformAction(menu, kAXCancelAction as CFString) }
    emit(["ok": true, "menu": read, "pressed": pressed])
case "popup":
    guard arguments.count > 4 else { emit(["ok": false, "error": "usage"]) }
    func popup(_ element: AXUIElement, depth: Int = 0) -> AXUIElement? {
        guard depth < 25 else { return nil }
        if string(element, kAXRoleAttribute) == kAXPopUpButtonRole as String, string(element, "AXIdentifier") == arguments[3] { return element }
        for child in children(element) { if let found = popup(child, depth: depth + 1) { return found } }
        return nil
    }
    for window in windows() { if let button = popup(window) {
        // A pop-up menu opens reliably only in the key window of the active app.
        AXUIElementSetAttributeValue(app, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
        AXUIElementPerformAction(window, kAXRaiseAction as CFString)
        usleep(200_000)
        AXUIElementPerformAction(button, kAXPressAction as CFString)
        usleep(300_000)
        if !children(button).contains(where: { string($0, kAXRoleAttribute) == kAXMenuRole as String }) {
            AXUIElementPerformAction(button, "AXShowMenu" as CFString)
            usleep(300_000)
        }
        guard let menu = children(button).first(where: { string($0, kAXRoleAttribute) == kAXMenuRole as String }),
            let item = children(menu).first(where: { string($0, kAXTitleAttribute) == arguments[4] })
        else {
            if let menu = children(button).first { AXUIElementPerformAction(menu, kAXCancelAction as CFString) }
            emit(["ok": false, "error": "item_not_found", "item": arguments[4], "value": string(button, kAXValueAttribute) ?? ""])
        }
        emit(["ok": AXUIElementPerformAction(item, kAXPressAction as CFString) == .success, "item": arguments[4]])
    } }
    emit(["ok": false, "error": "not_found", "popup": arguments[3], "windows": dump()])
case "windows":
    // CoreGraphics window numbers for screenshots (Accessibility does not expose them).
    let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
    emit(["ok": true, "windows": rows.filter { ($0[kCGWindowOwnerPID as String] as? Int) == Int(pid) }.map { ["id": $0[kCGWindowNumber as String] ?? 0, "layer": $0[kCGWindowLayer as String] ?? 0, "title": $0[kCGWindowName as String] ?? "", "bounds": $0[kCGWindowBounds as String] ?? [:]] }])
case "menu-shot":
    // Opens the status menu, captures it with the status item, then closes it.
    guard arguments.count > 3, let bar = attribute(app, "AXExtrasMenuBar"), let item = children(bar as! AXUIElement).first else { emit(["ok": false, "error": "no_status_item"]) }
    AXUIElementPerformAction(item, kAXPressAction as CFString)
    usleep(600_000)
    var union = CGRect.null
    if let position = attribute(item, kAXPositionAttribute), let size = attribute(item, kAXSizeAttribute) {
        var point = CGPoint.zero, extent = CGSize.zero
        AXValueGetValue(position as! AXValue, .cgPoint, &point); AXValueGetValue(size as! AXValue, .cgSize, &extent)
        union = CGRect(origin: point, size: extent)
    }
    let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
    for row in rows where (row[kCGWindowOwnerPID as String] as? Int) == Int(pid) && (row[kCGWindowLayer as String] as? Int) == 101 {
        if let bounds = row[kCGWindowBounds as String] as? [String: Any], let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary) { union = union.union(rect) }
    }
    let read = children(item).first.map(menuItems) ?? []
    if !union.isNull {
        union = union.insetBy(dx: -10, dy: -8)
        let process = Process(); process.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
        process.arguments = ["-x", "-R\(Int(union.minX)),\(Int(max(0, union.minY))),\(Int(union.width)),\(Int(union.height))", arguments[3]]
        try? process.run(); process.waitUntilExit()
    }
    if let menu = children(item).first { AXUIElementPerformAction(menu, kAXCancelAction as CFString) }
    emit(["ok": !union.isNull, "menu": read])
default:
    emit(["ok": false, "error": "usage"])
}
