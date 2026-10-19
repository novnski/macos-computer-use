import AppKit
import ApplicationServices
import CryptoKit

/// Short-lived AX notification coverage for a paired read. Apps differ in which notifications
/// they implement, so before/after tree and window comparisons remain mandatory too.
final class UIChanges {
    private static var active: [pid_t: UIChanges] = [:]
    private let pid: pid_t
    private var observer: AXObserver?
    private var registrations: [(AXUIElement, String)] = []
    private var seen = Set<CFHashCode>()
    private(set) var generation = 0
    private(set) var readFailures = 0
    /// Reads of elements destroyed during the read (a control the action replaced): those elements
    /// are left out, not counted as failures (smoke-2 5649b5ef).
    private(set) var vanished = 0
    private(set) var readFailureKinds: [String: Int] = [:]
    /// Generic failures (-25200) of single reads: counted as the attribute being absent.
    private(set) var toleratedKinds: [String: Int] = [:]
    /// What notified during the read (bounded), to tell volatile values from real changes.
    fileprivate(set) var events: [(name: String, element: AXUIElement)] = []
    /// Roles whose values change on their own (status text, progress, busy and level indicators):
    /// a paired read may differ in these values only (docs/features/tool-loop.md, section 11q).
    static let volatileRoles: Set<String> = [kAXStaticTextRole, kAXProgressIndicatorRole, kAXBusyIndicatorRole, kAXLevelIndicatorRole,
                                             kAXValueIndicatorRole, kAXRelevanceIndicatorRole]
    private var dropped = false
    /// One entry per element and notification name (bounded).
    fileprivate func record(_ name: String, _ element: AXUIElement) {
        guard !events.contains(where: { $0.name == name && CFEqual($0.element, element) }) else { return }
        if events.count < 256 { events.append((name, element)) } else { dropped = true }
    }
    /// Every notification so far was a value change of an element with a volatile role.
    var onlyVolatileValues: Bool {
        !dropped && events.allSatisfy { event in
            event.name == kAXValueChangedNotification && UIChanges.volatileRoles.contains(textAttribute(event.element, kAXRoleAttribute))
        }
    }
    var registrationCount: Int { registrations.count }
    /// Waits until no notification arrived for `quiet` seconds, `atMost` seconds in all, and at
    /// least `atLeast` seconds (apps post no notification for some changes).
    func waitForQuiet(_ quiet: TimeInterval, atMost limit: TimeInterval, atLeast minimum: TimeInterval = 0) {
        let start = Date()
        let end = start.addingTimeInterval(limit)
        var last = generation
        var since = start
        // Requests run on the main thread, where notifications are delivered: spin, never sleep.
        while Date() < end {
            RunLoop.current.run(until: Date().addingTimeInterval(0.05))
            if generation != last { last = generation; since = Date() }
            else if Date().timeIntervalSince(since) >= quiet, Date().timeIntervalSince(start) >= minimum { return }
        }
    }
    /// A window was created during the read: something is opening.
    var windowsChanging: Bool { events.contains { $0.name == kAXWindowCreatedNotification } }
    /// A clean count for another attempt: what notified before it does not belong to it.
    func reset() {
        generation = 0
        events = []
        dropped = false
        readFailures = 0
        vanished = 0
        readFailureKinds = [:]
        toleratedKinds = [:]
    }

