// E2E helper for e2e/ax-actions.ts: measures menu-validation strategies that the worker does NOT
// use, against the AX actions fixture, so the strategy comparison is repeatable. Prints one JSON
// object. Requires the test process to have Accessibility; prints {"trusted":false} otherwise.
// Usage: ax-menu-probe <fixture pid> <fixture state.json> [--foreground]
// Strategies that open menu tracking or change the target's window state are foreground-class:
// they run only with --foreground (MACOS_COMPUTER_USE_E2E_FOREGROUND=1) and are reported skipped otherwise.
import AppKit
import ApplicationServices

guard AXIsProcessTrusted() else { print("{\"trusted\":false}"); exit(0) }
let pid = pid_t(CommandLine.arguments[1])!
let statePath = CommandLine.arguments[2]
let foreground = CommandLine.arguments.contains("--foreground")
func attr(_ e: AXUIElement, _ n: String) -> CFTypeRef? { var v: CFTypeRef?; return AXUIElementCopyAttributeValue(e, n as CFString, &v) == .success ? v : nil }
func el(_ v: CFTypeRef?) -> AXUIElement? { guard let v = v, CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }; return unsafeBitCast(v, to: AXUIElement.self) }
func kids(_ e: AXUIElement) -> [AXUIElement] { attr(e, kAXChildrenAttribute) as? [AXUIElement] ?? [] }
func title(_ e: AXUIElement) -> String { attr(e, kAXTitleAttribute) as? String ?? "" }
let root = AXUIElementCreateApplication(pid)
let barItem = kids(el(attr(root, kAXMenuBarAttribute))!).first { title($0) == "Actions" }!
let menu = kids(barItem).first!
func item(_ t: String) -> AXUIElement { kids(menu).first { title($0) == t }! }
func enabled(_ t: String) -> Bool { attr(item(t), kAXEnabledAttribute) as? Bool ?? false }
func state() -> [String: Any] { (try? JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: statePath)))) as? [String: Any] ?? [:] }
func command(_ text: String) { try? text.write(toFile: statePath + ".cmd", atomically: true, encoding: .utf8); usleep(400_000) }
func invocations() -> Int { (state()["invocations"] as? [Any])?.count ?? 0 }
func front() -> Int { Int(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0) }
func windows() -> [[String: Any]] { CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? [] }
func signature(_ w: [String: Any]) -> String { "\(w[kCGWindowOwnerName as String] ?? "?")|layer \(w[kCGWindowLayer as String] ?? 0)|#\(w[kCGWindowNumber as String] ?? 0)" }
/// Window numbers stacked above the fixture's front window right now.
func windowsAbove() -> [Int] {
    let rows = windows().filter { ($0[kCGWindowLayer as String] as? Int) == 0 }
    guard let index = rows.firstIndex(where: { ($0[kCGWindowOwnerPID as String] as? Int) == Int(pid) }) else { return [] }
    return rows.prefix(index).compactMap { $0[kCGWindowNumber as String] as? Int }
}
/// AppKit revalidates on an AX children read at most about once per second.
func freshValidation() { usleep(1_200_000); _ = kids(menu); usleep(200_000) }
func lastValidationContext() -> Any { ((state()["validations"] as? [[String: Any]]) ?? []).last.map { ["active": $0["active"] ?? NSNull(), "keyWindow": $0["keyWindow"] ?? NSNull(), "mainWindow": $0["mainWindow"] ?? NSNull()] } ?? NSNull() }
func focusEvent(_ active: Bool) {
    // The worker's PID-local key-focus event (type 21, subtype 0x8000/0x4000).
    guard let type = NSEvent.EventType(rawValue: 21), let event = NSEvent.otherEvent(with: type, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: 0, context: nil, subtype: active ? Int16(bitPattern: 0x8000) : 0x4000, data1: 0, data2: 0)?.cgEvent else { return }
    event.postToPid(pid); usleep(40_000)
}
var rows: [[String: Any]] = []
func measure(_ strategy: String, foregroundClass: Bool = false, _ body: () -> [String: Any]) {
    guard !foregroundClass || foreground else {
        rows.append(["strategy": strategy, "skipped": "foreground-class; set MACOS_COMPUTER_USE_E2E_FOREGROUND=1 to measure"])
        return
    }
    let front0 = front(), above0 = windowsAbove(), before = invocations()
    var row = body()
    usleep(300_000)
    row["strategy"] = strategy
    row["commandRan"] = invocations() > before
    row["frontmostChanged"] = front() != front0
    row["fixtureActivated"] = state()["active"] as? Bool ?? false
    // Other apps' windows may open or close meanwhile: a raise means the fixture now sits above a
    // window that was above it before and is still on screen.
    let aboveNow = Set(windowsAbove())
    let stillOnScreen = Set(windows().compactMap { $0[kCGWindowNumber as String] as? Int })
    row["fixtureWindowRaised"] = above0.contains { stillOnScreen.contains($0) && !aboveNow.contains($0) }
    rows.append(row)
}
command("context on")
measure("AX children read triggers validation") {
    freshValidation()
    return ["windowCommandEnabled": enabled("Window Command"), "contextCommandEnabled": enabled("Context Command"), "delegateCommandEnabled": enabled("Delegate Command"), "validationContext": lastValidationContext()]
}
measure("AXPress a validated-disabled item") {
    ["axError": Int(AXUIElementPerformAction(item("Window Command"), kAXPressAction as CFString).rawValue)]
}
measure("key-focus event, then validate and press") {
    focusEvent(true)
    freshValidation()
    let result: [String: Any] = ["windowCommandEnabled": enabled("Window Command"), "validationContext": lastValidationContext(), "axError": Int(AXUIElementPerformAction(item("Window Command"), kAXPressAction as CFString).rawValue)]
    usleep(60_000); focusEvent(false)
    return result
}
measure("set AXMain on the window, then validate and press", foregroundClass: true) {
    let window = el(attr(root, kAXMainWindowAttribute)) ?? (attr(root, kAXWindowsAttribute) as? [AXUIElement])?.first
    let code = window.map { AXUIElementSetAttributeValue($0, kAXMainAttribute as CFString, kCFBooleanTrue).rawValue } ?? -1
    freshValidation()
    return ["setMainAXError": Int(code), "windowCommandEnabled": enabled("Window Command"), "validationContext": lastValidationContext(), "axError": Int(AXUIElementPerformAction(item("Window Command"), kAXPressAction as CFString).rawValue)]
}
// Starts menu tracking in the target (measured: no window appeared on screen); foreground-class.
measure("AXPress the menu-bar item (open the menu), then cancel", foregroundClass: true) {
    usleep(1_200_000)
    let before = Set(windows().map(signature))
    let code = AXUIElementPerformAction(barItem, kAXPressAction as CFString).rawValue
    var appeared = Set<String>(), fronts = Set<Int>()
    let end = Date().addingTimeInterval(0.8)
    while Date() < end {
        for window in windows() where !before.contains(signature(window)) { appeared.insert(signature(window)) }
        fronts.insert(front()); usleep(20_000)
    }
    let trackingWhileOpen = state()["tracking"] as? Bool ?? false
    let enabledWhileOpen = enabled("Window Command")
    let cancel = AXUIElementPerformAction(barItem, kAXCancelAction as CFString).rawValue
    usleep(500_000)
    return ["axError": Int(code), "newOnScreenWindows": Array(appeared), "frontmostDuringOpen": Array(fronts), "menuTrackingStarted": trackingWhileOpen,
            "windowCommandEnabled": enabledWhileOpen, "cancelAXError": Int(cancel), "trackingAfterCancel": state()["tracking"] as? Bool ?? false, "validationContext": lastValidationContext()]
}
command("context off")
let output: [String: Any] = ["trusted": true, "strategies": rows]
print(String(data: try! JSONSerialization.data(withJSONObject: output, options: [.sortedKeys]), encoding: .utf8)!)
