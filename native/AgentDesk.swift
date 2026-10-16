import AppKit
import ApplicationServices
import Darwin
import ScreenCaptureKit

// MARK: - Private API isolation (the only undocumented calls of the Agent Desk)

/// Undocumented CoreGraphics virtual-display classes. Provenance: CoreGraphics class-dump headers
/// (macOS 11+), used by Chromium's ui/display/mac/test/virtual_display_mac_util.mm, DeskPad and
/// BetterDisplay. Verified only on macOS 27.0.1 (26A434, Apple M3 Max): all four classes exist and
/// a 1920x1080 display is created and placed. Third parties report that macOS 26 always runs the
/// preferred mode, so callers read the real geometry back instead of trusting the request.
/// Every class and selector is resolved at runtime; a missing one is reported, never assumed.
enum VirtualDisplayAPI {
    static let classNames = ["CGVirtualDisplay", "CGVirtualDisplayDescriptor", "CGVirtualDisplaySettings", "CGVirtualDisplayMode"]
    static let requiredSelectors: [(String, String)] = [
        ("CGVirtualDisplay", "initWithDescriptor:"), ("CGVirtualDisplay", "applySettings:"), ("CGVirtualDisplay", "displayID"),
        ("CGVirtualDisplayMode", "initWithWidth:height:refreshRate:"),
        ("CGVirtualDisplayDescriptor", "setName:"), ("CGVirtualDisplayDescriptor", "setMaxPixelsWide:"),
        ("CGVirtualDisplayDescriptor", "setMaxPixelsHigh:"), ("CGVirtualDisplayDescriptor", "setSizeInMillimeters:"),
        ("CGVirtualDisplayDescriptor", "setVendorID:"), ("CGVirtualDisplayDescriptor", "setProductID:"),
        ("CGVirtualDisplayDescriptor", "setSerialNum:"), ("CGVirtualDisplayDescriptor", "setTerminationHandler:"),
        ("CGVirtualDisplaySettings", "setModes:"), ("CGVirtualDisplaySettings", "setHiDPI:"),
    ]
    static func type(_ name: String) -> NSObject.Type? { NSClassFromString(name) as? NSObject.Type }
    static func availability() -> (available: Bool, classes: [String: Bool], missingSelectors: [String]) {
        let classes = Dictionary(uniqueKeysWithValues: classNames.map { ($0, type($0) != nil) })
        var missing = requiredSelectors.filter { type($0.0)?.instancesRespond(to: NSSelectorFromString($0.1)) != true }.map { "\($0.0) \($0.1)" }
        let descriptor = type("CGVirtualDisplayDescriptor")
        if descriptor?.instancesRespond(to: NSSelectorFromString("setQueue:")) != true,
           descriptor?.instancesRespond(to: NSSelectorFromString("setDispatchQueue:")) != true { missing.append("CGVirtualDisplayDescriptor setQueue:") }
        return (!classes.values.contains(false) && missing.isEmpty, classes, missing)
    }
    /// Creates the display. The returned object owns it: releasing the last reference removes the
    /// display from the window server.
    static func create(name: String, width: Int, height: Int, hiDPI: Bool, serial: UInt32,
                       vendor: UInt32, product: UInt32, onTermination: @escaping () -> Void) throws -> (AnyObject, CGDirectDisplayID) {
        let state = availability()
        guard state.available, let descriptorType = type("CGVirtualDisplayDescriptor"), let settingsType = type("CGVirtualDisplaySettings"),
              let modeType = type("CGVirtualDisplayMode"), let displayType = type("CGVirtualDisplay") else {
            try fail("agent_desk_unavailable", "This macOS does not provide the virtual display API the Agent Desk needs (missing: \((state.classes.filter { !$0.value }.map(\.key) + state.missingSelectors).joined(separator: ", "))). Nothing was created.")
        }
        let scale = hiDPI ? 2 : 1
        let descriptor = descriptorType.init()
        descriptor.setValue(name, forKey: "name")
        descriptor.setValue(width * scale, forKey: "maxPixelsWide")
        descriptor.setValue(height * scale, forKey: "maxPixelsHigh")
        // A 24-inch 16:9 panel (527 mm wide at 1920 points), so macOS keeps the requested scale.
        descriptor.setValue(NSValue(size: NSSize(width: 527.0 * Double(width) / 1920, height: 527.0 * Double(height) / 1920)), forKey: "sizeInMillimeters")
        descriptor.setValue(vendor, forKey: "vendorID")
        descriptor.setValue(product, forKey: "productID")
        descriptor.setValue(serial, forKey: "serialNum")
        if descriptorType.instancesRespond(to: NSSelectorFromString("setQueue:")) { descriptor.setValue(DispatchQueue.main, forKey: "queue") }
        else { _ = descriptor.perform(NSSelectorFromString("setDispatchQueue:"), with: DispatchQueue.main) }
        let handler: @convention(block) (AnyObject?, AnyObject?) -> Void = { _, _ in DispatchQueue.main.async(execute: onTermination) }
        descriptor.setValue(handler, forKey: "terminationHandler")
        let alloc = NSSelectorFromString("alloc")
        // alloc returns +1, which initWithDescriptor: consumes; the initializer's result is +1.
        guard let raw = (displayType as AnyObject).perform(alloc)?.takeUnretainedValue(),
              let display = raw.perform(NSSelectorFromString("initWithDescriptor:"), with: descriptor)?.takeRetainedValue() else {
            try fail("agent_desk_creation_failed", "macOS refused to create the virtual display (initWithDescriptor: returned nil). Nothing was created.")
        }
        let id = (display.value(forKey: "displayID") as? NSNumber)?.uint32Value ?? 0
        guard id != 0 else { try fail("agent_desk_creation_failed", "The virtual display has no display ID; it was released.") }
        typealias ModeInit = @convention(c) (AnyObject, Selector, UInt, UInt, Double) -> Unmanaged<AnyObject>?
        typealias Apply = @convention(c) (AnyObject, Selector, AnyObject) -> Bool
        let modeSelector = NSSelectorFromString("initWithWidth:height:refreshRate:")
        let applySelector = NSSelectorFromString("applySettings:")
        guard let modeRaw = (modeType as AnyObject).perform(alloc)?.takeUnretainedValue() as? NSObject,
              let mode = unsafeBitCast(modeRaw.method(for: modeSelector), to: ModeInit.self)(modeRaw, modeSelector, UInt(width), UInt(height), 60)?.takeRetainedValue(),
              let object = display as? NSObject else {
            try fail("agent_desk_creation_failed", "Could not construct the virtual display mode; the display was released.")
        }
        let settings = settingsType.init()
        settings.setValue([mode], forKey: "modes")
        settings.setValue(hiDPI ? 1 : 0, forKey: "hiDPI")
        guard unsafeBitCast(object.method(for: applySelector), to: Apply.self)(object, applySelector, settings) else {
            try fail("agent_desk_creation_failed", "macOS refused the virtual display settings; the display was released.")
        }
        return (display, id)
    }
}

