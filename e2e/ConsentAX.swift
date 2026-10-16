// E2E helper for docs/features/consent.md: reads and presses macOS Computer Use Worker's consent
// prompts and Apps view through Accessibility, as a user (or VoiceOver) would, for one exact
// process ID, and checks that the abort hot key is consumed. Prints one JSON object.
//   dump <pid>                                  windows with identifiers, texts and controls
//   press <pid> <identifier> [window prefix]    AXPress the element with that identifier
//   segment <pid> <identifier> <label>          AXPress the segment titled <label> of a segmented control
//   hotkey <front pid>                          post a lone keyUp control and the ⌃⌥⌘. chord at the
//                                               HID level; report which reached the front app
//   windows <pid>                               the process's windows from the window server: bounds,
//                                               alpha, layer, on screen (no titles, no capture)
import AppKit

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}
func children(_ element: AXUIElement) -> [AXUIElement] { attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] }
func text(_ element: AXUIElement, _ name: String) -> String? {
    guard let value = attribute(element, name) else { return nil }
    if let value = value as? String { return value }
    if let value = value as? NSNumber { return value.stringValue }
    return nil
}
func emit(_ object: [String: Any]) -> Never {
    let data = (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data("{}".utf8)
    print(String(decoding: data, as: UTF8.self))
    exit(object["ok"] as? Bool == false ? 1 : 0)
}
guard AXIsProcessTrusted() else { emit(["ok": false, "error": "not_trusted"]) }
let arguments = CommandLine.arguments
guard arguments.count > 2, let pid = pid_t(arguments[2]) else { emit(["ok": false, "error": "usage"]) }

if arguments[1] == "hotkey" {
    // Events delivered to the front app, seen through an app-scoped tap (Accessibility grant).
    var seen: [[String: Any]] = []
    let mask = (1 << CGEventType.keyDown.rawValue) | (1 << CGEventType.keyUp.rawValue)
    let callback: CGEventTapCallBack = { _, type, event, info in
        if event.getIntegerValueField(.keyboardEventKeycode) == 47, let info = info {
            let list = Unmanaged<NSMutableArray>.fromOpaque(info).takeUnretainedValue()
            list.add(["type": type == .keyDown ? "down" : "up", "flags": Int(event.flags.rawValue & 0x1e0000)])
        }
        return Unmanaged.passUnretained(event)
    }
    let box = NSMutableArray()
    guard let tap = CGEvent.tapCreateForPid(pid: pid, place: .headInsertEventTap, options: .listenOnly, eventsOfInterest: CGEventMask(mask), callback: callback, userInfo: Unmanaged.passUnretained(box).toOpaque()) else {
        emit(["ok": false, "error": "tap_failed"])
    }
    let source = CFMachPortCreateRunLoopSource(nil, tap, 0)
    CFRunLoopAddSource(CFRunLoopGetCurrent(), source, .commonModes)
    CGEvent.tapEnable(tap: tap, enable: true)
    let events = CGEventSource(stateID: .hidSystemState)
    func post(_ down: Bool, _ flags: CGEventFlags) {
        let event = CGEvent(keyboardEventSource: events, virtualKey: 47, keyDown: down)
        event?.flags = flags
        event?.post(tap: .cghidEventTap)
    }
    // Control: a lone key-up for "." with no modifiers reaches the front app (no app acts on it).
    post(false, [])
    RunLoop.current.run(until: Date().addingTimeInterval(0.5))
    let control = box.count
    // The abort chord: a registered hot key is consumed before any app.
    post(true, [.maskControl, .maskAlternate, .maskCommand])
    RunLoop.current.run(until: Date().addingTimeInterval(0.05))
    post(false, [.maskControl, .maskAlternate, .maskCommand])
    RunLoop.current.run(until: Date().addingTimeInterval(0.7))
    seen = (box as? [[String: Any]]) ?? []
    let chord = Array(seen.dropFirst(control))
    emit(["ok": true, "controlSeen": control > 0, "chordEvents": chord, "chordKeyDownSeen": chord.contains { $0["type"] as? String == "down" }])
}

if arguments[1] == "windows" {
    let rows = (CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] ?? []).filter {
        ($0[kCGWindowOwnerPID as String] as? Int) == Int(pid)
    }
    emit(["ok": true, "windows": rows.map { row -> [String: Any] in
        ["number": row[kCGWindowNumber as String] as? Int ?? 0, "alpha": row[kCGWindowAlpha as String] as? Double ?? -1,
         "layer": row[kCGWindowLayer as String] as? Int ?? 0, "onScreen": row[kCGWindowIsOnscreen as String] as? Bool ?? false,
         "bounds": row[kCGWindowBounds as String] as? [String: Double] ?? [:]]
    }])
}

