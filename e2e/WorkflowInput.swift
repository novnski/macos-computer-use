import AppKit
import ApplicationServices

// External-process input for e2e/workflows.ts and e2e/teach.ts. Runs in its own process, like
// e2e/ExternalInput.swift: clicks are CGEvents posted to the target PID (OS-delivered external
// input, not physical hardware), field values are set through Accessibility as an assistive
// app would. Never activates anything and never moves the real pointer.
//   press <pid> <identifier>        click the center of the AX element with that identifier
//   click <pid> <x> <y>              click a global point (top-left coordinates) in that app
//   type <pid> <identifier> <text>   focus the field and set its value through AX
//   frame <pid> <identifier>         print the element's frame
//   windows <pid>                    print the app's on-screen windows (CGWindowList)
//   axwindows <pid>                  print the app's AX windows with titles and frames
//   flags <pid> <ms>                 post Ctrl presses to the app for that long (the user is active)
//   frontmost                        print the frontmost app's pid

func json(_ value: Any) -> Never {
    let data = (try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])) ?? Data("{}".utf8)
    print(String(decoding: data, as: UTF8.self))
    exit(0)
}
func element(_ value: CFTypeRef?) -> AXUIElement? {
    guard let value = value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return unsafeBitCast(value, to: AXUIElement.self)
}
func attribute(_ item: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(item, name as CFString, &value) == .success ? value : nil
}
func frame(_ item: AXUIElement) -> CGRect? {
    guard let position = attribute(item, kAXPositionAttribute), let size = attribute(item, kAXSizeAttribute) else { return nil }
    var point = CGPoint.zero, dimensions = CGSize.zero
    guard AXValueGetValue(position as! AXValue, .cgPoint, &point), AXValueGetValue(size as! AXValue, .cgSize, &dimensions) else { return nil }
    return CGRect(origin: point, size: dimensions)
}
func find(_ pid: pid_t, _ identifier: String) -> AXUIElement? {
    let root = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(root, 2)
    var budget = 4000
    func visit(_ item: AXUIElement, _ depth: Int) -> AXUIElement? {
        budget -= 1
        guard budget > 0, depth < 40 else { return nil }
        if (attribute(item, kAXIdentifierAttribute) as? String) == identifier { return item }
        for child in attribute(item, kAXChildrenAttribute) as? [AXUIElement] ?? [] { if let found = visit(child, depth + 1) { return found } }
        return nil
    }
    for window in attribute(root, kAXWindowsAttribute) as? [AXUIElement] ?? [] { if let found = visit(window, 0) { return found } }
    return nil
}
func windows(_ pid: pid_t) -> [[String: Any]] {
    let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    return rows.filter { ($0[kCGWindowOwnerPID as String] as? Int) == Int(pid) }.map { row in
        let bounds = (row[kCGWindowBounds as String] as? [String: Any]).flatMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) } ?? .zero
        return ["windowId": row[kCGWindowNumber as String] as? Int ?? 0, "name": row[kCGWindowName as String] as? String ?? "",
                "layer": row[kCGWindowLayer as String] as? Int ?? 0,
                "bounds": ["x": Double(bounds.minX), "y": Double(bounds.minY), "width": Double(bounds.width), "height": Double(bounds.height)]]
    }
}
/// Posts a left click to `pid` at a global point, routed to the window under it like a real click.
func click(_ pid: pid_t, _ point: CGPoint) -> [String: Any] {
    let candidates = windows(pid).filter { row in
        let b = row["bounds"] as! [String: Double]
        return CGRect(x: b["x"]!, y: b["y"]!, width: b["width"]!, height: b["height"]!).contains(point)
    }
    // Highest layer first: a floating panel sits above the app's normal windows.
    guard let window = candidates.max(by: { ($0["layer"] as? Int ?? 0) < ($1["layer"] as? Int ?? 0) }) else { return ["clicked": false, "reason": "no window of the app under the point"] }
    let windowId = window["windowId"] as! Int
    let b = window["bounds"] as! [String: Double]
    typealias SetWindowLocation = @convention(c) (CGEvent, CGPoint) -> Void
    let setLocation = dlsym(dlopen(nil, RTLD_LAZY), "CGEventSetWindowLocation").map { unsafeBitCast($0, to: SetWindowLocation.self) }
    for (type, cocoa) in [(CGEventType.leftMouseDown, NSEvent.EventType.leftMouseDown), (.leftMouseUp, .leftMouseUp)] {
        guard let event = NSEvent.mouseEvent(with: cocoa, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                             windowNumber: windowId, context: nil, eventNumber: 1, clickCount: 1, pressure: 1)?.cgEvent else { continue }
        event.location = point
        event.setIntegerValueField(.mouseEventButtonNumber, value: 0)
        event.setIntegerValueField(.mouseEventClickState, value: 1)
        event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(windowId))
        event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(windowId))
        setLocation?(event, CGPoint(x: point.x - b["x"]!, y: point.y - b["y"]!))
        event.type = type
        event.postToPid(pid)
        usleep(60_000)
    }
    return ["clicked": true, "point": ["x": Double(point.x), "y": Double(point.y)], "windowId": windowId, "windowName": window["name"] as? String ?? ""]
}