/// Private HIServices call that maps an AX window to its CGWindowID. Provenance: used by yabai,
/// AeroSpace, Hammerspoon and alt-tab-macos for years; dlsym resolves it on macOS 27.0.1. Absent,
/// the public fallback matches the AX frame against CGWindowList bounds.
enum AXWindowNumber {
    typealias Function = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
    static let function: Function? = {
        guard let handle = dlopen(nil, RTLD_LAZY), let symbol = dlsym(handle, "_AXUIElementGetWindow") else { return nil }
        return unsafeBitCast(symbol, to: Function.self)
    }()
}

/// Private SkyLight front-process call. Provenance: yabai and AeroSpace call
/// _SLPSSetFrontProcessWithOptions(psn, 0, kCPSUserGenerated = 0x200); dlsym resolves it and the
/// deprecated GetProcessForPID on macOS 27.0.1. Used only to undo a target's self-activation after
/// macOS ignored both the public activation request and the AX frontmost attribute.
enum FrontProcess {
    typealias ProcessFor = @convention(c) (pid_t, UnsafeMutablePointer<ProcessSerialNumber>) -> OSStatus
    typealias SetFront = @convention(c) (UnsafeMutablePointer<ProcessSerialNumber>, UInt32, UInt32) -> Int32
    static let functions: (ProcessFor, SetFront)? = {
        guard let handle = dlopen(nil, RTLD_LAZY), let lookup = dlsym(handle, "GetProcessForPID"),
              let front = dlsym(handle, "_SLPSSetFrontProcessWithOptions") else { return nil }
        return (unsafeBitCast(lookup, to: ProcessFor.self), unsafeBitCast(front, to: SetFront.self))
    }()
    static func activate(_ pid: pid_t) -> Bool {
        guard let (lookup, front) = functions else { return false }
        var psn = ProcessSerialNumber()
        guard lookup(pid, &psn) == noErr else { return false }
        return front(&psn, 0, 0x200) == 0
    }
}

// MARK: - Accessibility helpers (no paired-read bookkeeping: the guard runs between requests)

private func deskCopy(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}
private func deskElement(_ element: AXUIElement, _ name: String) -> AXUIElement? {
    guard let value = deskCopy(element, name), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return unsafeBitCast(value, to: AXUIElement.self)
}
private func deskString(_ element: AXUIElement, _ name: String) -> String { deskCopy(element, name) as? String ?? "" }
private func deskBool(_ element: AXUIElement, _ name: String) -> Bool? { (deskCopy(element, name) as? NSNumber)?.boolValue }
private func deskFrame(_ element: AXUIElement) -> CGRect? {
    guard let position = deskCopy(element, kAXPositionAttribute), let size = deskCopy(element, kAXSizeAttribute),
          CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
    var point = CGPoint.zero, dimensions = CGSize.zero
    guard AXValueGetValue(unsafeBitCast(position, to: AXValue.self), .cgPoint, &point),
          AXValueGetValue(unsafeBitCast(size, to: AXValue.self), .cgSize, &dimensions) else { return nil }
    return CGRect(origin: point, size: dimensions)
}
@discardableResult private func deskSetOrigin(_ element: AXUIElement, _ origin: CGPoint) -> AXError {
    var point = origin
    guard let value = AXValueCreate(.cgPoint, &point) else { return .failure }
    return AXUIElementSetAttributeValue(element, kAXPositionAttribute as CFString, value)
}
@discardableResult private func deskSetSize(_ element: AXUIElement, _ size: CGSize) -> AXError {
    var dimensions = size
    guard let value = AXValueCreate(.cgSize, &dimensions) else { return .failure }
    return AXUIElementSetAttributeValue(element, kAXSizeAttribute as CFString, value)
}
private func near(_ a: CGRect, _ b: CGRect, _ tolerance: CGFloat = 2) -> Bool {
    abs(a.minX - b.minX) <= tolerance && abs(a.minY - b.minY) <= tolerance && abs(a.width - b.width) <= tolerance && abs(a.height - b.height) <= tolerance
}
private func agentDeskNotification(_ observer: AXObserver, _ element: AXUIElement, _ name: CFString, _ context: UnsafeMutableRawPointer?) {
    AgentDesk.shared.notification(element, name as String)
}

// MARK: - Agent Desk

/// A private virtual display for the agent's windows, its escape guard and its crash journal.
/// Main thread only. See docs/features/agent-desk.md for the failure contract.
final class AgentDesk {
    static let shared = AgentDesk()
    static let name = "Desktop Use Agent Desk"
    static let vendor: UInt32 = 0x1D5E, product: UInt32 = 0xA6D5
    static let graceSeconds: TimeInterval = 3

    struct ManagedWindow {
        let element: AXUIElement
        let windowId: CGWindowID
        /// Where the window was before the desk took it; nil when it opened on the desk itself.
        let original: CGRect?
        var placed: CGRect
        let placedAt: Date
        /// The session that moved it; nil for windows the guard caught (they belong to the target).
        let session: String?
        let reason: String
    }
    final class Target {
        let pid: pid_t
        let bundleId: String
        let name: String
        let launchedAt: Double?
        var sessions: Set<String> = []
        var observer: AXObserver?
        var observerError: Int32?
        var windows: [ManagedWindow] = []
        /// Windows deliberately left where they are, or that the user took off the desk.
        var ignored: Set<CGWindowID> = []
        var refused: Set<CGWindowID> = []
        init(_ app: NSRunningApplication) {
            pid = app.processIdentifier; bundleId = app.bundleIdentifier ?? ""; name = app.localizedName ?? bundleId
            launchedAt = app.launchDate?.timeIntervalSince1970
        }
    }

    private var display: AnyObject?
    private(set) var displayID: CGDirectDisplayID = 0
    private var requested: [String: Any] = [:]
    private var createdAt: Date?
    private var owners: Set<String> = []
    private var targets: [pid_t: Target] = [:]
    private var events: [String: [[String: Any]]] = [:]
    private var lastUserApp: NSRunningApplication?
    private var allowedActivations: [pid_t: Date] = [:]
    private var observers: [NSObjectProtocol] = []
    private var timer: Timer?
    private var signalSources: [DispatchSourceSignal] = []
    private var journalLock: Int32 = -1
    private var transitioning = false
    private var placements = 0
    private var pointerReported = false
    private var creationAttempts = 0
    private var creationSucceeded: Bool?
    private var lastCreationError: [String: Any]?
    private var lastRecovery: [String: Any]?
    private var lastDestroy: [String: Any]?
    private var placement: [String: Any] = [:]
    private weak var feedback: Feedback?

