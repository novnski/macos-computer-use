// VM-only driver for the app's real status-item menu, including an app row's submenu and the global
// Stop chord. A leaf press is never repeated, including after an uncertain result (see MenuControl).
import AppKit
import ApplicationServices

guard ProcessInfo.processInfo.environment["MACOS_COMPUTER_USE_E2E_VM"] == "1",
      CommandLine.arguments.count >= 3, let pid = Int32(CommandLine.arguments[1]), pid > 0 else { exit(64) }
let operation = CommandLine.arguments[2]
let arguments = Array(CommandLine.arguments.dropFirst(3))
func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}
func children(_ element: AXUIElement) -> [AXUIElement] { attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] }
func role(_ element: AXUIElement) -> String { attribute(element, kAXRoleAttribute) as? String ?? "" }
func title(_ element: AXUIElement) -> String { attribute(element, kAXTitleAttribute) as? String ?? "" }
func output(_ result: [String: Any], success: Bool) -> Never {
    let data = (try? JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])) ?? Data("{}".utf8)
    FileHandle.standardOutput.write(data + Data("\n".utf8))
    exit(success ? 0 : 1)
}
guard AXIsProcessTrusted() else { output(["trusted": false, "pressed": false], success: false) }
if operation == "hotkey" {
    // Control-Option-Command-period, the documented global Stop. Press and release each
    // modifier key as a user would. Posting only the period with modifier flags left Control,
    // Option and Command set in the system-wide flags state for every later suite.
    func post(_ key: CGKeyCode, _ down: Bool, _ flags: CGEventFlags) {
        guard let event = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: down) else { exit(3) }
        event.flags = flags
        event.post(tap: .cghidEventTap)
        usleep(30_000)
    }
    let modifiers: [(CGKeyCode, CGEventFlags)] = [(55, .maskCommand), (59, .maskControl), (58, .maskAlternate)]
    var held: CGEventFlags = []
    for (key, flag) in modifiers { held.insert(flag); post(key, true, held) }
    post(47, true, held)
    post(47, false, held)
    for (key, flag) in modifiers.reversed() { held.remove(flag); post(key, false, held) }
    let leftover = CGEventSource.flagsState(.combinedSessionState).intersection([.maskCommand, .maskControl, .maskAlternate])
    output(["pressed": true, "modifiersReleased": leftover.isEmpty], success: leftover.isEmpty)
}
let root = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(root, 0.5)
guard let rawBar = attribute(root, "AXExtrasMenuBar"), CFGetTypeID(rawBar) == AXUIElementGetTypeID(),
      let item = children(unsafeBitCast(rawBar, to: AXUIElement.self)).first else {
    output(["pressed": false, "error": "status_item_unavailable"], success: false)
}
func openMenu() -> AXUIElement? {
    children(item).first { role($0) == kAXMenuRole as String } ?? children(root).first { role($0) == kAXMenuRole as String }
}
func waitForMenu(_ read: () -> AXUIElement?) -> AXUIElement? {
    let deadline = Date().addingTimeInterval(2)
    while Date() < deadline {
        if let menu = read(), !children(menu).isEmpty { return menu }
        usleep(50_000)
    }
    return nil
}
func close(_ menu: AXUIElement) { _ = AXUIElementPerformAction(menu, kAXCancelAction as CFString); usleep(300_000) }
func dump(_ element: AXUIElement, _ depth: Int) -> [[String: Any]] {
    guard depth < 6 else { return [] }
    return children(element).map { child in
        var row: [String: Any] = ["role": role(child), "title": title(child), "enabled": attribute(child, kAXEnabledAttribute) as? Bool ?? false]
        if let value = attribute(child, kAXValueAttribute) as? String { row["value"] = value }
        let nested = dump(child, depth + 1)
        if !nested.isEmpty { row["children"] = nested }
        return row
    }
}
_ = AXUIElementPerformAction(item, kAXPressAction as CFString)
guard let menu = waitForMenu(openMenu) else { output(["pressed": false, "error": "menu_open_unconfirmed", "uncertain": true], success: false) }
switch operation {
case "dump":
    let rows = dump(menu, 0)
    if let path = arguments.first {
        let capture = Process()
        capture.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
        capture.arguments = ["-x", path]
        try? capture.run()
        capture.waitUntilExit()
    }
    close(menu)
    output(["rows": rows], success: true)
case "press":
    guard arguments.count == 1 else { close(menu); exit(64) }
    let matches = children(menu).filter { title($0) == arguments[0] }
    guard matches.count == 1, attribute(matches[0], kAXEnabledAttribute) as? Bool == true else {
        close(menu)
        output(["pressed": false, "error": matches.count == 1 ? "item_disabled" : "item_not_unique"], success: false)
    }
    let code = AXUIElementPerformAction(matches[0], kAXPressAction as CFString)
    usleep(300_000)
    if let open = openMenu() { close(open) }
    output(["pressed": code == .success, "code": code.rawValue], success: code == .success)
case "press-sub":
    guard arguments.count == 2 else { close(menu); exit(64) }
    guard let parent = children(menu).first(where: { title($0) == arguments[0] }) else {
        close(menu)
        output(["pressed": false, "error": "row_not_found"], success: false)
    }
    _ = AXUIElementPerformAction(parent, kAXPressAction as CFString)
    guard let submenu = waitForMenu({ children(parent).first { role($0) == kAXMenuRole as String } }),
          let leaf = children(submenu).first(where: { title($0) == arguments[1] }) else {
        close(menu)
        output(["pressed": false, "error": "submenu_item_not_found"], success: false)
    }
    let code = AXUIElementPerformAction(leaf, kAXPressAction as CFString)
    usleep(300_000)
    if let open = openMenu() { close(open) }
    output(["pressed": code == .success, "code": code.rawValue], success: code == .success)
default:
    close(menu)
    exit(64)
}
