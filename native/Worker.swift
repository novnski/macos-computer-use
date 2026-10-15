import AppKit
import ApplicationServices
import Foundation
import Darwin

struct Failure: Error {
    let code: String
    let message: String
}

func fail(_ code: String, _ message: String) throws -> Never { throw Failure(code: code, message: message) }
func string(_ input: [String: Any], _ key: String) throws -> String {
    guard let value = input[key] as? String, !value.isEmpty else { try fail("invalid_input", "Missing \(key)") }
    return value
}
func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var result: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &result) == .success ? result : nil
}
func textAttribute(_ element: AXUIElement, _ name: String) -> String {
    guard let value = attribute(element, name) else { return "" }
    if let value = value as? String { return value }
    if let value = value as? NSNumber { return value.stringValue }
    return ""
}
func actions(_ element: AXUIElement) -> [String] {
    var result: CFArray?
    return AXUIElementCopyActionNames(element, &result) == .success ? result as? [String] ?? [] : []
}
func frame(_ element: AXUIElement) -> CGRect? {
    guard let position = attribute(element, kAXPositionAttribute), let size = attribute(element, kAXSizeAttribute),
          CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
    var point = CGPoint.zero
    var dimensions = CGSize.zero
    guard AXValueGetValue(unsafeBitCast(position, to: AXValue.self), .cgPoint, &point),
          AXValueGetValue(unsafeBitCast(size, to: AXValue.self), .cgSize, &dimensions) else { return nil }
    return CGRect(origin: point, size: dimensions)
}
func rectJSON(_ value: CGRect) -> [String: Double] {
    ["x": value.minX, "y": value.minY, "width": value.width, "height": value.height]
}
func secure(_ element: AXUIElement) -> Bool {
    textAttribute(element, kAXSubroleAttribute) == kAXSecureTextFieldSubrole
}
func axCheck(_ code: AXError, _ operation: String) throws {
    guard code == .success else { try fail("accessibility_error", "\(operation) failed (AX error \(code.rawValue)); observe again before another action") }
}

struct Target {
    let element: AXUIElement
    let role: String
    let title: String
    let value: String
}
struct Snapshot {
    let id: String
    let pid: pid_t
    let bundle: String
    let created: Date
    let targets: [String: Target]
    let windows: [CGRect]
}

final class Worker {
    var snapshots: [String: Snapshot] = [:]
    var stableIDs: [pid_t: [(AXUIElement, String)]] = [:]
    var nextElementID = 0
    let feedback: Feedback
    let captures = CaptureManager()
    let userInput: UserInputMonitor
    let sessionID: String
    let keyCodes: [String: CGKeyCode] = ["a":0,"s":1,"d":2,"f":3,"h":4,"g":5,"z":6,"x":7,"c":8,"v":9,"b":11,"q":12,"w":13,"e":14,"r":15,"y":16,"t":17,"1":18,"2":19,"3":20,"4":21,"6":22,"5":23,"=":24,"9":25,"7":26,"-":27,"8":28,"0":29,"]":30,"o":31,"u":32,"[":33,"i":34,"p":35,"return":36,"enter":36,"l":37,"j":38,"'":39,"k":40,";":41,"\\":42,",":43,"/":44,"n":45,"m":46,".":47,"tab":48,"space":49,"`":50,"backspace":51,"delete":51,"escape":53,"esc":53,"left":123,"right":124,"down":125,"up":126,"home":115,"end":119,"pageup":116,"pagedown":121,"forwarddelete":117]
    var eventNumber = 1
    var isCancelled: () -> Bool = { false }
    init(feedback: Feedback = Feedback(), userInput: UserInputMonitor = UserInputMonitor()) {
        self.feedback = feedback; self.userInput = userInput; sessionID = UUID().uuidString
        feedback.registerStop(sessionID) { [weak self] in self?.captures.stopAll() }
    }
    func endSession() { captures.stopAll(); feedback.endTurn(session: sessionID) }
    func dispose() { endSession(); feedback.unregisterStop(sessionID) }
    let maxAge: TimeInterval = 60