    // MARK: Journal

    /// One journal per worker socket, so an isolated test worker never restores the installed
    /// worker's windows (and vice versa).
    lazy var journalBase: String = {
        let arguments = CommandLine.arguments
        if let index = arguments.firstIndex(of: "--daemon"), arguments.count > index + 1 { return arguments[index + 1] }
        let directory = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Caches/desktop-use-mcp").path
        return directory + (arguments.contains("--stdio") ? "/stdio" : "/control.sock")
    }()
    var journalPath: String { journalBase + ".agent-desk.json" }
    /// WindowServer remembers each display identity; two fixed serials (installed vs. any other
    /// socket) keep that list from growing with every isolated test run.
    var serial: UInt32 { journalBase.hasSuffix("/desktop-use-mcp/control.sock") ? 1 : 2 }

    private func acquireJournalLock() -> Bool {
        if journalLock >= 0 { return true }
        let fd = open(journalBase + ".agent-desk.lock", O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { return false }
        guard flock(fd, LOCK_EX | LOCK_NB) == 0 else { close(fd); return false }
        journalLock = fd
        return true
    }
    private func releaseJournalLock() {
        guard journalLock >= 0 else { return }
        flock(journalLock, LOCK_UN); close(journalLock); journalLock = -1
    }
    private func journalEntries() -> [[String: Any]] {
        guard let data = FileManager.default.contents(atPath: journalPath),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [] }
        return object["entries"] as? [[String: Any]] ?? []
    }
    /// Written before every window move, so a crash between move and journal cannot happen.
    private func writeJournal() {
        let entries: [[String: Any]] = targets.values.flatMap { target in target.windows.map { window in
            var row: [String: Any] = ["pid": Int(target.pid), "bundleId": target.bundleId, "windowId": Int(window.windowId),
                "placed": rectJSON(window.placed), "reason": window.reason, "movedAt": window.placedAt.timeIntervalSince1970]
            if let launched = target.launchedAt { row["launchedAt"] = launched }
            if let original = window.original { row["original"] = rectJSON(original) }
            if let session = window.session { row["session"] = session }
            return row
        } }
        guard !entries.isEmpty else { try? FileManager.default.removeItem(atPath: journalPath); return }
        let document: [String: Any] = ["version": 1, "workerPid": Int(getpid()), "displayId": Int(displayID), "entries": entries]
        guard let data = try? JSONSerialization.data(withJSONObject: document, options: [.sortedKeys]) else { return }
        let temporary = journalPath + ".\(getpid()).tmp"
        guard FileManager.default.createFile(atPath: temporary, contents: data, attributes: [.posixPermissions: 0o600]) else { return }
        _ = rename(temporary, journalPath)
    }

    /// Restores windows a crashed worker left behind. Runs once the run loop is live.
    static func recoverAtLaunch() { DispatchQueue.main.async { AgentDesk.shared.recover(reason: "launch") } }
    func recover(reason: String) {
        guard display == nil, FileManager.default.fileExists(atPath: journalPath) else { return }
        let at = ISO8601DateFormatter().string(from: Date())
        guard acquireJournalLock() else { lastRecovery = ["reason": reason, "at": at, "skipped": "journal_locked_by_live_worker"]; return }
        defer { releaseJournalLock() }
        guard AXIsProcessTrusted() else { lastRecovery = ["reason": reason, "at": at, "pending": "accessibility_permission_required"]; return }
        var restored: [[String: Any]] = [], failed: [[String: Any]] = [], dropped = 0
        for entry in journalEntries() {
            let pid = pid_t(entry["pid"] as? Int ?? 0)
            guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated, app.bundleIdentifier ?? "" == entry["bundleId"] as? String ?? "",
                  (entry["launchedAt"] as? Double).map({ abs((app.launchDate?.timeIntervalSince1970 ?? 0) - $0) < 2 }) ?? true else { dropped += 1; continue }
            let windowId = CGWindowID(entry["windowId"] as? Int ?? 0)
            let placed = (entry["placed"] as? [String: Double]).map { CGRect(x: $0["x"] ?? 0, y: $0["y"] ?? 0, width: $0["width"] ?? 0, height: $0["height"] ?? 0) }
            let windows = appWindows(pid)
            let element = windows.first { windowId != 0 && self.windowID($0, pid: pid) == windowId }
                ?? { let sized = windows.filter { w in placed.map { p in deskFrame(w).map { abs($0.width - p.width) < 2 && abs($0.height - p.height) < 2 } ?? false } ?? false }; return sized.count == 1 ? sized[0] : nil }()
            guard let window = element else { failed.append(["pid": Int(pid), "windowId": Int(windowId), "code": "window_not_found"]); continue }
            let original = (entry["original"] as? [String: Double]).map { CGRect(x: $0["x"] ?? 0, y: $0["y"] ?? 0, width: $0["width"] ?? 0, height: $0["height"] ?? 0) }
            let destination = userFrame(original, size: deskFrame(window)?.size ?? placed?.size ?? .zero)
            let frame = apply(destination, to: window)
            let row: [String: Any] = ["pid": Int(pid), "windowId": Int(windowId), "frame": frame.map(rectJSON) ?? NSNull(), "original": rectJSON(destination)]
            if let frame = frame, near(frame, destination) { restored.append(row) }
            else { failed.append(row.merging(["code": "restore_mismatch"]) { _, new in new }) }
        }
        try? FileManager.default.removeItem(atPath: journalPath)
        lastRecovery = ["reason": reason, "at": at, "restored": restored, "failed": failed, "droppedExitedApps": dropped]
    }

    // MARK: Requests