let app = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(app, 3)
func windows() -> [AXUIElement] { attribute(app, kAXWindowsAttribute) as? [AXUIElement] ?? [] }
func walk(_ element: AXUIElement, _ out: inout [[String: Any]], depth: Int = 0) {
    guard depth < 30, out.count < 600 else { return }
    let role = text(element, kAXRoleAttribute) ?? ""
    var row: [String: Any] = ["role": role]
    if let identifier = text(element, kAXIdentifierAttribute), !identifier.isEmpty { row["identifier"] = identifier }
    if let title = text(element, kAXTitleAttribute), !title.isEmpty { row["title"] = title }
    if let value = text(element, kAXValueAttribute), !value.isEmpty { row["value"] = value }
    if let label = text(element, kAXDescriptionAttribute), !label.isEmpty { row["label"] = label }
    if let enabled = attribute(element, kAXEnabledAttribute) as? Bool { row["enabled"] = enabled }
    if row.count > 1 || [kAXButtonRole, kAXCheckBoxRole, kAXRadioButtonRole, kAXImageRole].contains(role) { out.append(row) }
    for child in children(element) { walk(child, &out, depth: depth + 1) }
}
func find(_ element: AXUIElement, identifier: String) -> AXUIElement? {
    if text(element, kAXIdentifierAttribute) == identifier { return element }
    for child in children(element) { if let found = find(child, identifier: identifier) { return found } }
    return nil
}
func window(prefix: String?) -> [AXUIElement] {
    windows().filter { prefix == nil || (text($0, kAXIdentifierAttribute) ?? "").hasPrefix(prefix!) }
}

switch arguments[1] {
case "dump":
    emit(["ok": true, "windows": windows().map { window -> [String: Any] in
        var items: [[String: Any]] = []
        walk(window, &items)
        var frame: [String: Double] = [:]
        if let position = attribute(window, kAXPositionAttribute), let size = attribute(window, kAXSizeAttribute) {
            var point = CGPoint.zero; var extent = CGSize.zero
            AXValueGetValue(position as! AXValue, .cgPoint, &point); AXValueGetValue(size as! AXValue, .cgSize, &extent)
            frame = ["x": point.x, "y": point.y, "width": extent.width, "height": extent.height]
        }
        return ["identifier": text(window, kAXIdentifierAttribute) ?? "", "title": text(window, kAXTitleAttribute) ?? "", "subrole": text(window, kAXSubroleAttribute) ?? "",
                "focused": attribute(window, kAXFocusedAttribute) as? Bool ?? false, "frame": frame, "items": items]
    }])
case "press":
    guard arguments.count > 3 else { emit(["ok": false, "error": "usage"]) }
    for candidate in window(prefix: arguments.count > 4 ? arguments[4] : nil) {
        if let element = find(candidate, identifier: arguments[3]) {
            let code = AXUIElementPerformAction(element, kAXPressAction as CFString)
            emit(["ok": code == .success, "code": Int(code.rawValue), "window": text(candidate, kAXIdentifierAttribute) ?? ""])
        }
    }
    emit(["ok": false, "error": "not_found"])
case "segment":
    guard arguments.count > 4 else { emit(["ok": false, "error": "usage"]) }
    for candidate in windows() {
        guard let control = find(candidate, identifier: arguments[3]) else { continue }
        var found: [String] = []
        func visit(_ element: AXUIElement) -> AXUIElement? {
            let title = text(element, kAXTitleAttribute) ?? text(element, kAXDescriptionAttribute) ?? ""
            if !title.isEmpty { found.append(title) }
            if title == arguments[4], element != control { return element }
            for child in children(element) { if let hit = visit(child) { return hit } }
            return nil
        }
        guard let segment = visit(control) else { emit(["ok": false, "error": "segment_not_found", "titles": found]) }
        let code = AXUIElementPerformAction(segment, kAXPressAction as CFString)
        emit(["ok": code == .success, "code": Int(code.rawValue)])
    }
    emit(["ok": false, "error": "not_found"])
default:
    emit(["ok": false, "error": "usage"])
}