    init(pid: pid_t) throws {
        self.pid = pid
        var value: AXObserver?
        let code = AXObserverCreate(pid, { _, element, name, context in
            guard let context = context else { return }
            let changes = Unmanaged<UIChanges>.fromOpaque(context).takeUnretainedValue()
            changes.generation += 1
            changes.record(name as String, element)
        }, &value)
        guard code == .success, let value = value else {
            try fail("observation_monitor_unavailable", "Cannot monitor accessibility changes during capture (AX \(code.rawValue)); no paired observation was returned.")
        }
        observer = value
        Self.active[pid] = self
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(value), .commonModes)
    }
    static func validateRead(_ code: AXError, element: AXUIElement, operation: String) {
        guard !active.isEmpty, [.cannotComplete, .invalidUIElement, .apiDisabled, .failure].contains(code) else { return }
        // AppKit returns generic failure for an absent optional AXDescription (verified on the
        // fixture), and particular elements of Preview, TextEdit, Safari, Notes, Xcode and Finder fail
        // AXValue, AXActions, AXSubrole or AXTitle the same way on every read (MacArena run,
        // docs/features/tool-loop.md, section 5). A generic failure reads as the attribute being
        // absent; the before/after comparison still refuses a read that changed. An element destroyed
        // during the read (Obsidian replaced the button it clicked; smoke-2 5649b5ef) is left out of
        // the read, and the comparison retries until both reads agree; a window that is gone fails
        // its capture. Transport errors (app busy) and a disabled API remain fatal.
        if code == .failure, operation == kAXDescriptionAttribute { return }
        var pid: pid_t = 0
        if AXUIElementGetPid(element, &pid) == .success, let monitor = active[pid] {
            if code == .failure { monitor.toleratedKinds["\(operation):\(code.rawValue)", default: 0] += 1; return }
            if code == .invalidUIElement { monitor.vanished += 1; return }
            monitor.readFailures += 1
            monitor.readFailureKinds["\(operation):\(code.rawValue)", default: 0] += 1
        }
    }
    func watch(_ element: AXUIElement, role: String) {
        guard seen.insert(CFHash(element)).inserted, let observer = observer else { return }
        var names = [kAXValueChangedNotification, kAXSelectedTextChangedNotification,
            kAXTitleChangedNotification, kAXUIElementDestroyedNotification]
        if role == kAXApplicationRole {
            names = [kAXMainWindowChangedNotification, kAXFocusedWindowChangedNotification,
                kAXFocusedUIElementChangedNotification, kAXWindowCreatedNotification, kAXLayoutChangedNotification]
        } else if role == kAXWindowRole {
            names += [kAXWindowMovedNotification, kAXWindowResizedNotification, kAXLayoutChangedNotification]
        }
        // Each registration is an Accessibility message too: bounded like a read (worker-health.md).
        let budget = AXReadBudget.current
        for name in names {
            let add = { AXObserverAddNotification(observer, element, name as CFString, Unmanaged.passUnretained(self).toOpaque()) }
            guard let code = budget.map({ $0.perform(element, add) }) ?? add() else { return }
            if code == .success {
                registrations.append((element, name))
            } else if code == .cannotComplete { return }
        }
    }
    func stop() {
        guard let observer = observer else { return }
        // Releasing AXObserver removes its notification source; avoid one synchronous IPC call
        // per registration while cleaning up a stalled or terminated application.
        CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes)
        self.observer = nil; registrations.removeAll()
        if Self.active[pid] === self { Self.active.removeValue(forKey: pid) }
    }
}