let args = CommandLine.arguments
guard args.count >= 2 else { exit(2) }
switch args[1] {
case "frontmost":
    json(["pid": Int(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0), "bundleId": NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? ""])
case "windows":
    json(["windows": windows(pid_t(args[2]) ?? 0)])
case "axwindows":
    // Window titles through AX: CGWindowList names of other apps need Screen Recording.
    let root = AXUIElementCreateApplication(pid_t(args[2]) ?? 0)
    AXUIElementSetMessagingTimeout(root, 2)
    var value: CFTypeRef?
    let axStatus = AXUIElementCopyAttributeValue(root, kAXWindowsAttribute as CFString, &value)
    let rows = (value as? [AXUIElement] ?? []).map { window -> [String: Any] in
        let rect = frame(window) ?? .zero
        return ["title": attribute(window, kAXTitleAttribute) as? String ?? "", "subrole": attribute(window, kAXSubroleAttribute) as? String ?? "",
                "frame": ["x": Double(rect.minX), "y": Double(rect.minY), "width": Double(rect.width), "height": Double(rect.height)]]
    }
    json(["windows": rows, "axStatus": Int(axStatus.rawValue), "hasValue": value != nil])
case "frame":
    guard let item = find(pid_t(args[2]) ?? 0, args[3]), let rect = frame(item) else { json(["found": false]) }
    json(["found": true, "frame": ["x": Double(rect.minX), "y": Double(rect.minY), "width": Double(rect.width), "height": Double(rect.height)]])
case "press":
    let pid = pid_t(args[2]) ?? 0
    var target: AXUIElement?
    let deadline = Date().addingTimeInterval(5)
    while target == nil, Date() < deadline { target = find(pid, args[3]); if target == nil { usleep(100_000) } }
    guard let item = target, let rect = frame(item) else { json(["clicked": false, "reason": "element \(args[3]) not found"]) }
    var result = click(pid, CGPoint(x: rect.midX, y: rect.midY))
    result["frame"] = ["x": Double(rect.minX), "y": Double(rect.minY), "width": Double(rect.width), "height": Double(rect.height)]
    json(result)
case "click":
    json(click(pid_t(args[2]) ?? 0, CGPoint(x: Double(args[3]) ?? 0, y: Double(args[4]) ?? 0)))
case "flags":
    // Ctrl presses posted to the app for a while, as e2e/ExternalInput.swift does: the user is
    // using the app. Modifier-only events change no app state.
    let pid = pid_t(args[2]) ?? 0
    let end = Date().addingTimeInterval((Double(args[3]) ?? 2000) / 1000)
    var posted = 0
    while Date() < end {
        for down in [true, false] {
            guard let event = CGEvent(keyboardEventSource: nil, virtualKey: 59, keyDown: down) else { continue }
            event.type = .flagsChanged
            event.flags = down ? .maskControl : []
            event.postToPid(pid)
            posted += 1
            usleep(50_000)
        }
    }
    json(["posted": posted])
case "type":
    let pid = pid_t(args[2]) ?? 0
    guard let item = find(pid, args[3]) else { json(["typed": false, "reason": "not found"]) }
    let focused = AXUIElementSetAttributeValue(item, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    usleep(150_000)
    let set = AXUIElementSetAttributeValue(item, kAXValueAttribute as CFString, args[4] as CFString)
    json(["typed": set == .success, "focusError": Int(focused.rawValue), "valueError": Int(set.rawValue)])
default:
    exit(2)
}