    func handle(_ input: [String: Any], worker: Worker) throws -> [String: Any] {
        guard !transitioning else { try fail("agent_desk_busy", "The Agent Desk is being created or removed; call status again shortly.") }
        switch input["action"] as? String ?? "status" {
        case "status": return status()
        case "enable": return try enable(input, worker: worker)
        case "disable": return disable(input, worker: worker)
        case "move": return try move(input, worker: worker)
        case "release":
            try worker.requireAX()
            var pid: pid_t?
            if let identity = input["app"] as? String, !identity.isEmpty { pid = try worker.resolve(identity).processIdentifier }
            let rows = release(session: worker.sessionID, pid: pid, windowId: (input["windowId"] as? Int).map { CGWindowID($0) })
            return ["released": rows, "enabled": display != nil]
        default: try fail("invalid_input", "action must be enable, disable, status, move or release")
        }
    }
    func requireEnabled() throws {
        guard display != nil, !transitioning else { try fail("agent_desk_not_enabled", "The Agent Desk is not enabled. Call desktop_agent_desk with action enable first; nothing was launched or moved.") }
    }
    /// The agent itself asked for this activation (desktop_activate_app); the guard leaves it alone.
    func allowActivation(_ pid: pid_t) { allowedActivations[pid] = Date().addingTimeInterval(3) }
    /// Guard events for the session, attached to its next successful result (not to screenshots,
    /// whose MCP result carries only the image).
    func annotate(_ result: [String: Any], method: String?, session: String) -> [String: Any] {
        guard method != "screenshot", let pending = events[session], !pending.isEmpty else { return result }
        events[session] = nil
        var copy = result
        copy["agentDeskEvents"] = pending
        return copy
    }
    func sessionEnded(_ session: String) {
        // Another client's request can run inside enable's bounded waits; finish the transition first.
        if transitioning { later(0.3) { self.sessionEnded(session) }; return }
        guard display != nil || targets.values.contains(where: { $0.sessions.contains(session) }) else { events[session] = nil; return }
        _ = release(session: session, pid: nil, windowId: nil)
        owners.remove(session)
        events[session] = nil
        if display != nil, owners.isEmpty, targets.isEmpty { destroy(reason: "turn_ended") }
    }
    func targetStopped(_ pid: pid_t?) {
        if transitioning { later(0.3) { self.targetStopped(pid) }; return }
        guard let pid = pid, targets[pid] != nil else { return }
        _ = release(session: nil, pid: pid, windowId: nil)
    }

    private func status() -> [String: Any] {
        let api = VirtualDisplayAPI.availability()
        var capability: [String: Any] = ["available": api.available, "classes": api.classes, "missingSelectors": api.missingSelectors,
            "windowNumberLookup": AXWindowNumber.function != nil ? "private" : "frame-match",
            "frontProcessFallback": FrontProcess.functions != nil, "creationAttempts": creationAttempts,
            "creationSucceeded": creationSucceeded.map { $0 as Any } ?? NSNull()]
        if let error = lastCreationError { capability["lastCreationError"] = error }
        var row: [String: Any] = ["enabled": display != nil, "capability": capability, "journalPath": journalPath,
            "journalEntries": journalEntries().count, "virtualDisplaysOnline": onlineDisplays().filter { CGDisplayVendorNumber($0) == Self.vendor && CGDisplayModelNumber($0) == Self.product }.map { Int($0) }]
        if let recovery = lastRecovery { row["lastRecovery"] = recovery }
        if let destroyed = lastDestroy { row["lastDestroy"] = destroyed }
        if display != nil {
            row["display"] = displayJSON(); row["placement"] = placement; row["sessions"] = owners.count
            row["targets"] = targets.values.map(targetJSON)
            let pointer = CGEvent(source: nil)?.location ?? .zero
            row["pointerOnDesk"] = CGDisplayBounds(displayID).contains(pointer)
        }
        return row
    }
    private func displayJSON() -> [String: Any] {
        let bounds = CGDisplayBounds(displayID)
        let mode = CGDisplayCopyDisplayMode(displayID)
        let screen = NSScreen.screens.first { ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == displayID }
        return ["displayId": Int(displayID), "name": Self.name, "bounds": rectJSON(bounds), "pixelWidth": mode?.pixelWidth ?? 0,
            "pixelHeight": mode?.pixelHeight ?? 0, "scale": screen.map { Double($0.backingScaleFactor) } ?? (bounds.width > 0 ? Double(mode?.pixelWidth ?? 0) / bounds.width : 0),
            "online": onlineDisplays().contains(displayID), "inScreenList": screen != nil, "requested": requested,
            "createdAt": createdAt.map { ISO8601DateFormatter().string(from: $0) } ?? NSNull()]
    }
    private func targetJSON(_ target: Target) -> [String: Any] {
        ["pid": Int(target.pid), "bundleId": target.bundleId, "name": target.name, "observer": target.observer != nil,
         "observerError": target.observerError.map { $0 as Any } ?? NSNull(), "windows": target.windows.map { window in
            ["windowId": Int(window.windowId), "original": window.original.map(rectJSON) ?? NSNull(), "frame": deskFrame(window.element).map(rectJSON) ?? NSNull(),
             "reason": window.reason, "session": window.session == nil ? "target" : "session"] as [String: Any]
         }]
    }