    func requireAX() throws {
        guard AXIsProcessTrusted() else {
            try fail("accessibility_permission_required", "Enable the launching app or Desktop Use Worker in System Settings > Privacy & Security > Accessibility, then restart this MCP server.")
        }
    }
    func resolve(_ identity: String) throws -> NSRunningApplication {
        let found = NSWorkspace.shared.runningApplications.filter {
            $0.bundleIdentifier == identity || $0.localizedName == identity || $0.bundleURL?.path == identity || String($0.processIdentifier) == identity
        }
        guard found.count == 1, let app = found.first, !app.isTerminated else {
            try fail(found.isEmpty ? "app_not_running" : "ambiguous_app", "Expected one running app matching \(identity); found \(found.count). Use an exact bundle ID or PID from desktop_list_apps.")
        }
        return app
    }
    func appJSON(_ app: NSRunningApplication) -> [String: Any] {
        ["pid": Int(app.processIdentifier), "bundleId": app.bundleIdentifier ?? "", "name": app.localizedName ?? "", "path": app.bundleURL?.path ?? "", "isFrontmost": app.isActive, "isRunning": !app.isTerminated]
    }
    func installedApps() -> [URL] {
        let bases = ["/Applications", "/Applications/Utilities", "/System/Applications", "/System/Applications/Utilities", FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications").path]
        return bases.flatMap { (try? FileManager.default.contentsOfDirectory(at: URL(fileURLWithPath:$0), includingPropertiesForKeys:nil, options:[.skipsHiddenFiles])) ?? [] }.filter { $0.pathExtension == "app" }
    }
    func installedApp(_ identity: String) throws -> URL {
        if identity.hasPrefix("/") {
            let url = URL(fileURLWithPath:identity)
            guard url.pathExtension == "app", FileManager.default.fileExists(atPath:url.path) else { try fail("app_not_found", "No application bundle at that path") }
            return url
        }
        if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier:identity) { return url }
        let matches = installedApps().filter { url in
            let names = [url.deletingPathExtension().lastPathComponent, Bundle(url:url)?.object(forInfoDictionaryKey:"CFBundleDisplayName") as? String, Bundle(url:url)?.object(forInfoDictionaryKey:"CFBundleName") as? String].compactMap { $0 }
            return names.contains { $0.caseInsensitiveCompare(identity) == .orderedSame }
        }
        guard matches.count == 1, let url=matches.first else { try fail(matches.isEmpty ? "app_not_found" : "ambiguous_app", "Use an exact installed app path or bundle ID") }
        return url
    }
    func windowInfo(_ pid: pid_t) -> [[String: Any]] {
        let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        var result: [[String: Any]] = rows.filter { ($0[kCGWindowOwnerPID as String] as? Int) == Int(pid) && ($0[kCGWindowLayer as String] as? Int) == 0 }.map {
            ["windowId": $0[kCGWindowNumber as String] ?? 0, "title": $0[kCGWindowName as String] ?? "", "bounds": $0[kCGWindowBounds as String] ?? [:]]
        }
        let root = AXUIElementCreateApplication(pid)
        if let main = attribute(root, kAXMainWindowAttribute), CFGetTypeID(main) == AXUIElementGetTypeID(), let rect = frame(unsafeBitCast(main, to: AXUIElement.self)) {
            func isMain(_ value: [String: Any]) -> Bool {
                guard let bounds = value["bounds"] as? [String: Any], let other = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { return false }
                return abs(rect.minX - other.minX) < 2 && abs(rect.minY - other.minY) < 2 && abs(rect.width - other.width) < 2 && abs(rect.height - other.height) < 2
            }
            result.sort { isMain($0) && !isMain($1) }
        }
        return result
    }
    func observe(_ input: [String: Any]) throws -> [String: Any] {
        try requireAX()
        let app = try resolve(string(input, "app"))
        try feedback.begin(app: app.localizedName ?? "App", operation: "observing", session: sessionID)
        defer { feedback.finish() }
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 1)
        let limit = min(max(input["limit"] as? Int ?? 500, 1), 2000)
        let depthLimit = min(max(input["depth"] as? Int ?? 14, 1), 30)
        let id = UUID().uuidString
        var targets: [String: Target] = [:]
        var rows: [[String: Any]] = []
        var seen = Set<CFHashCode>()
        var truncated = false
        let deadline = Date().addingTimeInterval(15)
        func visit(_ element: AXUIElement, _ depth: Int, _ parent: String?) {
            guard Date() < deadline, rows.count < limit, depth <= depthLimit else { truncated = true; return }
            let hash = CFHash(element)
            guard seen.insert(hash).inserted else { return }
            let key: String
            if let existing = stableIDs[app.processIdentifier]?.first(where: { CFEqual($0.0, element) }) { key = existing.1 }
            else {
                key = String(nextElementID)
                nextElementID += 1
                stableIDs[app.processIdentifier, default: []].append((element, key))
            }
            let role = textAttribute(element, kAXRoleAttribute)
            let title = textAttribute(element, kAXTitleAttribute)
            let isSecure = secure(element)
            let value = isSecure ? "[REDACTED]" : textAttribute(element, kAXValueAttribute)
            targets[key] = Target(element: element, role: role, title: title, value: value)
            var row: [String: Any] = ["elementId": key, "role": role, "title": String(title.prefix(1000)), "value": String(value.prefix(4000)), "description": String(textAttribute(element, kAXDescriptionAttribute).prefix(1000)), "actions": actions(element), "depth": depth, "secure": isSecure]
            if let parent = parent { row["parent"] = parent }
            if let bounds = frame(element) { row["bounds"] = rectJSON(bounds) }
            if let enabled = attribute(element, kAXEnabledAttribute) as? Bool { row["enabled"] = enabled }
            if let focused = attribute(element, kAXFocusedAttribute) as? Bool { row["focused"] = focused }
            rows.append(row)
            guard !isSecure else { return }
            for child in attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] { visit(child, depth + 1, key) }
        }
        visit(root, 0, nil)
        let windows = attribute(root, kAXWindowsAttribute) as? [AXUIElement] ?? []
        captures.onUserStop = { [weak self] in self?.feedback.captureStoppedByUser() }
        if CGPreflightScreenCaptureAccess(), let windowId = windowInfo(app.processIdentifier).first?["windowId"] as? Int { try captures.ensure(windowId) }
        snapshots = snapshots.filter { $0.value.pid != app.processIdentifier && Date().timeIntervalSince($0.value.created) < maxAge }
        snapshots[id] = Snapshot(id: id, pid: app.processIdentifier, bundle: app.bundleIdentifier ?? "", created: Date(), targets: targets, windows: windows.compactMap(frame))
        let currentElements = Set(targets.keys)
        stableIDs[app.processIdentifier] = stableIDs[app.processIdentifier]?.filter { currentElements.contains($0.1) }
        return ["observationId": id, "observedAt": ISO8601DateFormatter().string(from: Date()), "app": appJSON(app), "elements": rows, "windows": windowInfo(app.processIdentifier), "truncated": truncated, "expiresInSeconds": Int(maxAge)]
    }
    func validSnapshot(_ input: [String: Any]) throws -> Snapshot {
        try requireAX()
        let id = try string(input, "observationId")
        guard let state = snapshots[id], Date().timeIntervalSince(state.created) <= maxAge else {
            try fail("stale_observation", "Observation expired, consumed, or belongs to another session. Call desktop_observe again.")
        }
        guard let app = NSRunningApplication(processIdentifier: state.pid), !app.isTerminated, (app.bundleIdentifier ?? "") == state.bundle else { try fail("app_terminated", "Observed process no longer exists") }
        return state
    }
    func target(_ input: [String: Any], _ state: Snapshot) throws -> AXUIElement {
        let id = try string(input, "elementId")
        guard let item = state.targets[id] else { try fail("unknown_element", "Element is not in this observation") }
        guard textAttribute(item.element, kAXRoleAttribute) == item.role,
              textAttribute(item.element, kAXTitleAttribute) == item.title,
              (secure(item.element) ? "[REDACTED]" : textAttribute(item.element, kAXValueAttribute)) == item.value else {
            try fail("element_changed", "Element changed since observation; observe again")
        }
        return item.element
    }
    func point(_ input: [String: Any], _ state: Snapshot, prefix: String = "") throws -> CGPoint {
        guard let x = input[prefix + "x"] as? Double, let y = input[prefix + "y"] as? Double, x.isFinite, y.isFinite else { try fail("invalid_coordinates", "Finite x/y coordinates are required") }
        let point = CGPoint(x: x, y: y)
        guard state.windows.contains(where: { $0.contains(point) }) else { try fail("outside_app_window", "Coordinates must lie inside an observed app window") }
        return point
    }
    func requireForeground(_ state: Snapshot) throws {
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == state.pid else {
            try fail("foreground_required", "This input route requires the app in front. Explicitly call desktop_activate_app, then observe again. Background AX actions remain available.")
        }
    }
    func syntheticActivation(_ state: Snapshot, active: Bool) throws {
        let windowId = windowInfo(state.pid).first?["windowId"] as? Int ?? 0
        // AppKit activation events can be delivered to one PID without asking
        // WindowServer to raise its windows or changing the hardware pointer.
        // The event flags/window-number behavior is tracked in docs/PARITY.md.
        guard let event = NSEvent.otherEvent(with: .appKitDefined, location: .zero,
            modifierFlags: active && windowId != 0 ? NSEvent.ModifierFlags(rawValue: 0xc0000) : [],
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: active ? windowId : 0,
            context: nil, subtype: active ? NSEvent.EventSubtype.applicationActivated.rawValue : NSEvent.EventSubtype.applicationDeactivated.rawValue,
            data1: 0, data2: 0)?.cgEvent else { try fail("activation_event_failed", "Unable to construct targeted activation event") }
        event.postToPid(state.pid)
        // The inspected service also sends a PID-local key-focus notification.
        // This is an undocumented AppKit event contract, version-tested in E2E.
        if let type = NSEvent.EventType(rawValue: 21), let focus = NSEvent.otherEvent(with: type,
            location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: 0, context: nil, subtype: active ? Int16(bitPattern: 0x8000) : 0x4000,
            data1: 0, data2: 0)?.cgEvent { focus.postToPid(state.pid) }
        usleep(40_000)
    }
    func keyEvent(_ code: CGKeyCode, _ down: Bool, _ flags: CGEventFlags, _ pid: pid_t, modifier: Bool = false) throws {
        guard let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) else { try fail("event_creation_failed", "Could not construct keyboard event") }
        event.flags = flags
        if modifier { event.type = .flagsChanged }
        event.postToPid(pid)
    }
    func hold(_ milliseconds: Double) throws {
        guard milliseconds.isFinite, milliseconds >= 0, milliseconds <= 120000 else { try fail("invalid_duration", "durationMs must be between 0 and 120000") }
        let deadline = Date().addingTimeInterval(milliseconds / 1000)
        while Date() < deadline {
            try feedback.check()
            if isCancelled() { try fail("cancelled", "The client disconnected during input; held keys/buttons are being released") }
            RunLoop.current.run(until: min(deadline, Date().addingTimeInterval(0.01)))
        }
    }
    func heldKey(_ key: String?, pid: pid_t) throws -> (CGEventFlags, () -> Void) {
        guard let key = key, !key.isEmpty else { return ([], {}) }
        let modifiers: [String:(CGKeyCode,CGEventFlags)] = ["cmd":(55,.maskCommand),"command":(55,.maskCommand),"meta":(55,.maskCommand),"super":(55,.maskCommand),"shift":(56,.maskShift),"ctrl":(59,.maskControl),"control":(59,.maskControl),"alt":(58,.maskAlternate),"option":(58,.maskAlternate)]
        let parts = key.lowercased().split(separator: "+").map(String.init)
        var keys: [(CGKeyCode, CGEventFlags?)] = []
        for part in parts {
            if let modifier = modifiers[part] { keys.append((modifier.0,modifier.1)) }
            else if let code = keyCodes[part] { keys.append((code,nil)) }
            else { try fail("unsupported_key", "Unknown held key \(part)") }
        }
        var flags: CGEventFlags = []
        var pressed: [(CGKeyCode,CGEventFlags?)] = []
        func release() {
            for (code, flag) in pressed.reversed() { if let flag = flag { flags.remove(flag) }; try? keyEvent(code, false, flags, pid, modifier: flag != nil) }
        }
        do {
            for (code,flag) in keys { if let flag = flag { flags.insert(flag) }; try keyEvent(code,true,flags,pid,modifier:flag != nil); pressed.append((code,flag)) }
        } catch { release(); throw error }
        return (flags, release)
    }
    func pressKey(_ key: String, _ pid: pid_t, durationMs: Double = 0, useMenu: Bool = true) throws {
        if durationMs > 0 { let (_, release) = try heldKey(key,pid:pid); defer { release() }; try hold(durationMs); return }
        let parts = key.lowercased().split(separator: "+").map(String.init)
        guard let last = parts.last else { try fail("invalid_key", "Empty key") }
        // AppKit menu key equivalents can reject a synthetic background key
        // window with NSBeep. Use the equivalent AX text-selection operation
        // when a real focused editable field exposes it; otherwise use keys.
        if last == "a", parts.count == 2, ["cmd", "command", "meta", "super"].contains(parts[0]) {
            let root = AXUIElementCreateApplication(pid)
            if let focused = attribute(root, kAXFocusedUIElementAttribute), CFGetTypeID(focused) == AXUIElementGetTypeID() {
                let field = unsafeBitCast(focused, to: AXUIElement.self)
                var settable: DarwinBoolean = false
                if !secure(field), AXUIElementIsAttributeSettable(field, kAXSelectedTextRangeAttribute as CFString, &settable) == .success, settable.boolValue {
                    var range = CFRange(location: 0, length: (textAttribute(field, kAXValueAttribute) as NSString).length)
                    if let value = AXValueCreate(.cfRange, &range) {
                        try axCheck(AXUIElementSetAttributeValue(field, kAXSelectedTextRangeAttribute as CFString, value), "select all")
                        return
                    }
                }
            }
        }
        if useMenu, try menuShortcut(parts, pid: pid) { return }
        guard let code = keyCodes[last] else { try fail("unsupported_key", "Unsupported key \(last)") }
        var flags: CGEventFlags = []
        var held: [(CGKeyCode, CGEventFlags)] = []
        for modifier in parts.dropLast() {
            switch modifier {
            case "cmd", "command", "meta", "super": held.append((55, .maskCommand))
            case "shift": held.append((56, .maskShift))
            case "ctrl", "control": held.append((59, .maskControl))
            case "alt", "option": held.append((58, .maskAlternate))
            default: try fail("invalid_modifier", "Unknown modifier \(modifier)")
            }
        }
        for (key, flag) in held { flags.insert(flag); try keyEvent(key, true, flags, pid, modifier: true) }
        try keyEvent(code, true, flags, pid)
        try keyEvent(code, false, flags, pid)
        for (key, flag) in held.reversed() { flags.remove(flag); try keyEvent(key, false, flags, pid, modifier: true) }
    }
    func menuShortcut(_ parts: [String], pid: pid_t) throws -> Bool {
        guard parts.count > 1, let key = parts.last, key.count == 1 else { return false }
        let root = AXUIElementCreateApplication(pid)
        guard let value = attribute(root, kAXMenuBarAttribute), CFGetTypeID(value) == AXUIElementGetTypeID() else { return false }
        let menu = unsafeBitCast(value, to: AXUIElement.self)
        let modifiers = Set(parts.dropLast())
        var mask = 0
        if modifiers.contains("shift") { mask |= 1 }
        if !modifiers.isDisjoint(with: ["alt", "option"]) { mask |= 2 }
        if !modifiers.isDisjoint(with: ["ctrl", "control"]) { mask |= 4 }
        if modifiers.isDisjoint(with: ["cmd", "command", "meta", "super"]) { mask |= 8 }
        var budget = 500
        func find(_ element: AXUIElement) -> AXUIElement? {
            budget -= 1
            guard budget >= 0 else { return nil }
            if textAttribute(element, kAXMenuItemCmdCharAttribute).lowercased() == key,
               (attribute(element, kAXMenuItemCmdModifiersAttribute) as? NSNumber)?.intValue == mask { return element }
            for child in attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] {
                if let found = find(child) { return found }
            }
            return nil
        }
        guard let match = find(menu) else { return false }
        guard attribute(match, kAXEnabledAttribute) as? Bool != false else { try fail("shortcut_disabled", "The app reports this menu shortcut disabled; no key event was sent") }
        try axCheck(AXUIElementPerformAction(match, kAXPressAction as CFString), "menu shortcut")
        return true
    }
    func sendText(_ text: String, pid: pid_t) throws {
        // Partition by Unicode scalars so a chunk never cuts a surrogate pair.
        var chunks: [[UInt16]] = []
        var chunk: [UInt16] = []
        for scalar in text.unicodeScalars {
            let units = Array(String(scalar).utf16)
            if chunk.count + units.count > 20 { chunks.append(chunk); chunk = [] }
            chunk.append(contentsOf: units)
        }
        if !chunk.isEmpty { chunks.append(chunk) }
        for chunk in chunks {
            try feedback.check()
            for down in [true, false] {
                guard let event = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down) else { try fail("event_creation_failed", "Could not create text event") }
                event.flags = []
                chunk.withUnsafeBufferPointer { event.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: $0.baseAddress!) }
                event.postToPid(pid)
            }
        }
    }
    func replaceFocusedSelection(_ text:String, pid:pid_t) throws -> Bool {
        let root = AXUIElementCreateApplication(pid)
        guard let focused = attribute(root,kAXFocusedUIElementAttribute),CFGetTypeID(focused) == AXUIElementGetTypeID() else { return false }
        let field = unsafeBitCast(focused,to:AXUIElement.self)
        guard !secure(field) else { try fail("secure_field","Pasting into secure fields is not supported") }
        var settable:DarwinBoolean = false
        if AXUIElementIsAttributeSettable(field,kAXSelectedTextAttribute as CFString,&settable) == .success,settable.boolValue {
            try axCheck(AXUIElementSetAttributeValue(field,kAXSelectedTextAttribute as CFString,text as CFString),"paste selected text")
            return true
        }
        guard [kAXTextFieldRole,kAXTextAreaRole,kAXComboBoxRole].contains(textAttribute(field,kAXRoleAttribute)),
              AXUIElementIsAttributeSettable(field,kAXValueAttribute as CFString,&settable) == .success,settable.boolValue,
              let selected = attribute(field,kAXSelectedTextRangeAttribute),CFGetTypeID(selected) == AXValueGetTypeID() else { return false }
        var range = CFRange()
        guard AXValueGetValue(unsafeBitCast(selected,to:AXValue.self),.cfRange,&range) else { return false }
        let value = textAttribute(field,kAXValueAttribute) as NSString
        guard range.location >= 0,range.length >= 0,range.location+range.length <= value.length else { return false }
        let replacement = value.replacingCharacters(in:NSRange(location:range.location,length:range.length),with:text)
        try axCheck(AXUIElementSetAttributeValue(field,kAXValueAttribute as CFString,replacement as CFString),"paste text value")
        var cursor = CFRange(location:range.location+(text as NSString).length,length:0)
        if let selection = AXValueCreate(.cfRange,&cursor) { _ = AXUIElementSetAttributeValue(field,kAXSelectedTextRangeAttribute as CFString,selection) }
        return true
    }
    func paste(_ input: [String: Any], pid: pid_t) throws {
        guard let text = input["text"] as? String else { try fail("invalid_input", "text must be a string") }
        let format = input["format"] as? String ?? "text"
        guard ["text", "md", "html"].contains(format) else { try fail("invalid_format", "paste format must be text, md, or html") }
        // Editable AX selections work without a real key window and avoid
        // stale menu validation. Unsupported/rich editors retain clipboard input.
        if format == "text", try replaceFocusedSelection(text,pid:pid) { return }
        var richText: Data?
        if format == "md" {
            let attributed = NSAttributedString(try AttributedString(markdown: text))
            richText = try attributed.data(from: NSRange(location:0,length:attributed.length),documentAttributes:[.documentType:NSAttributedString.DocumentType.rtf])
        }
        let pasteboard = NSPasteboard.general
        let original: [[NSPasteboard.PasteboardType: Data]] = (pasteboard.pasteboardItems ?? []).map { item in
            Dictionary(uniqueKeysWithValues: item.types.compactMap { type in item.data(forType: type).map { (type, $0) } })
        }
        pasteboard.clearContents()
        pasteboard.setString(text, forType: .string)
        if format == "html" { pasteboard.setString(text, forType: .html) }
        else if let data = richText { pasteboard.setData(data,forType:.rtf) }
        let writtenCount = pasteboard.changeCount
        defer {
            // Do not overwrite a clipboard update the user made concurrently.
            if pasteboard.changeCount == writtenCount {
                pasteboard.clearContents()
                let items = original.map { values -> NSPasteboardItem in
                    let item = NSPasteboardItem()
                    for (type, data) in values { item.setData(data, forType: type) }
                    return item
                }
                pasteboard.writeObjects(items)
            }
        }
        // AX menu validation can still reflect the clipboard from before this
        // write. Deliver the real paste shortcut so AppKit validates fresh data.
        try pressKey("cmd+v", pid, useMenu:false)
        RunLoop.current.run(until: Date().addingTimeInterval(0.15))
    }
    func mouse(_ point: CGPoint, type: CGEventType, button: CGMouseButton, count: Int, pid: pid_t, flags: CGEventFlags = []) throws {
        let windows = windowInfo(pid)
        let window = windows.first { row in
            guard let bounds = row["bounds"] as? [String: Any], let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { return false }
            return rect.contains(point)
        } ?? windows.first
        let windowId = window?["windowId"] as? Int ?? 0
        guard let cocoaType = NSEvent.EventType(rawValue: UInt(type.rawValue)),
              let event = NSEvent.mouseEvent(with: cocoaType, location: point, modifierFlags: [],
                  timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: windowId,
                  context: nil, eventNumber: eventNumber, clickCount: count, pressure: 1)?.cgEvent else { try fail("event_creation_failed", "Could not construct mouse event") }
        eventNumber += 1
        event.flags = flags
        event.location = point
        event.setIntegerValueField(.mouseEventButtonNumber, value: Int64(button.rawValue))
        event.setIntegerValueField(.mouseEventSubtype, value: 3)
        if NSWorkspace.shared.frontmostApplication?.processIdentifier != pid { event.flags.insert(.maskCommand) }
        event.setIntegerValueField(.mouseEventClickState, value: Int64(count))
        if windowId != 0 {
            event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(windowId))
            event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(windowId))
            if let bounds = window?["bounds"] as? [String: Any], let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary) {
                typealias SetWindowLocation = @convention(c) (CGEvent, CGPoint) -> Void
                if let handle = dlopen(nil, RTLD_LAZY), let symbol = dlsym(handle, "CGEventSetWindowLocation") {
                    unsafeBitCast(symbol, to: SetWindowLocation.self)(event, windowLocal(point, bounds: rect, pid: pid))
                    dlclose(handle)
                } else { try fail("window_routing_unavailable", "macOS does not expose CGEventSetWindowLocation; precise background input is unavailable") }
            }
        }
        event.postToPid(pid)
    }
    func windowLocal(_ point: CGPoint, bounds: CGRect, pid: pid_t) -> CGPoint {
        // CGEventSetWindowLocation uses top-left coordinates. AppKit performs
        // its own conversion to locationInWindow; pre-flipping inverts input.
        return CGPoint(x: point.x - bounds.minX, y: point.y - bounds.minY)
    }
    func routeScroll(_ event: CGEvent, point: CGPoint, pid: pid_t) throws {
        let windows = windowInfo(pid)
        let window = windows.first { row in
            guard let bounds = row["bounds"] as? [String: Any], let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { return false }
            return rect.contains(point)
        } ?? windows.first
        guard let window = window, let id = window["windowId"] as? Int,
              let bounds = window["bounds"] as? [String: Any], let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { try fail("window_not_found", "No window for scroll delivery") }
        event.location = point
        event.setIntegerValueField(.eventTargetUnixProcessID, value: Int64(pid))
        event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(id))
        event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(id))
        if let windowField = CGEventField(rawValue: 51) { event.setIntegerValueField(windowField, value: Int64(id)) }
        typealias SetWindowLocation = @convention(c) (CGEvent, CGPoint) -> Void
        guard let handle = dlopen(nil, RTLD_LAZY) else { try fail("window_routing_unavailable", "Cannot load macOS event routing") }
        defer { dlclose(handle) }
        guard let symbol = dlsym(handle, "CGEventSetWindowLocation") else { try fail("window_routing_unavailable", "macOS does not expose window-local event routing") }
        unsafeBitCast(symbol, to: SetWindowLocation.self)(event, windowLocal(point, bounds: rect, pid: pid))
        event.postToPid(pid)
    }
    func withActionLock<T>(_ body: () throws -> T) throws -> T {
        let directory = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Caches/desktop-use-mcp")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let fd = open(directory.appendingPathComponent("action.lock").path, O_CREAT | O_RDWR | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { try fail("lock_failed", "Cannot open action lock") }
        defer { close(fd) }
        guard flock(fd, LOCK_EX | LOCK_NB) == 0 else { try fail("action_busy", "Another Desktop Use MCP process is acting. Observe again later.") }
        defer { flock(fd, LOCK_UN) }
        return try body()
    }
    func act(_ input: [String: Any]) throws -> [String: Any] {
        return try withActionLock {
            let state = try validSnapshot(input)
            let operation = try string(input, "operation")
            let duration = input["durationMs"] as? Double ?? 0
            guard duration.isFinite, duration >= 0, duration <= 120000 else { try fail("invalid_duration", "durationMs must be between 0 and 120000") }
            let specialClick = (input["button"] as? String ?? "left") != "left" || (input["count"] as? Int ?? 1) != 1 || input["key"] != nil || duration > 0
            let axClick = try operation == "click" && input["elementId"] != nil && !specialClick && actions(target(input,state)).contains(kAXPressAction)
            try feedback.begin(app: NSRunningApplication(processIdentifier: state.pid)?.localizedName ?? state.bundle, operation: operation, session: sessionID)
            defer { feedback.finish() }
            let location: CGPoint?
            if input["elementId"] != nil, let rect = frame(try target(input, state)) { location = CGPoint(x: rect.midX, y: rect.midY) }
            else if input["x"] != nil { location = try point(input, state) }
            else { location = nil }
            if let location = location {
                try feedback.move(to: location, above: windowInfo(state.pid).first?["windowId"] as? Int)
                if operation == "click" { try feedback.press() }
            }
            try feedback.check()
            let needsEvents = ["type_text", "press_key", "paste", "scroll", "drag"].contains(operation) || (operation == "click" && !axClick)
            let wasBackground = NSWorkspace.shared.frontmostApplication?.processIdentifier != state.pid
            let background = input["delivery"] as? String == "background"
            if needsEvents && wasBackground {
                if background { try syntheticActivation(state, active: true) }
                else { try requireForeground(state) }
            }
            defer {
                if needsEvents && wasBackground && background {
                    usleep(60_000)
                    try? syntheticActivation(state, active: false)
                }
            }
            // Any attempted mutation consumes the observation, including an uncertain AX error.
            defer { snapshots.removeValue(forKey: state.id) }
            switch operation {
            case "click", "secondary_action":
                if operation == "secondary_action" || axClick {
                    let element = try target(input, state)
                    let action = operation == "click" ? kAXPressAction : try string(input, "action")
                    guard actions(element).contains(action) else { try fail("unsupported_action", "Element does not expose \(action); use an observed coordinate if appropriate") }
                    try axCheck(AXUIElementPerformAction(element, action as CFString), action)
                } else {
                    let location: CGPoint
                    if input["elementId"] != nil, let rect = frame(try target(input,state)) { location = CGPoint(x:rect.midX,y:rect.midY) }
                    else { location = try point(input, state) }
                    let buttonName = input["button"] as? String ?? "left"
                    let button: CGMouseButton = buttonName == "right" ? .right : buttonName == "middle" ? .center : .left
                    let down: CGEventType = button == .right ? .rightMouseDown : button == .center ? .otherMouseDown : .leftMouseDown
                    let up: CGEventType = button == .right ? .rightMouseUp : button == .center ? .otherMouseUp : .leftMouseUp
                    let (flags,release) = try heldKey(input["key"] as? String,pid:state.pid)
                    defer { release() }
                    for count in 1...min(max(input["count"] as? Int ?? 1, 1), 3) {
                        try mouse(location, type: down, button: button, count: count, pid: state.pid, flags: flags)
                        defer { try? mouse(location, type: up, button: button, count: count, pid: state.pid, flags: flags) }
                        try hold(duration > 0 ? duration : 50)
                    }
                }
            case "set_value":
                let element = try target(input, state)
                guard let text = input["text"] as? String else { try fail("invalid_input", "text must be a string") }
                try axCheck(AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, text as CFString), "set value")
            case "select_text":
                let element = try target(input, state)
                guard !secure(element) else { try fail("secure_field", "Secure text is not selectable through this tool") }
                let content = textAttribute(element, kAXValueAttribute) as NSString
                let needle = try string(input, "text")
                let prefix = input["prefix"] as? String ?? ""
                let suffix = input["suffix"] as? String ?? ""
                let full = prefix + needle + suffix
                let range = content.range(of: full)
                guard range.location != NSNotFound else { try fail("text_not_found", "Text with the supplied context was not found") }
                let remaining = NSRange(location: range.location + range.length, length: content.length - range.location - range.length)
                guard content.range(of: full, options: [], range: remaining).location == NSNotFound else { try fail("ambiguous_text", "Multiple matches; supply prefix/suffix") }
                var selection = CFRange(location: range.location + (prefix as NSString).length, length: (needle as NSString).length)
                if input["selection"] as? String == "cursor_before" { selection.length = 0 }
                if input["selection"] as? String == "cursor_after" { selection.location += selection.length; selection.length = 0 }
                guard let value = AXValueCreate(.cfRange, &selection) else { try fail("range_failed", "Cannot construct selection") }
                try axCheck(AXUIElementSetAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, value), "select text")
            case "type_text":
                try sendText(string(input, "text"), pid: state.pid)
            case "paste": try paste(input, pid: state.pid)
            case "press_key":
                try pressKey(string(input, "key"), state.pid,durationMs:duration)
            case "scroll":
                let direction = try string(input, "direction")
                let amount = Int32(min(max(input["amount"] as? Int ?? 300, 1), 3000))
                // CG hardware-style scroll events are inverted by the user's
                // natural-scrolling setting before AppKit receives them.
                let natural = UserDefaults.standard.object(forKey: "com.apple.swipescrolldirection") as? Bool ?? true
                let towardEnd: Int32 = natural ? amount : -amount
                let vertical = direction == "down" ? towardEnd : direction == "up" ? -towardEnd : 0
                let horizontal = direction == "right" ? towardEnd : direction == "left" ? -towardEnd : 0
                guard let source = CGEventSource(stateID: .hidSystemState), let event = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: horizontal == 0 ? 1 : 2, wheel1: vertical, wheel2: horizontal, wheel3: 0) else { try fail("event_creation_failed", "Could not create scroll event") }
                event.flags = []
                if input["elementId"] != nil, let bounds = frame(try target(input, state)) { event.location = CGPoint(x: bounds.midX, y: bounds.midY) }
                else { event.location = try point(input, state) }
                try routeScroll(event, point: event.location, pid: state.pid)
            case "drag":
                let from = try point(input, state)
                let to = try point(input, state, prefix: "to_")
                try mouse(from, type: .leftMouseDown, button: .left, count: 1, pid: state.pid)
                var last = from
                defer { try? mouse(last,type:.leftMouseUp,button:.left,count:1,pid:state.pid) }
                for step in 1...20 {
                    let t = Double(step) / 20
                    last = CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t)
                    try mouse(last, type: .leftMouseDragged, button: .left, count: 0, pid: state.pid)
                    try hold(10)
                }
            default: try fail("unknown_operation", "Unsupported action \(operation)")
            }
            return ["status": "dispatched", "operation": operation, "requiresObservation": true, "message": "Input was dispatched. Observe the app to verify its effect; do not replay automatically."]
        }
    }
    func screenshot(_ input: [String: Any]) throws -> [String: Any] {
        guard CGPreflightScreenCaptureAccess() else { try fail("screen_recording_permission_required", "Enable Screen & System Audio Recording permission for the launching app or Desktop Use Worker, then restart this MCP server.") }
        let app = try resolve(string(input, "app"))
        let windows = windowInfo(app.processIdentifier)
        let selected: Int
        if let requested = input["windowId"] as? Int {
            guard windows.contains(where: { $0["windowId"] as? Int == requested }) else { try fail("wrong_window", "Requested window does not belong to the app") }
            selected = requested
        } else {
            guard windows.count == 1, let only = windows.first?["windowId"] as? Int else { try fail("window_required", "Select one exact windowId from desktop_observe") }
            selected = only
        }
        let data = try captures.screenshot(selected)
        guard data.count <= 16 * 1024 * 1024 else { try fail("image_too_large", "Screenshot exceeds 16 MiB") }
        return ["mimeType": "image/png", "data": data.base64EncodedString(), "windowId": selected]
    }
    func handle(_ input: [String: Any]) throws -> [String: Any] {
        switch try string(input, "method") {
        case "shutdown_if_idle":
            guard !feedback.hasActiveTasks else { try fail("active_sessions", "Finish active computer-use sessions before restarting the worker") }
            DispatchQueue.main.asyncAfter(deadline:.now()+0.15) { NSApp.terminate(nil) }
            return ["stopping":true]
        case "permissions":
            let cursor = CGEvent(source: nil)?.location ?? .zero
            return ["accessibility": AXIsProcessTrusted(), "screenRecording": CGPreflightScreenCaptureAccess(), "platform": "macOS", "runtime": "independent-swift", "bundlePath":Bundle.main.bundlePath,"buildId":WorkerMain.buildID, "pid": Int(getpid()), "hardwarePointer": ["x": cursor.x, "y": cursor.y], "frontmostPid": Int(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0), "userPointerMovements": userInput.movements, "pointerMonitorAvailable": userInput.available]
        case "list_apps":
            let running = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }
            var result = running.map(appJSON)
            let paths = Set(running.compactMap { $0.bundleURL?.path })
            for url in installedApps() where !paths.contains(url.path) {
                let bundle = Bundle(url:url)
                result.append(["pid":0,"bundleId":bundle?.bundleIdentifier ?? url.path,"name":bundle?.object(forInfoDictionaryKey:"CFBundleDisplayName") as? String ?? url.deletingPathExtension().lastPathComponent,"path":url.path,"isRunning":false,"isFrontmost":false])
            }
            return ["apps": result]
        case "observe": return try observe(input)
        case "act": return try act(input)
        case "screenshot": return try screenshot(input)
        case "feedback": return feedback.state().merging(["capturedWindows": captures.count]) { _, new in new }
        case "browser_activity":
            let name = input["name"] as? String ?? "Browser"
            try feedback.begin(app:name,operation:"browser",session:sessionID)
            if CGPreflightScreenCaptureAccess(), let identity=input["app"] as? String, let app=try? resolve(identity), let windowId=windowInfo(app.processIdentifier).first?["windowId"] as? Int { try captures.ensure(windowId) }
            feedback.finish()
            return ["active":true,"capturedWindows":captures.count]
        case "turn_ended": endSession(); return ["ok": true]
        case "request_permissions":
            PermissionSetup.shared.show()
            return ["accessibility": AXIsProcessTrusted(), "screenRecording": CGPreflightScreenCaptureAccess(), "setupWindowShown": true]
        case "activate_app":
            let app = try resolve(string(input, "app"))
            snapshots = snapshots.filter { $0.value.pid != app.processIdentifier }
            guard app.activate(options: []) else { try fail("activation_failed", "macOS refused activation") }
            return ["status": "dispatched", "app": appJSON(app)]
        case "start_app":
            let identity = try string(input, "app")
            let url = try installedApp(identity)
            let app = try NSWorkspace.shared.launchApplication(at: url, options: [.withoutActivation], configuration: [:])
            return ["status": "dispatched", "app": appJSON(app)]
        default: try fail("unknown_method", "Unknown native method")
        }
    }
}

