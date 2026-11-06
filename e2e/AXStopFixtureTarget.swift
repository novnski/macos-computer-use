// VM-only helper: select one app's real Stop item, observing every menu transition.
// Each AXPress is sent at most once. Closing a selected menu can commit its action.
import AppKit
import ApplicationServices

func read(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}
func children(_ element: AXUIElement) -> (AXError, [AXUIElement]) {
    var value: CFTypeRef?
    let code = AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &value)
    return (code, value as? [AXUIElement] ?? [])
}
func title(_ element: AXUIElement) -> String { read(element, kAXTitleAttribute) as? String ?? "" }
func role(_ element: AXUIElement) -> String { read(element, kAXRoleAttribute) as? String ?? "" }
// Fixed stage names, raw AX codes and counts only: why the last menu read was inconclusive.
var stateDetail: [String: Any] = [:]
// nil only when the owner did not answer. A closed menu can stay in the tree with an empty frame
// or none, and an open menu always has a real one, so anything else counts as not visible.
func onScreen(_ element: AXUIElement) -> Bool? {
    var position: CFTypeRef?
    var size: CFTypeRef?
    let positionCode = AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &position)
    let sizeCode = AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &size)
    if positionCode == .cannotComplete || sizeCode == .cannotComplete {
        stateDetail = ["stage": "menu_frame", "positionCode": positionCode.rawValue, "sizeCode": sizeCode.rawValue]
        return nil
    }
    guard let position, let size,
          CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { return false }
    var point = CGPoint.zero
    var dimensions = CGSize.zero
    guard AXValueGetValue(unsafeBitCast(position, to: AXValue.self), .cgPoint, &point),
          AXValueGetValue(unsafeBitCast(size, to: AXValue.self), .cgSize, &dimensions),
          [point.x, point.y, dimensions.width, dimensions.height].allSatisfy(\.isFinite),
          dimensions.width > 1, dimensions.height > 1 else { return false }
    var display: CGDirectDisplayID = 0
    var count: UInt32 = 0
    guard CGGetDisplaysWithPoint(CGPoint(x: point.x + dimensions.width / 2, y: point.y + dimensions.height / 2), 1, &display, &count) == .success else { return nil }
    return count > 0
}
func emit(_ result: [String: Any], success: Bool = false) -> Never {
    let data = (try? JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])) ?? Data("{}".utf8)
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
    exit(success ? 0 : 1)
}
var result: [String: Any] = ["ok": false, "ownerVerified": false, "initialClosed": false,
    "openAttempted": false, "openObserved": false, "parentAttempted": false,
    "submenuObserved": false, "leafAttempted": false, "closed": false,
    "openCode": NSNull(), "parentCode": NSNull(), "leafCode": NSNull()]