extension Worker {
    /// A window opened or closed between the reads, or a sheet's own elements differ between them
    /// (a sheet or open panel still opening or filling in). A stable sheet, or a change elsewhere
    /// (a title, a list beside the sheet), does not count.
    static func windowsChanging(_ before: [String: Any], _ after: [String: Any]) -> Bool {
        let ids = { (state: [String: Any]) in Set((state["windows"] as? [[String: Any]] ?? []).compactMap { $0["windowId"] as? Int }) }
        return ids(before) != ids(after) || sheetChanging(before, after)
    }
    static func sheetChanging(_ before: [String: Any], _ after: [String: Any]) -> Bool {
        let hasSheet = { (state: [String: Any]) in (state["elements"] as? [[String: Any]] ?? []).contains { ($0["role"] as? String) == kAXSheetRole } }
        guard hasSheet(before) || hasSheet(after) else { return false }
        func rows(_ state: [String: Any]) -> [String: [String: Any]] {
            Dictionary((state["elements"] as? [[String: Any]] ?? []).compactMap { row in (row["elementId"] as? String).map { ($0, row) } }) { first, _ in first }
        }
        let earlier = rows(before), later = rows(after)
        func underSheet(_ id: String, _ table: [String: [String: Any]]) -> Bool {
            var current: String? = id
            for _ in 0..<40 {
                guard let key = current, let row = table[key] else { return false }
                if row["role"] as? String == kAXSheetRole { return true }
                current = row["parent"] as? String
            }
            return false
        }
        func data(_ row: [String: Any]?) -> Data? { row.flatMap { SafeJSON.data($0) } }
        for id in Set(earlier.keys).union(later.keys) where data(earlier[id]) != data(later[id]) {
            if underSheet(id, later) || underSheet(id, earlier) { return true }
        }
        return false
    }
    /// Which parts of two reads differ, by key and role only (no titles, values or other app
    /// content), so an observation_changed failure says what moved.
    static func stateDifference(_ before: [String: Any], _ after: [String: Any]) -> [String: Any] {
        func same(_ a: Any?, _ b: Any?) -> Bool {
            guard let a = a, let b = b else { return a == nil && b == nil }
            let wrap = { (value: Any) in SafeJSON.data(["v": value]) ?? Data() }
            return wrap(a) == wrap(b)
        }
        func keys(_ a: [String: Any], _ b: [String: Any]) -> [String] { Set(a.keys).union(b.keys).filter { !same(a[$0], b[$0]) }.sorted() }
        var result: [String: Any] = [:]
        if let a = before["app"] as? [String: Any], let b = after["app"] as? [String: Any], !keys(a, b).isEmpty { result["app"] = keys(a, b) }
        for part in ["windows", "elements"] {
            let a = before[part] as? [[String: Any]] ?? [], b = after[part] as? [[String: Any]] ?? []
            guard !same(a, b) else { continue }
            var rows: [[String: Any]] = []
            for index in 0..<max(a.count, b.count) where rows.count < 5 {
                let x = index < a.count ? a[index] : [:], y = index < b.count ? b[index] : [:]
                let changed = keys(x, y)
                if !changed.isEmpty { rows.append(["index": index, "role": (y["role"] ?? x["role"]) ?? NSNull(), "keys": changed]) }
            }
            result[part] = ["before": a.count, "after": b.count, "first": rows]
        }
        return result
    }
    /// A single validated read, not an atomic OS snapshot: the app is never suspended. Reject
    /// detected changes instead of returning mismatched text, pixels or coordinate transforms.
    /// With `frame`, the full-density capture goes to the caller (OCR) instead of being encoded,
    /// returned and retained for macos_zoom.
    func observeWithScreenshot(_ input: [String: Any], frame deliver: ((CapturedFrame) -> Void)? = nil) throws -> [String: Any] {
        try requireAX()
        let imageOptions = try ImageOutputOptions(input["image"])
        guard CGPreflightScreenCaptureAccess() else {
            try fail("screen_recording_permission_required", "Screen Recording permission is required for a paired state and screenshot.")
        }
        let app = try resolve(string(input, "app"))
        try CapturePrivacy.refuseExcluded(app)
        // One read budget for the window choice and both tree reads (worker-health.md, item 5).
        return try AXReadBudget.run(seconds: 9) { _ in try withActionLock {
            try feedback.begin(app: app.localizedName ?? "App", operation: "capturing state", session: sessionID, pid: app.processIdentifier)
            defer { feedback.finish() }
            var accepted = false
            defer { if !accepted { snapshots = snapshots.filter { $0.value.pid != app.processIdentifier } } }
            let inputRead = interventions.begin(app, owner: sessionID)
            guard inputRead.target.available else {
                if InterventionMonitor.quitting(app.processIdentifier) { try InterventionMonitor.terminated(app.processIdentifier) }
                try fail("intervention_monitor_unavailable", "App input cannot be monitored, so a paired state and image cannot be validated.")
            }
            var windows = windowInfo(app.processIdentifier)
            let requested = input["windowId"] as? Int
            // No window asked for and none yet: the app is launching or between windows (Obsidian's
            // vault picker closing, a Keynote document opening; round 2, 57d79cb5 and 00b5dad9;
            // docs/features/tool-loop.md, section 11x). Wait briefly for one.
            if requested == nil, !windows.contains(where: { $0["onScreen"] as? Bool == true }) { windows = awaitWindow(app.processIdentifier) }
            if requested == nil { windows = windows.filter { $0["onScreen"] as? Bool == true } }
            let name = app.localizedName ?? "The app"
            // As macos_screenshot: the focused, else the main window, else the frontmost.
            guard let selected = requested ?? (try? defaultWindow(app.processIdentifier, windows))?.0 ?? (windows.first?["windowId"] as? Int) else {
                try fail("window_not_found", "\(name) has no window on screen to capture (it may still be launching, or it shows none). Nothing was captured; observe again in a moment.")
            }
            guard windows.contains(where: { $0["windowId"] as? Int == selected }) else {
                try fail("wrong_window", "Window \(selected) is not one of \(name)'s windows now. \(windows.isEmpty ? "It has none on screen." : "Its windows: \(Worker.windowList(windows)).") Omit windowId to capture its frontmost window.")
            }
            captures.onUserStop = { [weak self] in self?.feedback.captureStoppedByUser() }
            try captures.ensure(selected)
            let started = Date()
            let deadline = started.addingTimeInterval(8)
            let changes = try UIChanges(pid: app.processIdentifier)
            defer { changes.stop() }
            var args = input
            args["app"] = String(app.processIdentifier)
            args["acknowledgeIntervention"] = false
            func fingerprint(_ state: [String: Any]) throws -> Data {
                // JSONSerialization raised on an infinite element frame here (BENCHMARK item 100).
                SafeJSON.data(["app": state["app"] ?? [:], "elements": state["elements"] ?? [], "windows": state["windows"] ?? []]) ?? Data()
            }
            /// The fingerprint without the values of volatile elements.
            func layout(_ state: [String: Any]) throws -> Data {
                var copy = state
                copy["elements"] = (state["elements"] as? [[String: Any]] ?? []).map { row -> [String: Any] in
                    guard UIChanges.volatileRoles.contains(row["role"] as? String ?? "") else { return row }
                    var stable = row
                    stable.removeValue(forKey: "value")
                    return stable
                }
                return try fingerprint(copy)
            }
            var attempts = 0
            var before: [String: Any], after: [String: Any], captured: CapturedFrame, beforeBytes: Data, afterBytes: Data
            repeat {
                attempts += 1
                let attemptStarted = Date()
                before = try observe(args, changes: changes, deadline: deadline, captureIndicator: false, implicit: true)
                captured = try captures.capture(selected, timeout: deadline.timeIntervalSinceNow)
                after = try observe(args, changes: changes, deadline: deadline, captureIndicator: false, implicit: true)
                interventions.drain()
                if before["appUnresponsive"] != nil || after["appUnresponsive"] != nil {
                    throw Failure(code: "app_unresponsive", message: "\(name) did not answer some Accessibility reads, so the tree and the image cannot be paired. Nothing was sent. A screenshot (macos_screenshot) still shows it; wait, then observe again.", sentNothing: true)
                }
                try feedback.check()
                if isCancelled() { try fail("cancelled", "The client disconnected during capture; no paired observation was returned.") }
                // A tree cut by limit or depth is cut at the same place in both reads, so it can be
                // compared (and its image is also scanned for secure fields below); one cut by the
                // traversal time cannot.
                guard Date() < deadline, changes.readFailures == 0, before["truncatedByTime"] == nil, after["truncatedByTime"] == nil else {
                    if changes.readFailures > 0 {
                        try fail("observation_incomplete", "The app did not answer accessibility reads during capture (AX errors: \(changes.readFailureKinds)). No paired observation was returned; read again, or observe without includeScreenshot.")
                    }
                    try fail("observation_incomplete", "Reading the app's tree took longer than the capture budget. No paired observation was returned; pass a smaller limit or depth (a tree cut by limit or depth is returned), or a windowId.")
                }
                beforeBytes = try fingerprint(before)
                afterBytes = try fingerprint(after)
                // One complete re-read when only the element tree differs, with no input, no
                // accessibility notification and unchanged app and windows: AppKit builds some
                // subtrees lazily on the first read and posts nothing (macOS 26+: the full-screen
                // button's tiling group). The re-read passes every check below; nothing from the
                // first attempt is returned.
                let token = (after["observationId"] as? String).flatMap { snapshots[$0]?.interventionToken }
                if attempts == 1, beforeBytes != afterBytes, changes.generation == 0, token == inputRead.token, Date() < deadline,
                   Array(Worker.stateDifference(before, after).keys) == ["elements"] { continue }
                // A UI still settling (a pane loading after a click, a panel rebuilding itself;
                // round 2, System Settings 385645e8, Automator 2c38b942; docs/features/tool-loop.md,
                // section 11ad): wait until accessibility is quiet, then read again, three attempts
                // at most, whenever one more attempt fits the budget. Input from anyone else never
                // retries. A sheet, panel or window still opening or filling in (an open panel
                // listing files; round 3, Notes 3a7c8361; section 12e) takes longer, and its rows can
                // change without a notification (the fixture's sheet): up to 8 attempts, each after a
                // quiet of at least 0.5 s, started within 5 s of the read. A retry starts only while 1.5
                // times the last attempt still fits after its wait, so a slow tree ends as
                // observation_changed, not as a read cut by the budget.
                let strictNow = changes.generation == 0 && beforeBytes == afterBytes
                let volatileNow = !strictNow && changes.onlyVolatileValues && (try? layout(before)) == (try? layout(after)) && (try? layout(after)) != nil
                let attemptTime = Date().timeIntervalSince(attemptStarted)
                // Only a read that differs pays for the window and sheet comparison (review of 56dc0c8).
                let differs = !strictNow && !volatileNow
                let opening = differs && Date().timeIntervalSince(started) < 5 && (changes.windowsChanging || Worker.windowsChanging(before, after))
                let quiet = opening ? 0.4 : 0.25
                let wait = opening ? 0.5 : quiet
                let room = deadline.timeIntervalSinceNow - 1.5 * attemptTime - 0.3
                if differs, token == inputRead.token, attempts < (opening ? 8 : 3), room >= wait {
                    changes.waitForQuiet(quiet, atMost: min(opening ? 3 : 1, room), atLeast: opening ? 0.5 : 0)
                    changes.reset()
                    continue
                }
                break
            } while true
            // Strict: no notification and identical reads. Otherwise only values of volatile
            // elements may differ (status text, progress); everything that places pixels (windows,
            // elements, titles, frames) must still match, and the user must not have typed.
            let strict = changes.generation == 0 && beforeBytes == afterBytes
            let volatile = !strict && changes.onlyVolatileValues && (try? layout(before)) == (try? layout(after)) && (try? layout(after)) != nil
            guard strict || volatile,
                  let id = after["observationId"] as? String, let snapshot = snapshots[id],
                  snapshot.interventionToken == inputRead.token,
                  let currentWindows = after["windows"] as? [[String: Any]],
                  let window = currentWindows.first(where: { $0["windowId"] as? Int == selected }),
                  let bounds = window["bounds"] as? [String: Any],
                  let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary),
                  captured.pid == app.processIdentifier,
                  abs(rect.minX - captured.bounds.minX) < 0.5,
                  abs(rect.minY - captured.bounds.minY) < 0.5,
                  abs(rect.width - captured.bounds.width) < 0.5,
                  abs(rect.height - captured.bounds.height) < 0.5 else {
                // Which check tripped (no app content): an AX change, a different tree or window list,
                // new input to the app (and its source), or moved window bounds.
                let snapshotToken = (after["observationId"] as? String).flatMap { snapshots[$0]?.interventionToken }
                let input = inputRead.target.status(sessionID)
                throw Failure(code: "observation_changed", message: "The app, window, accessibility state or input changed during capture. The image and observation were discarded; read fresh state before acting.",
                              details: ["accessibilityNotifications": changes.generation, "stateChanged": beforeBytes != afterBytes,
                                        "inputChanged": snapshotToken != inputRead.token, "inputSource": input["lastSource"] ?? NSNull(), "inputEventType": input["lastEventType"] ?? NSNull(),
                                        "capturedBounds": rectJSON(captured.bounds), "changes": Worker.stateDifference(before, after)])
            }
            let intervention = interventions.finish(inputRead, owner: sessionID, acknowledge: true)
            guard intervention["available"] as? Bool == true, intervention["generation"] as? String == inputRead.token,
                  changes.generation == 0 || volatile && changes.onlyVolatileValues else {
                try fail("observation_changed", "Input or accessibility state changed while completing capture. Read fresh state before acting.")
            }
            var result = after
            result["intervention"] = intervention
            if attempts > 1 { result["captureAttempts"] = attempts }
            // Which values changed during the capture: the image may show their earlier text.
            var changedValues: [String] = []
            if volatile {
                let earlier = Dictionary((before["elements"] as? [[String: Any]] ?? []).compactMap { row in (row["elementId"] as? String).map { ($0, row["value"] as? String ?? "") } }) { first, _ in first }
                for row in after["elements"] as? [[String: Any]] ?? [] {
                    if let id = row["elementId"] as? String, earlier[id] != (row["value"] as? String ?? "") { changedValues.append(id) }
                }
            }
            if !changes.toleratedKinds.isEmpty { result["axReadFailures"] = changes.toleratedKinds }
            // The validated after-observation names every secure field in the image (capture-privacy.md, item 15).
            // A truncated tree may not reach every field, so the window is scanned as well and both
            // sets are filled (more is filled, never less).
            var fields = CapturePrivacy.fromObservation(after["elements"] as? [[String: Any]] ?? [], window: captured.bounds)
            if after["truncated"] as? Bool == true { CapturePrivacy.addWindowScan(captured, to: &fields) }
            let redacted = try CapturePrivacy.redact(captured, fields)
            if let deliver = deliver {
                deliver(redacted)
                result["screenshot"] = ["windowId": selected, "pixelWidth": captured.pixelWidth, "pixelHeight": captured.pixelHeight,
                    "bounds": rectJSON(captured.bounds), "capturedAt": ISO8601DateFormatter().string(from: captured.capturedAt)]
                    .merging(CapturePrivacy.json(redacted)) { _, new in new }
            } else {
                result["screenshot"] = try returnImage(redacted, options: imageOptions)
            }
            result["coherence"] = ["mode": volatile ? "validated_layout" : "validated_before_after", "windowId": selected,
                "stateHash": SHA256.hash(data: afterBytes).map { String(format: "%02x", $0) }.joined(),
                "startedAt": ISO8601DateFormatter().string(from: started),
                "finishedAt": ISO8601DateFormatter().string(from: Date()),
                "notificationRegistrations": changes.registrationCount, "notificationsDuringCapture": changes.generation]
            if volatile { result["coherence"] = (result["coherence"] as? [String: Any] ?? [:]).merging(["volatile": changedValues]) { _, new in new } }
            // Its captureId works as macos_screenshot's does: an observation of this window for one
            // action, in the image's pixels (smoke-2 3c1ab04a: the model clicked with an action
            // screenshot's captureId and got stale_observation).
            if deliver == nil, let shot = result["screenshot"] as? [String: Any] {
                registerCapture(shot, pid: app.processIdentifier, bundle: app.bundleIdentifier ?? "", token: inputRead.token)
            }
            // The paired read is the look, once it is returned (review of 354cadd); its two reads
            // were implicit until now.
            if let id = result["observationId"] as? String {
                snapshots[id]?.implicit = false
                looked(app.processIdentifier, id: id)
            }
            accepted = true
            return result
        } }
    }
}