@main
enum WorkerMain {
    static let buildID = Bundle.main.object(forInfoDictionaryKey:"DesktopUseBuildID") as? String ?? "development"
    static func response(_ line: String, worker: Worker) -> Data {
      return autoreleasepool {
        var result: [String: Any]
        var id: Any = NSNull()
        do {
            guard line.utf8.count <= 1_000_000, let data = line.data(using: .utf8), let input = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { try fail("invalid_request", "Expected one JSON object under 1 MB") }
            id = input["id"] ?? NSNull()
            result = ["id": id, "ok": true, "result": try worker.handle(input)]
        } catch let error as Failure {
            result = ["id": id, "ok": false, "error": ["code": error.code, "message": error.message]]
        } catch {
            result = ["id": id, "ok": false, "error": ["code": "native_error", "message": String(describing: error)]]
        }
        return (try? JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])) ?? Data("{}".utf8)
      }
    }
    static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        app.delegate = PermissionSetup.shared
        if let index = CommandLine.arguments.firstIndex(of: "--daemon"), CommandLine.arguments.count > index + 1 {
            let daemon = NativeDaemon(path: CommandLine.arguments[index + 1])
            do { try daemon.start() } catch { fputs("\(error)\n", stderr); return }
            withExtendedLifetime(daemon) { app.run() }
            return
        }
        if !CommandLine.arguments.contains("--stdio") {
            let directory = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Caches/desktop-use-mcp")
            try? FileManager.default.createDirectory(at:directory,withIntermediateDirectories:true,attributes:[.posixPermissions:0o700])
            let path = directory.appendingPathComponent("control.sock").path
            if NativeDaemon.showExistingSetup(at:path) { return }
            let daemon = NativeDaemon(path:path)
            do { try daemon.start() } catch { fputs("\(error)\n",stderr);return }
            PermissionSetup.shared.show()
            withExtendedLifetime(daemon) { app.run() }
            return
        }
        let worker = Worker()
        DispatchQueue.global(qos: .userInitiated).async {
            while let line = readLine() {
                let data = DispatchQueue.main.sync { response(line, worker: worker) }
                FileHandle.standardOutput.write(data); FileHandle.standardOutput.write(Data([10]))
            }
            DispatchQueue.main.async { app.terminate(nil) }
        }
        app.run()
    }
}
