import AppKit
import ApplicationServices

/// A target app window as Accessibility sees it, with its window-server ID when resolvable.
struct TopologyWindow {
    let element: AXUIElement
    let windowId: Int?
    /// "window_id" (exact private lookup), "frame" (unique frame match), "ambiguous_frame",
    /// "unmatched" or "no_frame".
    let match: String
}

/// Desktop topology reads and background window operations through Accessibility.
/// Failure modes and the contract: docs/features/topology.md.
extension Worker {
    static let windowOperations: Set<String> = ["get", "set_frame", "move_to_display", "move_to_agent_display", "minimize", "unminimize",
                                                "enter_full_screen", "exit_full_screen", "raise", "close"]

    // MARK: Displays

    func topologyDisplayIDs() -> [CGDirectDisplayID] {
        var count: UInt32 = 0
        guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return [] }
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
        guard CGGetActiveDisplayList(count, &ids, &count) == .success else { return [] }
        return Array(ids.prefix(Int(count)))
    }
    /// Displays that own windows: mirror-set members that only mirror another display are skipped.
    func topologyOwnerDisplays() -> [(id: CGDirectDisplayID, bounds: CGRect)] {
        topologyDisplayIDs().filter { CGDisplayMirrorsDisplay($0) == kCGNullDirectDisplay }.map { ($0, CGDisplayBounds($0)) }
    }
    func topologySignature() -> String {
        topologyDisplayIDs().map { id -> String in
            let bounds = CGDisplayBounds(id)
            return "\(id):\(bounds.minX),\(bounds.minY),\(bounds.width),\(bounds.height):\(CGDisplayMirrorsDisplay(id))"
        }.joined(separator: ";")
    }
    func topologyScreen(_ id: CGDirectDisplayID) -> NSScreen? {
        NSScreen.screens.first { ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == id }
    }
    /// Cocoa screen rectangles have a bottom-left origin on the primary display; CG and AX use a
    /// top-left origin on the same display.
    func topologyCGRect(_ rect: NSRect) -> CGRect {
        let primaryHeight = CGDisplayBounds(CGMainDisplayID()).height
        return CGRect(x: rect.minX, y: primaryHeight - rect.maxY, width: rect.width, height: rect.height)
    }
    func topologyUUID(_ id: CGDirectDisplayID) -> String? {
        guard let uuid = CGDisplayCreateUUIDFromDisplayID(id)?.takeRetainedValue() else { return nil }
        return CFUUIDCreateString(nil, uuid) as String
    }
    /// The visible frame (excluding the menu bar and Dock) in CG coordinates, if AppKit knows it.
    func topologyVisibleFrame(_ id: CGDirectDisplayID) -> CGRect? {
        topologyScreen(id).map { topologyCGRect($0.visibleFrame) }
    }
    func topologyDisplay(for rect: CGRect, in displays: [(id: CGDirectDisplayID, bounds: CGRect)]) -> CGDirectDisplayID? {
        var best: (id: CGDirectDisplayID, area: CGFloat)?
        for display in displays {
            let overlap = rect.intersection(display.bounds)
            guard !overlap.isNull, overlap.width > 0, overlap.height > 0 else { continue }
            let area = overlap.width * overlap.height
            if best == nil || area > best!.area { best = (display.id, area) }
        }
        return best?.id ?? displays.first { $0.bounds.contains(rect.origin) }?.id
    }
    func topologyArrangement(_ bounds: CGRect, main: CGRect) -> [String: Any] {
        var position = "overlapping"
        if bounds == main { position = "main" }
        else if bounds.minX >= main.maxX { position = "right" }
        else if bounds.maxX <= main.minX { position = "left" }
        else if bounds.maxY <= main.minY { position = "above" }
        else if bounds.minY >= main.maxY { position = "below" }
        return ["relativeToMain": position, "offsetX": bounds.minX - main.minX, "offsetY": bounds.minY - main.minY]
    }
    func topologyDisplayJSON(_ id: CGDirectDisplayID, main: CGRect) -> [String: Any] {
        let bounds = CGDisplayBounds(id)
        var json: [String: Any] = [
            "displayId": Int(id), "bounds": rectJSON(bounds), "isMain": CGDisplayIsMain(id) != 0,
            "isBuiltin": CGDisplayIsBuiltin(id) != 0, "rotation": CGDisplayRotation(id),
            "mirror": ["inMirrorSet": CGDisplayIsInMirrorSet(id) != 0, "isAlwaysInMirrorSet": CGDisplayIsAlwaysInMirrorSet(id) != 0,
                       "mirrorsDisplayId": CGDisplayMirrorsDisplay(id) == kCGNullDirectDisplay ? NSNull() as Any : Int(CGDisplayMirrorsDisplay(id)) as Any],
            "arrangement": topologyArrangement(bounds, main: main),
        ]
        if let uuid = topologyUUID(id) { json["uuid"] = uuid }
        if let mode = CGDisplayCopyDisplayMode(id) {
            json["pixelSize"] = ["width": mode.pixelWidth, "height": mode.pixelHeight]
            json["refreshRate"] = mode.refreshRate
            if bounds.width > 0 { json["scale"] = Double(mode.pixelWidth) / Double(bounds.width) }
        }
        if let screen = topologyScreen(id) {
            json["visibleFrame"] = rectJSON(topologyCGRect(screen.visibleFrame))
            json["scale"] = Double(screen.backingScaleFactor)
            json["name"] = screen.localizedName
        } else {
            json["visibleFrame"] = NSNull()
            json["visibleFrameUnavailable"] = "AppKit has no screen for this display yet"
        }
        return json
    }

    // MARK: Spaces

    func topologySpaceJSON(_ value: [String: Any]) -> [String: Any]? {
        guard let id = (value["id64"] as? NSNumber) ?? (value["ManagedSpaceID"] as? NSNumber) else { return nil }
        let type = (value["type"] as? NSNumber)?.intValue ?? -1
        var json: [String: Any] = ["spaceId": id.intValue, "type": type,
                                   "kind": type == 0 ? "desktop" : type == 4 ? "full_screen" : "other", "fullScreen": type == 4]
        if let uuid = value["uuid"] as? String, !uuid.isEmpty { json["uuid"] = uuid }
        if type == 4 {
            if let pid = value["pid"] as? NSNumber {
                json["ownerPid"] = pid.intValue
                json["ownerBundleId"] = runningApplication(pid_t(pid.intValue))?.bundleIdentifier ?? NSNull()
            }
            if let window = value["fs_wid"] as? NSNumber { json["fullScreenWindowId"] = window.intValue }
        }
        return json
    }
    func topologySpaces(_ displays: [CGDirectDisplayID]) -> [String: Any] {
        let separate = NSScreen.screensHaveSeparateSpaces
        guard let entries = TopologyPrivate.managedDisplaySpaces() else {
            return ["available": false, "reason": "private_api_unavailable", "separateSpaces": separate, "displays": []]
        }
        var byUUID: [String: Int] = [:]
        for id in displays { if let uuid = topologyUUID(id) { byUUID[uuid.uppercased()] = Int(id) } }
        var result: [[String: Any]] = []
        for entry in entries {
            guard let identifier = entry["Display Identifier"] as? String else { continue }
            // "Main" is the single entry when displays share Spaces.
            let ids = identifier == "Main" ? displays.map { Int($0) } : byUUID[identifier.uppercased()].map { [$0] } ?? []
            let current = (entry["Current Space"] as? [String: Any]).flatMap(topologySpaceJSON)
            let spaces = (entry["Spaces"] as? [[String: Any]] ?? []).compactMap(topologySpaceJSON)
            result.append(["displayIdentifier": identifier, "displayIds": ids, "currentSpaceId": current?["spaceId"] ?? NSNull(),
                           "currentSpaceFullScreen": current?["fullScreen"] ?? NSNull(), "spaces": spaces])
        }
        guard !result.isEmpty else {
            return ["available": false, "reason": "unexpected_private_api_shape", "separateSpaces": separate, "displays": []]
        }
        return ["available": true, "separateSpaces": separate, "displays": result]
    }

    // MARK: Windows

    func topologyRows(_ options: CGWindowListOption) -> [[String: Any]] {
        (CGWindowListCopyWindowInfo(options.union(.excludeDesktopElements), kCGNullWindowID) as? [[String: Any]] ?? []).filter {
            ($0[kCGWindowLayer as String] as? Int) == 0
        }
    }
    func topologyBounds(_ row: [String: Any]) -> CGRect? {
        (row[kCGWindowBounds as String] as? [String: Any]).flatMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) }
    }
    func topologyLayout(limit: Int) -> [String: Any] {
        let ids = topologyDisplayIDs()
        let main = CGDisplayBounds(CGMainDisplayID())
        let owners = topologyOwnerDisplays()
        let all = topologyRows(.optionAll)
        let visible = topologyRows(.optionOnScreenOnly).compactMap { $0[kCGWindowNumber as String] as? Int }
        var zIndex: [Int: Int] = [:]
        for (index, id) in visible.enumerated() { zIndex[id] = index }
        let ordered = all.enumerated().sorted { a, b in
            let za = (a.element[kCGWindowNumber as String] as? Int).flatMap { zIndex[$0] } ?? Int.max
            let zb = (b.element[kCGWindowNumber as String] as? Int).flatMap { zIndex[$0] } ?? Int.max
            return za != zb ? za < zb : a.offset < b.offset
        }.map { $0.element }
        var bundles: [Int: String] = [:]
        for app in NSWorkspace.shared.runningApplications { bundles[Int(app.processIdentifier)] = app.bundleIdentifier ?? "" }
        var windows: [[String: Any]] = ordered.prefix(limit).map { row in
            let id = row[kCGWindowNumber as String] as? Int ?? 0
            let pid = row[kCGWindowOwnerPID as String] as? Int ?? 0
            let rect = topologyBounds(row) ?? .zero
            return ["windowId": id, "pid": pid, "owner": row[kCGWindowOwnerName as String] as? String ?? "",
                    "bundleId": bundles[pid] ?? NSNull(), "title": row[kCGWindowName as String] as? String ?? NSNull(),
                    "bounds": rectJSON(rect), "displayId": topologyDisplay(for: rect, in: owners).map { Int($0) } ?? NSNull(),
                    "spaceIds": TopologyPrivate.spaces(forWindow: id).map { $0.map { Int($0) } } ?? NSNull(),
                    "zIndex": zIndex[id] ?? NSNull(), "onScreen": row[kCGWindowIsOnscreen as String] as? Bool ?? false,
                    "alpha": row[kCGWindowAlpha as String] as? Double ?? 1]
        }
        let spaces = topologySpaces(ids)
        let shown = Set(((spaces["displays"] as? [[String: Any]]) ?? []).compactMap { $0["currentSpaceId"] as? Int })
        if spaces["available"] as? Bool == true {
            for index in windows.indices {
                let ids = windows[index]["spaceIds"] as? [Int] ?? []
                windows[index]["hiddenSpace"] = windows[index]["onScreen"] as? Bool == false && !ids.isEmpty && shown.isDisjoint(with: ids)
            }
        }
        var displays = ids.map { topologyDisplayJSON($0, main: main) }
        for (index, display) in displays.enumerated() {
            guard let id = display["displayId"] as? Int,
                  let entry = (spaces["displays"] as? [[String: Any]])?.first(where: { ($0["displayIds"] as? [Int])?.contains(id) == true }) else { continue }
            displays[index]["currentSpaceId"] = entry["currentSpaceId"]
            displays[index]["currentSpaceFullScreen"] = entry["currentSpaceFullScreen"]
        }
        let decision = placementDecision()
        var placement = decision.json
        placement["watches"] = placementStatus()
        placement["hiddenSpaceWindows"] = windows.filter { $0["hiddenSpace"] as? Bool == true }.compactMap { $0["windowId"] as? Int }
        return [
            "observedAt": ISO8601DateFormatter().string(from: Date()), "coordinateSpace": "global points, top-left origin of the main display",
            "displays": displays, "spaces": spaces, "windows": windows,
            "windowCount": ["total": all.count, "onScreen": visible.count, "returned": windows.count],
            "truncated": all.count > windows.count, "titlesAvailable": CGPreflightScreenCaptureAccess(),
            "user": topologyUser(all, owners: owners, zIndex: zIndex), "privateApis": TopologyPrivate.status,
            "userFocusDisplay": decision.focusDisplay.map { Int($0) as Any } ?? NSNull(),
            "agentDisplay": decision.agentDisplay.map { Int($0) as Any } ?? NSNull(), "placement": placement,
        ]
    }
    /// Where the user is working: the frontmost app, its focused window, and the pointer display.
    func topologyUser(_ rows: [[String: Any]], owners: [(id: CGDirectDisplayID, bounds: CGRect)], zIndex: [Int: Int]) -> [String: Any] {
        let pointer = CGEvent(source: nil)?.location ?? .zero
        var result: [String: Any] = ["pointer": ["x": pointer.x, "y": pointer.y],
                                     "pointerDisplayId": owners.first { $0.bounds.contains(pointer) }.map { Int($0.id) } ?? NSNull()]
        guard let front = NSWorkspace.shared.frontmostApplication else { result["frontmostApp"] = NSNull(); return result }
        let pid = Int(front.processIdentifier)
        result["frontmostApp"] = ["pid": pid, "bundleId": front.bundleIdentifier ?? "", "name": front.localizedName ?? ""]
        let appRows = rows.filter { ($0[kCGWindowOwnerPID as String] as? Int) == pid }
        var windowId: Int?
        var source = "none"
        if AXIsProcessTrusted() {
            let root = AXUIElementCreateApplication(front.processIdentifier)
            AXUIElementSetMessagingTimeout(root, 0.5)
            if let value = attribute(root, kAXFocusedWindowAttribute), CFGetTypeID(value) == AXUIElementGetTypeID() {
                let window = unsafeBitCast(value, to: AXUIElement.self)
                AXUIElementSetMessagingTimeout(window, 0.5)
                if let id = TopologyPrivate.windowID(window) { windowId = id; source = "accessibility" }
                else if let rect = frame(window) {
                    let matches = appRows.filter { topologyBounds($0).map { topologyFramesMatch($0, rect) } ?? false }
                    if matches.count == 1 { windowId = matches[0][kCGWindowNumber as String] as? Int; source = "accessibility_frame" }
                }
            }
        }
        if windowId == nil, let row = appRows.filter({ zIndex[$0[kCGWindowNumber as String] as? Int ?? 0] != nil })
            .min(by: { zIndex[$0[kCGWindowNumber as String] as? Int ?? 0]! < zIndex[$1[kCGWindowNumber as String] as? Int ?? 0]! }) {
            windowId = row[kCGWindowNumber as String] as? Int; source = "cg_front_window"
        }
        if let id = windowId, let row = rows.first(where: { ($0[kCGWindowNumber as String] as? Int) == id }) {
            let rect = topologyBounds(row) ?? .zero
            result["focusedWindow"] = ["windowId": id, "bounds": rectJSON(rect), "title": row[kCGWindowName as String] as? String ?? NSNull(),
                                       "displayId": topologyDisplay(for: rect, in: owners).map { Int($0) } ?? NSNull(), "source": source]
            result["activeDisplayId"] = topologyDisplay(for: rect, in: owners).map { Int($0) } ?? NSNull()
        } else { result["focusedWindow"] = NSNull() }
        return result
    }
    func desktopLayout(_ input: [String: Any]) throws -> [String: Any] {
        try feedback.check()
        let limit = min(max(input["limit"] as? Int ?? 200, 1), 1000)
        for _ in 0..<2 {
            let before = topologySignature()
            let layout = topologyLayout(limit: limit)
            if topologySignature() == before { return layout }
        }
        try fail("topology_changed", "Displays changed while the layout was read. Read it again.")
    }

    // MARK: Target windows

    func topologyFramesMatch(_ a: CGRect, _ b: CGRect) -> Bool {
        abs(a.minX - b.minX) < 2 && abs(a.minY - b.minY) < 2 && abs(a.width - b.width) < 2 && abs(a.height - b.height) < 2
    }
    func topologyAppRows(_ pid: pid_t) -> [[String: Any]] {
        topologyRows(.optionAll).filter { ($0[kCGWindowOwnerPID as String] as? Int) == Int(pid) }
    }
    func topologyWindows(_ pid: pid_t) -> [TopologyWindow] {
        let rows = topologyAppRows(pid)
        var result: [TopologyWindow] = []
        for window in axWindows(pid) {
            if let id = TopologyPrivate.windowID(window) { result.append(TopologyWindow(element: window, windowId: id, match: "window_id")); continue }
            guard let rect = frame(window) else { result.append(TopologyWindow(element: window, windowId: nil, match: "no_frame")); continue }
            let ids = rows.filter { topologyBounds($0).map { topologyFramesMatch($0, rect) } ?? false }.compactMap { $0[kCGWindowNumber as String] as? Int }
            result.append(TopologyWindow(element: window, windowId: ids.count == 1 ? ids[0] : nil,
                                         match: ids.count == 1 ? "frame" : ids.isEmpty ? "unmatched" : "ambiguous_frame"))
        }
        // A window on a Space that is not shown (for example a display showing a full-screen app)
        // is absent from kAXWindows, but the element resolved earlier in this session still works.
        let live = Set(rows.compactMap { $0[kCGWindowNumber as String] as? Int })
        topologyElements = topologyElements.filter { live.contains($0.key) || topologyPid($0.value) != pid }
        for window in result where ["window_id", "frame"].contains(window.match) {
            if let id = window.windowId { topologyElements[id] = window.element }
        }
        for (id, element) in topologyElements.sorted(by: { $0.key < $1.key })
        where topologyPid(element) == pid && !result.contains(where: { $0.windowId == id }) {
            if let exact = TopologyPrivate.windowID(element) { guard exact == id else { continue } }
            else if attribute(element, kAXRoleAttribute) == nil { continue }
            result.append(TopologyWindow(element: element, windowId: id, match: "retained"))
        }
        return result
    }
    func topologySettable(_ element: AXUIElement, _ name: String) -> Bool {
        var settable: DarwinBoolean = false
        return AXUIElementIsAttributeSettable(element, name as CFString, &settable) == .success && settable.boolValue
    }
    func topologyCloseButton(_ element: AXUIElement) -> AXUIElement? {
        guard let value = attribute(element, kAXCloseButtonAttribute), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        let button = unsafeBitCast(value, to: AXUIElement.self)
        guard attribute(button, kAXEnabledAttribute) as? Bool != false, actions(button).contains(kAXPressAction) else { return nil }
        return button
    }
    func topologyWindowJSON(_ window: TopologyWindow) -> [String: Any] {
        let element = window.element
        let owners = topologyOwnerDisplays()
        var json: [String: Any] = [
            "windowId": window.windowId ?? NSNull(), "match": window.match,
            "title": String(textAttribute(element, kAXTitleAttribute).prefix(1000)), "subrole": textAttribute(element, kAXSubroleAttribute),
            "minimized": attribute(element, kAXMinimizedAttribute) as? Bool ?? false,
            "fullScreen": attribute(element, "AXFullScreen") as? Bool ?? false,
            "main": attribute(element, kAXMainAttribute) as? Bool ?? false,
            "focused": attribute(element, kAXFocusedAttribute) as? Bool ?? false,
            "movable": topologySettable(element, kAXPositionAttribute), "resizable": topologySettable(element, kAXSizeAttribute),
            "minimizable": topologySettable(element, kAXMinimizedAttribute), "fullScreenSupported": topologySettable(element, "AXFullScreen"),
            "closable": topologyCloseButton(element) != nil, "raisable": actions(element).contains(kAXRaiseAction),
        ]
        if let rect = frame(element) {
            json["frame"] = rectJSON(rect)
            json["displayId"] = topologyDisplay(for: rect, in: owners).map { Int($0) } ?? NSNull()
        } else { json["frame"] = NSNull(); json["displayId"] = NSNull() }
        if let id = window.windowId {
            let row = topologyAppRows(topologyPid(element)).first { ($0[kCGWindowNumber as String] as? Int) == id }
            json["onScreen"] = row?[kCGWindowIsOnscreen as String] as? Bool ?? false
            json["spaceIds"] = TopologyPrivate.spaces(forWindow: id).map { $0.map { Int($0) } } ?? NSNull()
        }
        return json
    }
    func topologyOrNull<T>(_ value: T?) -> Any { value.map { $0 as Any } ?? NSNull() }
    func topologyPid(_ element: AXUIElement) -> pid_t {
        var pid: pid_t = 0
        _ = AXUIElementGetPid(element, &pid)
        return pid
    }
    func topologyTarget(_ app: NSRunningApplication, _ input: [String: Any]) throws -> TopologyWindow {
        let windows = topologyWindows(app.processIdentifier)
        if let requested = input["windowId"] as? Int {
            if let found = windows.first(where: { $0.windowId == requested }) { return found }
            let row = topologyAppRows(app.processIdentifier).first { ($0[kCGWindowNumber as String] as? Int) == requested }
            if let rect = row.flatMap(topologyBounds), windows.contains(where: { $0.match == "ambiguous_frame" && frame($0.element).map { topologyFramesMatch($0, rect) } == true }) {
                try fail("ambiguous_window", "Several windows of this app share window \(requested)'s frame and macOS does not expose exact window IDs here. Nothing was changed.")
            }
            try fail(row == nil ? "window_not_found" : "window_not_accessible",
                     row == nil ? "Window \(requested) does not belong to this app. Read macos_layout or macos_observe again."
                                : "Window \(requested) is not available through Accessibility (for example on another Space). Nothing was changed.")
        }
        let resolved = windows.filter { $0.windowId != nil }
        guard resolved.count == 1, let only = resolved.first else {
            try fail("window_required", "The app has \(resolved.count) resolvable windows. Pass one exact windowId from operation get, macos_layout or macos_observe.")
        }
        return only
    }
    func topologyNumber(_ input: [String: Any], _ key: String) throws -> CGFloat? {
        guard let value = input[key] else { return nil }
        guard let number = value as? Double, number.isFinite, abs(number) <= 100_000 else { try fail("invalid_frame", "\(key) must be a finite number of points") }
        return CGFloat(number)
    }
    /// Reads the frame until it stops changing (apps apply constraints asynchronously).
    func topologySettledFrame(_ element: AXUIElement, timeout: TimeInterval = 1) -> (CGRect?, Bool) {
        let deadline = Date().addingTimeInterval(timeout)
        var last = frame(element)
        var stableSince = Date()
        while Date() < deadline {
            RunLoop.current.run(until: Date().addingTimeInterval(0.03))
            let current = frame(element)
            if current != last { last = current; stableSince = Date() }
            else if Date().timeIntervalSince(stableSince) >= 0.15 { return (current, true) }
            if isCancelled() { break }
        }
        return (last, false)
    }
    func topologyWait(timeout: TimeInterval, _ done: () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if done() { return true }
            if isCancelled() { return false }
            RunLoop.current.run(until: Date().addingTimeInterval(0.03))
        }
        return done()
    }
    func topologyVisible(_ rect: CGRect) -> Bool {
        topologyOwnerDisplays().contains { display in
            let overlap = rect.intersection(display.bounds)
            return !overlap.isNull && overlap.width >= min(100, rect.width) && overlap.height >= min(20, rect.height)
        }
    }
    /// The frame on another display that keeps the window's relative position within the free
    /// space of the visible frame; shrinks a resizable window that does not fit.
    func topologyDisplayTarget(_ current: CGRect, _ destination: CGDirectDisplayID, resizable: Bool) -> (frame: CGRect, clamped: Bool, source: CGDirectDisplayID) {
        let sourceId = topologyDisplay(for: current, in: topologyOwnerDisplays()) ?? CGMainDisplayID()
        let source = topologyVisibleFrame(sourceId) ?? CGDisplayBounds(sourceId)
        let visible = topologyVisibleFrame(destination) ?? CGDisplayBounds(destination)
        var size = current.size
        var clamped = false
        if size.width > visible.width || size.height > visible.height {
            if resizable { size = CGSize(width: min(size.width, visible.width), height: min(size.height, visible.height)) }
            else { clamped = true }
        }
        func fraction(_ offset: CGFloat, _ free: CGFloat) -> CGFloat { free > 0 ? min(max(offset / free, 0), 1) : 0 }
        let fx = fraction(current.minX - source.minX, source.width - current.width)
        let fy = fraction(current.minY - source.minY, source.height - current.height)
        let frame = CGRect(x: visible.minX + fx * max(0, visible.width - size.width),
                           y: visible.minY + fy * max(0, visible.height - size.height), width: size.width, height: size.height)
        return (frame, clamped, sourceId)
    }
    /// Size first, then position, then size again: a window near a display edge can be limited
    /// by the first resize, and AppKit re-applies its constraints after the move.
    func topologyApply(_ element: AXUIElement, _ target: CGRect, size: Bool, move: Bool, check: () throws -> Void, wrote: inout Bool) throws {
        func write(_ name: String, _ value: AXValue, _ label: String) throws {
            try check()
            wrote = true
            try axCheck(AXUIElementSetAttributeValue(element, name as CFString, value), label)
        }
        var origin = target.origin
        var dimensions = target.size
        guard let position = AXValueCreate(.cgPoint, &origin), let extent = AXValueCreate(.cgSize, &dimensions) else {
            try fail("invalid_frame", "Cannot construct the window frame")
        }
        if size { try write(kAXSizeAttribute, extent, "set window size") }
        if move { try write(kAXPositionAttribute, position, "set window position") }
        if size, move, let current = frame(element), abs(current.width - target.width) > 1 || abs(current.height - target.height) > 1 {
            try write(kAXSizeAttribute, extent, "set window size")
        }
    }

    // MARK: Operation

    /// Frames of windows this worker took into full screen, by window number, restored on exit.
    static var fullScreenFrames: [Int: CGRect] = [:]
    var topologyFullScreenFrames: [Int: CGRect] {
        get { Self.fullScreenFrames }
        set { Self.fullScreenFrames = newValue }
    }

    func windowOperation(_ input: [String: Any]) throws -> [String: Any] {
        try requireAX()
        let operation = try string(input, "operation")
        guard Self.windowOperations.contains(operation) else { try fail("unknown_operation", "Unsupported window operation \(operation)") }
        let app = try resolve(string(input, "app"))
        let pid = app.processIdentifier
        if operation == "get" {
            try feedback.begin(app: app.localizedName ?? "App", operation: "observing", session: sessionID, pid: pid)
            defer { feedback.finish() }
            // An explicit window-state read: after external input it re-authorizes window
            // operations (each takes a fresh token), never an older observation's element input.
            let inputRead = interventions.begin(app, owner: sessionID)
            let windows = topologyWindows(pid)
            var result: [String: Any] = ["app": appJSON(app), "windows": windows.map(topologyWindowJSON), "privateApis": TopologyPrivate.status]
            if input["windowId"] != nil {
                let target = try topologyTarget(app, input)
                result["window"] = topologyWindowJSON(target)
            }
            result["intervention"] = interventions.finish(inputRead, owner: sessionID, acknowledge: true)
            return result
        }
        return try withActionLock {
            try feedback.begin(app: app.localizedName ?? "App", operation: "arranging", session: sessionID, pid: pid)
            defer { feedback.finish() }
            let inputRead = interventions.begin(app, owner: sessionID)
            func check() throws {
                try checkAction()
                try interventions.check(pid: pid, owner: sessionID, token: inputRead.token, checkControl: feedback.check)
            }
            try check()
            let window = try topologyTarget(app, input)
            let element = window.element
            AXUIElementSetMessagingTimeout(element, 2)
            let before = topologyWindowJSON(window)
            let frontBefore = NSWorkspace.shared.frontmostApplication?.processIdentifier
            let minimized = before["minimized"] as? Bool == true
            let fullScreen = before["fullScreen"] as? Bool == true
            var wrote = false
            var result: [String: Any] = ["operation": operation, "windowId": window.windowId ?? NSNull(), "match": window.match, "before": before]
            // Any attempted write invalidates the app's observations, including a failed one.
            defer {
                if wrote { snapshots = snapshots.filter { $0.value.pid != pid }; windowCache = nil }
            }
            do {
                switch operation {
                case "set_frame", "move_to_display", "move_to_agent_display":
                    if minimized { try fail("window_minimized", "The window is minimized. Unminimize it first; nothing was changed.") }
                    if fullScreen { try fail("window_full_screen", "The window is in full screen. Exit full screen first; nothing was changed.") }
                    guard let current = frame(element) else { try fail("window_frame_unavailable", "The window does not report a frame") }
                    var target = current
                    var clamped = false
                    if operation == "set_frame" {
                        let x = try topologyNumber(input, "x"), y = try topologyNumber(input, "y")
                        let width = try topologyNumber(input, "width"), height = try topologyNumber(input, "height")
                        guard x != nil || y != nil || width != nil || height != nil else { try fail("invalid_frame", "Pass at least one of x, y, width or height") }
                        target = CGRect(x: x ?? current.minX, y: y ?? current.minY, width: width ?? current.width, height: height ?? current.height)
                        guard target.width >= 1, target.height >= 1 else { try fail("invalid_frame", "width and height must be at least 1 point") }
                        result["requested"] = ["x": input["x"] ?? NSNull(), "y": input["y"] ?? NSNull(), "width": input["width"] ?? NSNull(), "height": input["height"] ?? NSNull()]
                    } else {
                        var displayId = input["displayId"] as? Int
                        if operation == "move_to_agent_display" {
                            let decision = placementDecision(agentPids: [pid])
                            result["placement"] = decision.json
                            guard let agent = decision.agentDisplay else {
                                try fail("no_agent_display", "There is no display other than the user's focus display (\(decision.reason)); the window stays where it is.")
                            }
                            displayId = Int(agent)
                        }
                        guard let displayId = displayId,
                              let destination = topologyOwnerDisplays().first(where: { Int($0.id) == displayId }) else {
                            try fail("display_not_found", "Pass an active, non-mirrored displayId from macos_layout")
                        }
                        let placed = topologyDisplayTarget(current, destination.id, resizable: before["resizable"] as? Bool == true)
                        target = placed.frame
                        clamped = placed.clamped
                        result["sourceDisplayId"] = Int(placed.source)
                        result["targetDisplayId"] = displayId
                        result["requested"] = rectJSON(target)
                        if operation == "move_to_agent_display", Int(placed.source) == displayId,
                           topologyDisplay(for: current, in: topologyOwnerDisplays()) == destination.id {
                            result["unchanged"] = true; result["settled"] = true; result["matched"] = true; result["onTargetDisplay"] = true
                            break
                        }
                    }
                    let sizeChange = abs(target.width - current.width) > 0.5 || abs(target.height - current.height) > 0.5
                    let moveChange = abs(target.minX - current.minX) > 0.5 || abs(target.minY - current.minY) > 0.5
                    if sizeChange, before["resizable"] as? Bool != true {
                        if operation == "set_frame" { try fail("window_not_resizable", "The window is not resizable; nothing was changed. Omit width/height to move it.") }
                        target.size = current.size
                    }
                    if moveChange, before["movable"] as? Bool != true { try fail("window_not_movable", "The window position cannot be set; nothing was changed.") }
                    guard topologyVisible(target) else { try fail("frame_offscreen", "That frame would leave less than a 100x20 point strip on any display; nothing was changed.") }
                    try topologyApply(element, target, size: sizeChange && before["resizable"] as? Bool == true, move: moveChange, check: check, wrote: &wrote)
                    let (after, settled) = topologySettledFrame(element)
                    result["settled"] = settled
                    result["clamped"] = clamped
                    if let after = after {
                        var wanted: [String: Double] = ["x": Double(target.minX), "y": Double(target.minY), "width": Double(target.width), "height": Double(target.height)]
                        if operation == "set_frame" { wanted = wanted.filter { input[$0.key] != nil } }
                        let actual: [String: Double] = ["x": Double(after.minX), "y": Double(after.minY), "width": Double(after.width), "height": Double(after.height)]
                        result["matched"] = wanted.allSatisfy { abs((actual[$0.key] ?? 0) - $0.value) <= 1 }
                        if operation != "set_frame" {
                            result["onTargetDisplay"] = topologyDisplay(for: after, in: topologyOwnerDisplays()).map { Int($0) } == result["targetDisplayId"] as? Int
                        }
                    } else { result["matched"] = false }
                case "minimize", "unminimize":
                    let wanted = operation == "minimize"
                    guard before["minimizable"] as? Bool == true else { try fail("minimize_unsupported", "The window cannot be minimized through Accessibility") }
                    if minimized == wanted { result["unchanged"] = true; result["settled"] = true; result["matched"] = true; break }
                    try check()
                    wrote = true
                    try axCheck(AXUIElementSetAttributeValue(element, kAXMinimizedAttribute as CFString, wanted ? kCFBooleanTrue : kCFBooleanFalse), operation)
                    let settled = topologyWait(timeout: 3) { attribute(element, kAXMinimizedAttribute) as? Bool == wanted }
                    if settled, !wanted { _ = topologySettledFrame(element, timeout: 1.5) }
                    result["settled"] = settled
                    result["matched"] = settled
                case "enter_full_screen", "exit_full_screen":
                    let wanted = operation == "enter_full_screen"
                    if minimized { try fail("window_minimized", "The window is minimized. Unminimize it first; nothing was changed.") }
                    guard before["fullScreenSupported"] as? Bool == true else { try fail("full_screen_unsupported", "The window does not support full screen through Accessibility") }
                    if fullScreen == wanted { result["unchanged"] = true; result["settled"] = true; result["matched"] = true; break }
                    // Verified on macOS 27.0.1: the display switches to (or from) the window's own
                    // Space, and macOS then activates the app. Only with explicit consent.
                    guard input["allowSpaceSwitch"] as? Bool == true else {
                        try fail("space_switch_not_allowed", "Full screen switches the display to another Space and macOS then activates the app. Pass allowSpaceSwitch: true only when the user asked for it; nothing was changed.")
                    }
                    try check()
                    wrote = true
                    if wanted, let id = window.windowId, let current = frame(element) { topologyFullScreenFrames[id] = current }
                    // The user consented to this activation; the focus guard must not revert it.
                    FocusGuard.shared.allowActivation(pid, seconds: 10)
                    try axCheck(AXUIElementSetAttributeValue(element, "AXFullScreen" as CFString, wanted ? kCFBooleanTrue : kCFBooleanFalse), operation)
                    // The Space transition animates; wait for the attribute, then for the frame to settle.
                    var settled = topologyWait(timeout: 6) { attribute(element, "AXFullScreen") as? Bool == wanted }
                    if settled { settled = topologySettledFrame(element, timeout: 3).1 }
                    // Activation follows the Space switch shortly after the frame settles.
                    _ = topologyWait(timeout: 1.5) { NSWorkspace.shared.frontmostApplication?.processIdentifier == pid }
                    // AppKit can bring a window out of full screen at an older frame (seen in macOS 26
                    // and 27 VMs: the launch frame instead of the frame it entered with). Put it back
                    // where it was when this worker took it into full screen.
                    if !wanted, settled, let id = window.windowId, let saved = topologyFullScreenFrames.removeValue(forKey: id),
                       let now = frame(element), abs(now.minX - saved.minX) > 2 || abs(now.minY - saved.minY) > 2 || abs(now.width - saved.width) > 2 || abs(now.height - saved.height) > 2 {
                        try topologyApply(element, saved, size: topologySettable(element, kAXSizeAttribute), move: topologySettable(element, kAXPositionAttribute), check: check, wrote: &wrote)
                        let (restored, _) = topologySettledFrame(element, timeout: 1.5)
                        result["frameRestored"] = ["appKitFrame": rectJSON(now), "target": rectJSON(saved), "after": restored.map(rectJSON) ?? NSNull(),
                                                   "matched": restored.map { abs($0.minX - saved.minX) <= 2 && abs($0.minY - saved.minY) <= 2 && abs($0.width - saved.width) <= 2 && abs($0.height - saved.height) <= 2 } ?? false]
                    }
                    result["settled"] = settled
                    result["matched"] = attribute(element, "AXFullScreen") as? Bool == wanted
                    result["spaceSwitched"] = true
                case "raise":
                    if minimized { try fail("window_minimized", "The window is minimized. Unminimize it first; nothing was changed.") }
                    guard before["raisable"] as? Bool == true else { try fail("raise_unsupported", "The window does not expose AXRaise") }
                    try check()
                    wrote = true
                    try axCheck(AXUIElementPerformAction(element, kAXRaiseAction as CFString), "raise window")
                    var order: [Int] = []
                    // Verified on macOS 27.0.1: for a background app AXRaise makes the window the
                    // app's main window (brought front when the app is next activated) but leaves the
                    // on-screen order unchanged. Report both instead of claiming a reorder.
                    let front = topologyWait(timeout: 1) {
                        order = self.topologyRows(.optionOnScreenOnly).filter { ($0[kCGWindowOwnerPID as String] as? Int) == Int(pid) }.compactMap { $0[kCGWindowNumber as String] as? Int }
                        return order.first == window.windowId
                    }
                    // GTK applies the raise on its own loop, up to about 2 s later, and takes clicks in
                    // its topmost window until then (GIMP's Preferences under its main window, OSWorld
                    // fbb548ca): wait until it reports the window focused.
                    if GtkApps.uses(NSRunningApplication(processIdentifier: pid)) {
                        let root = AXUIElementCreateApplication(pid)
                        result["gtkFocused"] = topologyWait(timeout: 2) {
                            guard let focused = attribute(root, kAXFocusedWindowAttribute), CFGetTypeID(focused) == AXUIElementGetTypeID() else { return false }
                            return CFEqual(focused, element)
                        }
                    }
                    let main = topologyWait(timeout: 0.5) { attribute(element, kAXMainAttribute) as? Bool == true }
                    result["appWindowOrder"] = order
                    result["frontWithinApp"] = front
                    result["becameMain"] = main
                    result["settled"] = front || main
                    result["matched"] = front
                    if !front, main {
                        result["note"] = "macOS made this the app's main window without changing the on-screen order of a background app; it comes to the front when the app is activated."
                    }
                case "close":
                    guard let button = topologyCloseButton(element) else { try fail("close_unavailable", "The window has no enabled close button; nothing was changed.") }
                    try check()
                    wrote = true
                    try axCheck(AXUIElementPerformAction(button, kAXPressAction as CFString), "close window")
                    // An app may keep a closed NSWindow (isReleasedWhenClosed = false), so its CG row can
                    // outlive the close; the AX window element is destroyed either way.
                    let closed = topologyWait(timeout: 2) {
                        if attribute(element, kAXRoleAttribute) == nil { return true }
                        guard let id = window.windowId else { return false }
                        return !self.topologyAppRows(pid).contains { ($0[kCGWindowNumber as String] as? Int) == id }
                    }
                    result["closed"] = closed
                    result["settled"] = closed
                    result["matched"] = closed
                    if !closed {
                        result["sheetPresented"] = (attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? []).contains { textAttribute($0, kAXRoleAttribute) == kAXSheetRole }
                    }
                default: try fail("unknown_operation", "Unsupported window operation \(operation)")
                }
            } catch let failure as Failure where wrote {
                throw Failure(code: failure.code, message: "\(failure.message) The window may already have changed; read it again before deciding what to do and do not replay automatically.")
            }
            if operation != "close" || result["closed"] as? Bool != true {
                let refreshed = topologyWindows(pid).first { $0.windowId != nil && $0.windowId == window.windowId } ?? window
                let after = topologyWindowJSON(refreshed)
                result["after"] = after
                let moved = ["set_frame", "move_to_display", "move_to_agent_display"].contains(operation)
                if moved { result["hiddenSpace"] = after["onScreen"] as? Bool == false && after["minimized"] as? Bool != true }
                if moved, after["onScreen"] as? Bool == false {
                    result["warning"] = "The window is now on a Space that is not shown (for example on a display showing a full-screen app). It stays reachable in this session; move it back or let the user switch Spaces."
                }
            }
            let frontAfter = NSWorkspace.shared.frontmostApplication?.processIdentifier
            result["frontmost"] = ["beforePid": topologyOrNull(frontBefore.map { Int($0) }), "afterPid": topologyOrNull(frontAfter.map { Int($0) }),
                                   "changed": frontBefore != frontAfter, "targetActivated": frontAfter == pid && frontBefore != pid]
            result["status"] = result["unchanged"] as? Bool == true ? "unchanged" : "dispatched"
            result["requiresObservation"] = wrote
            result["message"] = "Read back from Accessibility after the change. Observe the app again before further input; do not replay automatically."
            return result
        }
    }
}