    private func enable(_ input: [String: Any], worker: Worker) throws -> [String: Any] {
        try worker.requireAX()
        if worker.feedback.paused { try fail("operator_paused", "Computer use is paused; the Agent Desk was not created") }
        if display != nil {
            owners.insert(worker.sessionID)
            return status().merging(["created": false]) { _, new in new }
        }
        recover(reason: "enable")
        let width = min(max(input["width"] as? Int ?? 1920, 640), 3840)
        let height = min(max(input["height"] as? Int ?? 1080, 480), 2160)
        let hiDPI = input["hiDPI"] as? Bool ?? false
        guard acquireJournalLock() else { try fail("agent_desk_busy", "Another live worker holds this Agent Desk journal; nothing was created.") }
        transitioning = true
        defer { transitioning = false }
        let usersBefore = Dictionary(uniqueKeysWithValues: onlineDisplays().map { ($0, CGDisplayBounds($0)) })
        creationAttempts += 1
        let created: (AnyObject, CGDirectDisplayID)
        do {
            created = try VirtualDisplayAPI.create(name: Self.name, width: width, height: height, hiDPI: hiDPI, serial: serial,
                vendor: Self.vendor, product: Self.product) { [weak self] in self?.lost(reason: "terminated_by_system") }
        } catch let error as Failure {
            creationSucceeded = false
            lastCreationError = ["code": error.code, "message": error.message, "at": ISO8601DateFormatter().string(from: Date())]
            releaseJournalLock()
            throw error
        }
        display = created.0; displayID = created.1
        requested = ["width": width, "height": height, "hiDPI": hiDPI]
        let started = Date()
        let online = spin(3) { self.onlineDisplays().contains(created.1) && CGDisplayBounds(created.1).width > 0 }
        guard online else {
            display = nil; displayID = 0; creationSucceeded = false
            lastCreationError = ["code": "agent_desk_not_online", "message": "The display was created but never listed online", "at": ISO8601DateFormatter().string(from: Date())]
            releaseJournalLock()
            try fail("agent_desk_not_online", "macOS created the virtual display but never listed it online within 3 seconds; it was released.")
        }
        let onlineSeconds = Date().timeIntervalSince(started)
        place(users: usersBefore)
        _ = spin(2) { NSScreen.screens.contains { ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == created.1 } }
        let moved = usersBefore.filter { id, bounds in CGDisplayBounds(id) != bounds }.map { ["displayId": Int($0.key), "before": rectJSON($0.value), "after": rectJSON(CGDisplayBounds($0.key))] }
        placement["userDisplaysMoved"] = moved
        placement["onlineSeconds"] = onlineSeconds
        placement["sckListsDisplay"] = screenCaptureListsDisplay(created.1)
        createdAt = Date(); creationSucceeded = true; lastCreationError = nil; pointerReported = false
        owners.insert(worker.sessionID)
        feedback = worker.feedback
        worker.feedback.registerStop("agent-desk") { [weak self] in self?.shutdown(reason: "operator_stop") }
        if let front = NSWorkspace.shared.frontmostApplication, front.processIdentifier != getpid() { lastUserApp = front }
        startObserving()
        return status().merging(["created": true]) { _, new in new }
    }
    /// The far bottom-right corner of the user's displays. macOS snaps a non-adjacent origin to the
    /// nearest valid arrangement; on this Mac that is corner-only contact with one display.
    private func place(users: [CGDirectDisplayID: CGRect]) {
        let union = users.values.reduce(CGRect.null) { $0.union($1) }
        let requestedOrigin = CGPoint(x: union.maxX, y: union.maxY)
        var config: CGDisplayConfigRef?
        var code = CGBeginDisplayConfiguration(&config)
        if code == .success { code = CGConfigureDisplayOrigin(config, displayID, Int32(requestedOrigin.x), Int32(requestedOrigin.y)) }
        // App-only: the arrangement reverts when the worker exits, even after a crash.
        if code == .success { code = CGCompleteDisplayConfiguration(config, .forAppOnly) } else { CGCancelDisplayConfiguration(config) }
        var last = CGDisplayBounds(displayID), stableSince = Date()
        let started = Date()
        _ = spin(2) {
            let now = CGDisplayBounds(self.displayID)
            if now != last { last = now; stableSince = Date() }
            return Date().timeIntervalSince(started) > 0.3 && Date().timeIntervalSince(stableSince) > 0.3
        }
        let desk = CGDisplayBounds(displayID)
        placement = ["requestedOrigin": ["x": requestedOrigin.x, "y": requestedOrigin.y], "configureResult": Int(code.rawValue),
            "bounds": rectJSON(desk), "contact": contact(desk, users: Array(users.values))]
    }
    /// How the pointer could reach the desk: through a shared edge, or only through one corner point.
    private func contact(_ desk: CGRect, users: [CGRect]) -> [String: Any] {
        var edge: CGFloat = 0, corners = 0
        for user in users {
            if desk.minX == user.maxX || desk.maxX == user.minX { edge += max(0, min(desk.maxY, user.maxY) - max(desk.minY, user.minY)) }
            if desk.minY == user.maxY || desk.maxY == user.minY { edge += max(0, min(desk.maxX, user.maxX) - max(desk.minX, user.minX)) }
            for corner in [CGPoint(x: user.minX, y: user.minY), CGPoint(x: user.maxX, y: user.minY), CGPoint(x: user.minX, y: user.maxY), CGPoint(x: user.maxX, y: user.maxY)]
            where [CGPoint(x: desk.minX, y: desk.minY), CGPoint(x: desk.maxX, y: desk.minY), CGPoint(x: desk.minX, y: desk.maxY), CGPoint(x: desk.maxX, y: desk.maxY)].contains(corner) { corners += 1 }
        }
        let kind = edge > 0 ? "edge" : corners > 0 ? "corner" : "detached"
        return ["kind": kind, "sharedEdgePoints": Double(edge), "touchingCorners": corners,
                "pointer": kind == "edge" ? "The pointer can cross the shared edge onto the desk." : "The pointer reaches the desk only through one exact corner point; the desk never warps it."]
    }
    /// Asks ScreenCaptureKit only with an existing grant, so it never raises a permission prompt.
    private func screenCaptureListsDisplay(_ id: CGDirectDisplayID) -> Any {
        guard CGPreflightScreenCaptureAccess() else { return NSNull() }
        let box = CaptureFlag()
        Task.detached {
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
                box.set(content.displays.contains { $0.displayID == id })
            } catch { box.set(error: (error as NSError).localizedDescription) }
        }
        _ = spin(3) { box.done }
        if let error = box.error { placement["sckError"] = error }
        return box.value.map { $0 as Any } ?? NSNull()
    }

    private func disable(_ input: [String: Any], worker: Worker) -> [String: Any] {
        let force = input["force"] as? Bool == true
        let rows = release(session: force ? nil : worker.sessionID, pid: nil, windowId: nil)
        guard display != nil else { return ["destroyed": false, "enabled": false, "released": rows, "reason": "not_enabled"] }
        owners.remove(worker.sessionID)
        if force { owners.removeAll() }
        let remaining = owners.union(targets.values.flatMap(\.sessions))
        guard remaining.isEmpty else { return ["destroyed": false, "enabled": true, "released": rows, "remainingSessions": remaining.count] }
        destroy(reason: force ? "disable_forced" : "disable")
        return ["destroyed": true, "enabled": false, "released": rows, "lastDestroy": lastDestroy ?? [:]]
    }

    private func move(_ input: [String: Any], worker: Worker) throws -> [String: Any] {
        try worker.requireAX()
        try requireEnabled()
        let app = try worker.resolve(string(input, "app"))
        guard app.processIdentifier != getpid() else { try fail("invalid_target", "The worker's own windows cannot be moved to the Agent Desk") }
        try worker.feedback.begin(app: app.localizedName ?? "App", operation: "agent_desk", session: worker.sessionID, pid: app.processIdentifier)
        defer { worker.feedback.finish() }
        let isNew = targets[app.processIdentifier] == nil
        let target = targets[app.processIdentifier] ?? Target(app)
        let windows = appWindows(target.pid)
        var selected = windows
        if let requestedId = input["windowId"] as? Int {
            selected = windows.filter { windowID($0, pid: target.pid) == CGWindowID(requestedId) }
            guard !selected.isEmpty else { try fail("wrong_window", "Window \(requestedId) does not belong to \(target.name); choose a windowId from desktop_observe") }
            for other in windows where !selected.contains(where: { CFEqual($0, other) }) { if let id = windowID(other, pid: target.pid) { target.ignored.insert(id) } }
        }
        guard !selected.isEmpty else { try fail("window_not_found", "\(target.name) has no window to move to the Agent Desk") }
        target.sessions.insert(worker.sessionID)
        targets[target.pid] = target
        let rows = selected.map { take($0, target: target, session: worker.sessionID, reason: "move") }
        if !rows.contains(where: { $0["status"] as? String == "moved" || $0["status"] as? String == "already_on_desk" }) {
            if isNew { targets.removeValue(forKey: target.pid) } else { target.sessions.remove(worker.sessionID) }
            let first = rows.first ?? [:]
            try fail(first["code"] as? String ?? "window_move_refused", (first["message"] as? String ?? "No window could be moved") + "; nothing remains on the Agent Desk for this request.")
        }
        installObserver(target)
        startTimer()
        return ["moved": rows, "display": displayJSON(), "guarded": true]
    }
    /// After start_app with onAgentDesk: guard the launched app and wait briefly for its first window.
    func adoptLaunched(_ app: NSRunningApplication, worker: Worker) -> [String: Any] {
        let target = targets[app.processIdentifier] ?? Target(app)
        target.sessions.insert(worker.sessionID)
        targets[target.pid] = target
        startTimer()
        let started = Date()
        _ = spin(5) {
            self.installObserver(target)
            self.sweep(target, reason: "launch", session: worker.sessionID)
            return !target.windows.isEmpty
        }
        return ["guarded": true, "observer": target.observer != nil, "waitedSeconds": Date().timeIntervalSince(started),
                "windows": targetJSON(target)["windows"] ?? [], "pending": target.windows.isEmpty]
    }

    // MARK: Moving windows

    private func take(_ window: AXUIElement, target: Target, session: String?, reason: String, source: String = "request") -> [String: Any] {
        AXUIElementSetMessagingTimeout(window, 1)
        let id = windowID(window, pid: target.pid) ?? 0
        func refuse(_ code: String, _ message: String) -> [String: Any] {
            if id != 0 { target.refused.insert(id) }
            return ["windowId": Int(id), "status": "refused", "code": code, "message": message]
        }
        guard let frame = deskFrame(window) else { return refuse("window_frame_unavailable", "The window reports no frame") }
        if let existing = target.windows.first(where: { CFEqual($0.element, window) }) { return ["windowId": Int(existing.windowId), "status": "already_on_desk", "frame": rectJSON(frame)] }
        if deskBool(window, "AXFullScreen") == true { return refuse("window_fullscreen", "The window is in full screen on its own Space; it was left there") }
        if deskBool(window, kAXMinimizedAttribute) == true { return refuse("window_minimized", "The window is minimized; it was not unminimized or moved") }
        var settable: DarwinBoolean = false
        guard AXUIElementIsAttributeSettable(window, kAXPositionAttribute as CFString, &settable) == .success, settable.boolValue else {
            return refuse("window_not_movable", "The window does not allow its position to be set")
        }
        let onDesk = onDesk(frame)
        let slot = onDesk ? frame : nextSlot(frame.size)
        target.windows.append(ManagedWindow(element: window, windowId: id, original: onDesk ? nil : frame, placed: slot, placedAt: Date(), session: session, reason: reason))
        writeJournal()
        if let observer = target.observer {
            for name in [kAXWindowMovedNotification, kAXUIElementDestroyedNotification] { _ = AXObserverAddNotification(observer, window, name as CFString, nil) }
        }
        if onDesk { return ["windowId": Int(id), "status": "already_on_desk", "frame": rectJSON(frame)] }
        let after = apply(slot, to: window, originOnly: slot.size == frame.size)
        guard let placed = after, self.onDesk(placed) else {
            apply(frame, to: window) // put it back where it was
            target.windows.removeAll { CFEqual($0.element, window) }
            writeJournal()
            return refuse("window_move_refused", "The app did not let the window move to the Agent Desk; it was put back")
        }
        if let index = target.windows.firstIndex(where: { CFEqual($0.element, window) }) { target.windows[index].placed = placed }
        writeJournal()
        return ["windowId": Int(id), "status": "moved", "original": rectJSON(frame), "frame": rectJSON(placed), "source": source]
    }
    /// Sets origin (and size when it differs), then the origin again: AppKit may constrain the
    /// origin while the window is still the old size or on the old display.
    @discardableResult private func apply(_ frame: CGRect, to window: AXUIElement, originOnly: Bool = false) -> CGRect? {
        deskSetOrigin(window, frame.origin)
        if !originOnly { deskSetSize(window, frame.size); deskSetOrigin(window, frame.origin) }
        return deskFrame(window)
    }
    private func restore(_ window: ManagedWindow) -> [String: Any] {
        let current = deskFrame(window.element)
        guard current != nil else { return ["windowId": Int(window.windowId), "restored": false, "code": "window_closed"] }
        let destination = userFrame(window.original, size: current?.size ?? window.placed.size)
        let frame = apply(destination, to: window.element)
        let ok = frame.map { near($0, destination) } ?? false
        var row: [String: Any] = ["windowId": Int(window.windowId), "restored": ok, "frame": frame.map(rectJSON) ?? NSNull(), "original": rectJSON(destination)]
        if !ok { row["code"] = "restore_mismatch" }
        return row
    }
    /// The original frame when it is still on a user display; otherwise a visible spot on the main one.
    private func userFrame(_ original: CGRect?, size: CGSize) -> CGRect {
        let users = onlineDisplays().filter { $0 != displayID && !(CGDisplayVendorNumber($0) == Self.vendor && CGDisplayModelNumber($0) == Self.product) }
        if let original = original, users.contains(where: { CGDisplayBounds($0).contains(CGPoint(x: original.midX, y: original.midY)) }) { return original }
        let main = CGDisplayBounds(CGMainDisplayID())
        return CGRect(x: main.minX + 80, y: main.minY + 80, width: min(size.width, main.width - 160), height: min(size.height, main.height - 160))
    }
    private func nextSlot(_ size: CGSize) -> CGRect {
        let desk = CGDisplayBounds(displayID)
        let step = CGFloat(placements % 8) * 28
        placements += 1
        return CGRect(x: desk.minX + 40 + step, y: desk.minY + 60 + step, width: min(size.width, desk.width - 80), height: min(size.height, desk.height - 100))
    }
    private func onDesk(_ frame: CGRect) -> Bool { displayID != 0 && CGDisplayBounds(displayID).contains(CGPoint(x: frame.midX, y: frame.midY)) }
    private func release(session: String?, pid: pid_t?, windowId: CGWindowID?) -> [[String: Any]] {
        var rows: [[String: Any]] = []
        for target in Array(targets.values) where pid == nil || target.pid == pid {
            if let windowId = windowId {
                let selected = target.windows.filter { $0.windowId == windowId && (session == nil || $0.session == session || ($0.session == nil && target.sessions.contains(session!))) }
                rows += selected.map(restore)
                target.windows.removeAll { $0.windowId == windowId }
                target.ignored.insert(windowId)
                continue
            }
            if let session = session { target.sessions.remove(session) } else { target.sessions.removeAll() }
            let removing = target.sessions.isEmpty
            let selected = target.windows.filter { removing || ($0.session != nil && $0.session == session) }
            rows += selected.map(restore)
            target.windows.removeAll { window in selected.contains { CFEqual($0.element, window.element) } }
            if removing { stopObserving(target); targets.removeValue(forKey: target.pid) }
        }
        writeJournal()
        if targets.isEmpty, display == nil { stopTimer() }
        return rows
    }

    // MARK: Escape guard

    private func appWindows(_ pid: pid_t) -> [AXUIElement] {
        let root = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(root, 1)
        var result: [AXUIElement] = []
        func add(_ window: AXUIElement?) {
            guard let window = window, !result.contains(where: { CFEqual($0, window) }), deskString(window, kAXRoleAttribute) == kAXWindowRole,
                  !(deskCopy(window, kAXChildrenAttribute) as? [AXUIElement] ?? []).contains(where: { deskString($0, kAXTitleAttribute) == "WindowSharingSessionButton" || deskString($0, kAXIdentifierAttribute) == "WindowSharingSessionButton" }) else { return }
            result.append(window)
        }
        add(deskElement(root, kAXMainWindowAttribute)); add(deskElement(root, kAXFocusedWindowAttribute))
        for window in deskCopy(root, kAXWindowsAttribute) as? [AXUIElement] ?? [] { add(window) }
        return result
    }
    func windowID(_ element: AXUIElement, pid: pid_t) -> CGWindowID? {
        if let function = AXWindowNumber.function {
            var id: CGWindowID = 0
            if function(element, &id) == .success, id != 0 { return id }
        }
        guard let frame = deskFrame(element) else { return nil }
        let rows = (CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []).filter { row in
            guard (row[kCGWindowOwnerPID as String] as? Int) == Int(pid), (row[kCGWindowLayer as String] as? Int) == 0,
                  let bounds = (row[kCGWindowBounds as String] as? [String: Any]).flatMap({ CGRect(dictionaryRepresentation: $0 as CFDictionary) }) else { return false }
            return near(bounds, frame)
        }
        return rows.count == 1 ? (rows[0][kCGWindowNumber as String] as? Int).map { CGWindowID($0) } : nil
    }
    private func installObserver(_ target: Target) {
        guard target.observer == nil else { return }
        var created: AXObserver?
        guard AXObserverCreate(target.pid, agentDeskNotification, &created) == .success, let observer = created else { return }
        let root = AXUIElementCreateApplication(target.pid)
        let code = AXObserverAddNotification(observer, root, kAXWindowCreatedNotification as CFString, nil)
        target.observerError = code == .success ? nil : code.rawValue
        // Not yet registrable while the app is still launching: the sweep retries.
        guard code == .success else { return }
        for name in [kAXSheetCreatedNotification, kAXDrawerCreatedNotification] { _ = AXObserverAddNotification(observer, root, name as CFString, nil) }
        for window in target.windows { for name in [kAXWindowMovedNotification, kAXUIElementDestroyedNotification] { _ = AXObserverAddNotification(observer, window.element, name as CFString, nil) } }
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes)
        target.observer = observer
    }
    private func stopObserving(_ target: Target) {
        if let observer = target.observer { CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes) }
        target.observer = nil
    }
    func notification(_ element: AXUIElement, _ name: String) {
        guard display != nil, !transitioning else { return }
        var pid: pid_t = 0
        guard AXUIElementGetPid(element, &pid) == .success, let target = targets[pid] else { return }
        switch name {
        case kAXWindowCreatedNotification: guardWindow(element, target: target, source: "observer")
        case kAXWindowMovedNotification: check(target)
        case kAXUIElementDestroyedNotification:
            let before = target.windows.count
            target.windows.removeAll { CFEqual($0.element, element) }
            if target.windows.count != before { writeJournal() }
        default: break // sheets and drawers stay attached to their parent window on the desk
        }
    }
    private func guardWindow(_ window: AXUIElement, target: Target, source: String) {
        guard deskString(window, kAXRoleAttribute) == kAXWindowRole, !target.windows.contains(where: { CFEqual($0.element, window) }) else { return }
        let id = windowID(window, pid: target.pid) ?? 0
        guard id == 0 || (!target.ignored.contains(id) && !target.refused.contains(id)) else { return }
        let row = take(window, target: target, session: nil, reason: "guard", source: source)
        if row["status"] as? String == "moved" { event(target, "window_guarded", row) }
        else if row["status"] as? String == "refused" { event(target, "window_not_moved", row) }
    }
    private func sweep(_ target: Target, reason: String = "guard", session: String? = nil) {
        for window in appWindows(target.pid) where !target.windows.contains(where: { CFEqual($0.element, window) }) {
            let id = windowID(window, pid: target.pid) ?? 0
            guard id == 0 || (!target.ignored.contains(id) && !target.refused.contains(id)) else { continue }
            if reason == "launch" { _ = take(window, target: target, session: nil, reason: "launch", source: "launch") }
            else { guardWindow(window, target: target, source: "sweep") }
        }
    }
    /// Managed windows that left the desk: an app re-centering right after placement is undone;
    /// later moves are treated as the user's choice and reported.
    private func check(_ target: Target) {
        var changed = false
        for (index, window) in target.windows.enumerated().reversed() {
            guard let frame = deskFrame(window.element) else { target.windows.remove(at: index); changed = true; continue }
            guard !onDesk(frame) else { continue }
            if Date().timeIntervalSince(window.placedAt) < Self.graceSeconds { apply(window.placed, to: window.element, originOnly: true); continue }
            target.windows.remove(at: index); target.ignored.insert(window.windowId); changed = true
            event(target, "window_left_agent_desk", ["windowId": Int(window.windowId), "frame": rectJSON(frame)])
        }
        if changed { writeJournal() }
    }
    @objc private func tick() {
        guard display != nil, !transitioning else { return }
        guard onlineDisplays().contains(displayID) else { lost(reason: "display_disappeared"); return }
        for target in Array(targets.values) {
            guard let app = NSRunningApplication(processIdentifier: target.pid), !app.isTerminated else {
                stopObserving(target); targets.removeValue(forKey: target.pid); writeJournal()
                event(target, "target_exited", [:]); continue
            }
            installObserver(target)
            check(target)
            sweep(target)
        }
        let pointer = CGEvent(source: nil)?.location ?? .zero
        let inside = CGDisplayBounds(displayID).contains(pointer)
        if inside, !pointerReported { broadcast("pointer_on_agent_desk", ["x": pointer.x, "y": pointer.y]) }
        pointerReported = inside
    }
    private func activated(_ app: NSRunningApplication) {
        let pid = app.processIdentifier
        guard display != nil, let target = targets[pid] else {
            if pid != getpid() { lastUserApp = app }
            return
        }
        if let until = allowedActivations[pid], until > Date() { event(target, "target_activated", ["by": "agent"]); return }
        let userInput: [CGEventType] = [.leftMouseDown, .rightMouseDown, .otherMouseDown, .flagsChanged]
        if userInput.contains(where: { CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: $0) < 0.6 }) {
            event(target, "target_activated_by_user", [:]); return
        }
        guard let previous = lastUserApp, !previous.isTerminated, targets[previous.processIdentifier] == nil else {
            event(target, "target_self_activated", ["restored": false, "reason": "no_previous_app"]); return
        }
        let root = AXUIElementCreateApplication(previous.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 1)
        let window = deskElement(root, kAXFocusedWindowAttribute) ?? deskElement(root, kAXMainWindowAttribute)
        var method = "activate"
        previous.activate(options: [])
        // Asynchronous follow-up: never spin the run loop inside a workspace notification.
        func verify(_ attempt: Int) {
            let front = NSWorkspace.shared.frontmostApplication?.processIdentifier == previous.processIdentifier
            if !front, attempt < 2 {
                if attempt == 0 {
                    method = "accessibility_frontmost"
                    _ = AXUIElementSetAttributeValue(root, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
                } else if FrontProcess.activate(previous.processIdentifier) { method = "skylight_front_process" }
                later(0.25) { verify(attempt + 1) }
                return
            }
            var keyRestored: Any = NSNull()
            if front, let window = window {
                if let focused = deskElement(root, kAXFocusedWindowAttribute), CFEqual(focused, window) { keyRestored = true }
                else { _ = AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue); keyRestored = deskElement(root, kAXFocusedWindowAttribute).map { CFEqual($0, window) } ?? false }
            }
            event(target, "target_self_activated", ["restored": front, "restoredPid": Int(previous.processIdentifier),
                "restoredBundleId": previous.bundleIdentifier ?? "", "method": method, "keyWindowRestored": keyRestored])
        }
        later(0.25) { verify(0) }
    }
    private func later(_ seconds: TimeInterval, _ body: @escaping () -> Void) {
        RunLoop.main.add(Timer(timeInterval: seconds, repeats: false) { _ in body() }, forMode: .common)
    }
    private func event(_ target: Target, _ type: String, _ fields: [String: Any]) {
        var row = fields
        row["type"] = type; row["pid"] = Int(target.pid); row["bundleId"] = target.bundleId; row["at"] = ISO8601DateFormatter().string(from: Date())
        for session in target.sessions { events[session, default: []].append(row); events[session] = Array(events[session]!.suffix(50)) }
    }
    private func broadcast(_ type: String, _ fields: [String: Any]) {
        var row = fields
        row["type"] = type; row["at"] = ISO8601DateFormatter().string(from: Date())
        for session in owners.union(targets.values.flatMap(\.sessions)) { events[session, default: []].append(row); events[session] = Array(events[session]!.suffix(50)) }
    }

    // MARK: Lifecycle

    private func startObserving() {
        let workspace = NSWorkspace.shared.notificationCenter
        observers.append(workspace.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { [weak self] note in
            if let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication { self?.activated(app) }
        })
        observers.append(NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in
            guard let self = self, self.display != nil, !self.transitioning else { return }
            if !self.onlineDisplays().contains(self.displayID) { self.lost(reason: "display_disappeared") }
        })
        observers.append(NotificationCenter.default.addObserver(forName: NSApplication.willTerminateNotification, object: nil, queue: .main) { [weak self] _ in
            self?.shutdown(reason: "worker_exit")
        })
        for number in [SIGTERM, SIGINT, SIGHUP] {
            signal(number, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: number, queue: .global())
            source.setEventHandler {
                // A stuck main thread must not make the worker unkillable.
                DispatchQueue.global().asyncAfter(deadline: .now() + 2) { signal(number, SIG_DFL); kill(getpid(), number) }
                DispatchQueue.main.async { AgentDesk.shared.shutdown(reason: "signal_\(number)"); signal(number, SIG_DFL); kill(getpid(), number) }
            }
            source.resume()
            signalSources.append(source)
        }
        startTimer()
    }
    private func startTimer() {
        guard timer == nil else { return }
        let timer = Timer(timeInterval: 0.2, repeats: true) { [weak self] _ in self?.tick() }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }
    private func stopTimer() { timer?.invalidate(); timer = nil }
    /// Operator Stop/Pause, worker exit and signals: every window goes back, then the display goes.
    func shutdown(reason: String) {
        if transitioning { later(0.3) { self.shutdown(reason: reason) }; return }
        guard display != nil || !targets.isEmpty else { return }
        if display == nil { _ = release(session: nil, pid: nil, windowId: nil); return }
        destroy(reason: reason)
    }
    private func destroy(reason: String) {
        guard display != nil else { return }
        _ = release(session: nil, pid: nil, windowId: nil)
        transitioning = true
        defer { transitioning = false }
        stopTimer()
        for observer in observers { NSWorkspace.shared.notificationCenter.removeObserver(observer); NotificationCenter.default.removeObserver(observer) }
        observers.removeAll()
        for source in signalSources { source.cancel() }
        signalSources.removeAll()
        for number in [SIGTERM, SIGINT, SIGHUP] { signal(number, SIG_DFL) }
        let id = displayID
        display = nil
        let gone = spin(reason.hasPrefix("signal") || reason == "worker_exit" ? 1 : 3) { !self.onlineDisplays().contains(id) }
        lastDestroy = ["reason": reason, "at": ISO8601DateFormatter().string(from: Date()), "displayId": Int(id), "removedFromOnlineList": gone]
        displayID = 0; createdAt = nil; owners.removeAll(); placement = [:]
        try? FileManager.default.removeItem(atPath: journalPath)
        releaseJournalLock()
        let feedback = self.feedback
        DispatchQueue.main.async { feedback?.unregisterStop("agent-desk") }
    }
    /// The display vanished without us (system termination): put managed windows back.
    private func lost(reason: String) {
        guard display != nil, !transitioning else { return }
        broadcast("agent_desk_lost", ["reason": reason])
        destroy(reason: reason)
    }

    // MARK: Utilities

    private func onlineDisplays() -> [CGDirectDisplayID] {
        var count: UInt32 = 0
        guard CGGetOnlineDisplayList(0, nil, &count) == .success, count > 0 else { return [] }
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
        guard CGGetOnlineDisplayList(count, &ids, &count) == .success else { return [] }
        return Array(ids.prefix(Int(count)))
    }
    @discardableResult private func spin(_ seconds: TimeInterval, until done: () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(seconds)
        while Date() < deadline {
            if done() { return true }
            RunLoop.current.run(until: Date().addingTimeInterval(0.02))
        }
        return done()
    }
}

/// ScreenCaptureKit's answer about the desk display, or why it gave none.
final class CaptureFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: Bool?
    private var failure: String?
    func set(_ next: Bool) { lock.lock(); stored = next; lock.unlock() }
    func set(error: String) { lock.lock(); failure = error; lock.unlock() }
    var value: Bool? { lock.lock(); defer { lock.unlock() }; return stored }
    var error: String? { lock.lock(); defer { lock.unlock() }; return failure }
    var done: Bool { value != nil || error != nil }
}