guard AXIsProcessTrusted(), CommandLine.arguments.count == 4,
      let pid = pid_t(CommandLine.arguments[1]), pid > 0 else {
    result["error"] = "untrusted_or_usage"; emit(result)
}
let fixture = CommandLine.arguments[2]
let expectedStop = CommandLine.arguments[3]
result["workerPid"] = Int(pid)
guard let worker = NSRunningApplication(processIdentifier: pid), !worker.isTerminated,
      worker.bundleIdentifier == "dev.novnski.macos-computer-use.worker" else {
    result["error"] = "worker_identity_unavailable"; emit(result)
}
result["ownerVerified"] = true
let app = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(app, 0.3)
guard let bar = read(app, "AXExtrasMenuBar"), CFGetTypeID(bar) == AXUIElementGetTypeID() else {
    result["error"] = "no_status_bar"; emit(result)
}
let (barCode, items) = children(unsafeBitCast(bar, to: AXUIElement.self))
guard barCode == .success, items.count == 1 else {
    result["error"] = "ambiguous_status_item"; result["count"] = items.count; result["barCode"] = barCode.rawValue; emit(result)
}
let item = items[0]
AXUIElementSetMessagingTimeout(item, 0.3)
func menuState() -> (AXUIElement?, Bool) {
    guard !worker.isTerminated else { return (nil, false) }
    let (itemCode, itemChildren) = children(item)
    // Matches e2e/MenuControl.swift, which reaches this status menu on macOS 27: only a timeout
    // leaves the state unknown. Any other refusal means the item exposes no menu right now.
    if itemCode == .cannotComplete {
        stateDetail = ["stage": "item_children", "code": itemCode.rawValue]
        return (nil, false)
    }
    func visibleMenus(_ elements: [AXUIElement]) -> [AXUIElement]? {
        var menus: [AXUIElement] = []
        for element in elements {
            var kind: CFTypeRef?
            let code = AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &kind)
            if code == .cannotComplete {
                stateDetail = ["stage": "child_role", "code": code.rawValue, "count": elements.count]
                return nil
            }
            guard kind as? String == kAXMenuRole as String else { continue }
            guard let visible = onScreen(element) else { return nil }
            if visible { menus.append(element) }
        }
        return menus
    }
    guard let itemMenus = visibleMenus(itemChildren) else { return (nil, false) }
    guard itemMenus.count <= 1 else {
        stateDetail = ["stage": "item_menus", "count": itemMenus.count]
        return (nil, false)
    }
    if let menu = itemMenus.first { AXUIElementSetMessagingTimeout(menu, 0.3); return (menu, true) }
    let (rootCode, rootChildren) = children(app)
    guard rootCode == .success else {
        stateDetail = ["stage": "root_children", "code": rootCode.rawValue]
        return (nil, false)
    }
    guard let rootMenus = visibleMenus(rootChildren) else { return (nil, false) }
    guard rootMenus.count <= 1 else {
        stateDetail = ["stage": "root_menus", "count": rootMenus.count]
        return (nil, false)
    }
    if let menu = rootMenus.first { AXUIElementSetMessagingTimeout(menu, 0.3); return (menu, true) }
    return (nil, true)
}
func closeMenu(grace: TimeInterval) -> (Bool, String) {
    let started = Date()
    let deadline = started.addingTimeInterval(3)
    var cancelled = false
    var quietSince: Date?
    while Date() < deadline {
        let (menu, responsive) = menuState()
        if let menu = menu {
            quietSince = nil
            if !cancelled && Date().timeIntervalSince(started) >= grace {
                _ = AXUIElementPerformAction(menu, kAXCancelAction as CFString)
                cancelled = true
            }
        } else if responsive {
            let since = quietSince ?? Date()
            quietSince = since
            if Date().timeIntervalSince(since) >= 0.3 {
                return (true, cancelled ? "ax_cancel" : "already_closed")
            }
        } else { quietSince = nil }
        usleep(50_000)
    }
    return (false, "close_unconfirmed")
}
func fail(_ reason: String, grace: TimeInterval = 0) -> Never {
    let (closed, cleanup) = closeMenu(grace: grace)
    result["closed"] = closed; result["cleanup"] = cleanup; result["error"] = reason
    emit(result)
}
// These reads are passive, so a briefly busy worker gets a bounded wait. Nothing is pressed yet.
var initial = menuState()
let initialDeadline = Date().addingTimeInterval(2)
while !initial.1 && Date() < initialDeadline {
    usleep(100_000)
    initial = menuState()
}
guard initial.1, initial.0 == nil else {
    // AXCancel can commit an existing selection. Do not touch a pre-existing menu.
    result["error"] = initial.1 ? "menu_already_open" : "owner_unresponsive"
    if !initial.1 { result["stateDetail"] = stateDetail }
    result["cleanup"] = "not_attempted_unknown_prior_menu"
    emit(result)
}
result["initialClosed"] = true
result["openAttempted"] = true
let openCode = AXUIElementPerformAction(item, kAXPressAction as CFString)
result["openCode"] = openCode.rawValue
var opened: AXUIElement?
let openDeadline = Date().addingTimeInterval(2)
while Date() < openDeadline {
    if let menu = menuState().0 { opened = menu; break }
    usleep(50_000)
}
guard let menu = opened else { fail("menu_open_unconfirmed") }
result["openObserved"] = true

// Re-read by title and exact leaf after opening the submenu: the worker can rebuild its menu.
func candidates(_ menu: AXUIElement) -> [(AXUIElement, AXUIElement, AXUIElement)] {
    var found: [(AXUIElement, AXUIElement, AXUIElement)] = []
    for row in children(menu).1 {
        AXUIElementSetMessagingTimeout(row, 0.3)
        let name = title(row)
        guard name == fixture || name.hasPrefix(fixture + " · ") else { continue }
        for submenu in children(row).1 where role(submenu) == kAXMenuRole as String {
            AXUIElementSetMessagingTimeout(submenu, 0.3)
            for leaf in children(submenu).1 where title(leaf) == expectedStop {
                AXUIElementSetMessagingTimeout(leaf, 0.3)
                found.append((row, submenu, leaf))
            }
        }
    }
    return found
}
let initialCandidates = candidates(menu)
guard initialCandidates.count == 1 else { result["count"] = initialCandidates.count; fail("fixture_menu_not_unique") }
let parent = initialCandidates[0].0
result["parent"] = title(parent)
guard read(parent, kAXEnabledAttribute) as? Bool == true else { fail("fixture_menu_disabled") }
result["parentAttempted"] = true
let parentCode = AXUIElementPerformAction(parent, kAXPressAction as CFString)
result["parentCode"] = parentCode.rawValue
var selected: (AXUIElement, AXUIElement, AXUIElement)?
let submenuDeadline = Date().addingTimeInterval(2)
while Date() < submenuDeadline {
    if let current = menuState().0 {
        let matches = candidates(current)
        if matches.count == 1 && onScreen(matches[0].1) == true { selected = matches[0]; break }
    }
    usleep(50_000)
}
guard let target = selected else { fail("submenu_open_unconfirmed") }
result["submenuObserved"] = true
result["parent"] = title(target.0)
result["stop"] = title(target.2)
guard read(target.0, kAXEnabledAttribute) as? Bool == true,
      read(target.2, kAXEnabledAttribute) as? Bool == true else { fail("stop_item_disabled") }
result["leafAttempted"] = true
let leafCode = AXUIElementPerformAction(target.2, kAXPressAction as CFString)
result["leafCode"] = leafCode.rawValue
let (closed, cleanup) = closeMenu(grace: 0.3)
result["closed"] = closed; result["cleanup"] = cleanup
if !closed { result["error"] = "menu_close_unconfirmed"; emit(result) }
// The caller must independently observe app_stopped_by_user; this reports only the attempt.
result["ok"] = true
emit(result, success: true)
