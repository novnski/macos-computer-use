import AppKit
import ApplicationServices
import Foundation
import Darwin

struct Failure: Error {
    let code: String
    let message: String
    /// Optional structured context (JSON types only), returned as error.details.
    var details: [String: Any]? = nil
    /// Raised before any input was dispatched: the observation it named stays valid
    /// (docs/features/tool-loop.md, section 12a). Set only at such refusal sites (`refuse`).
    var sentNothing = false
}

func fail(_ code: String, _ message: String) throws -> Never { throw Failure(code: code, message: message) }
/// A refusal raised before anything was sent: its observation stays usable.
func refuse(_ code: String, _ message: String) throws -> Never { throw Failure(code: code, message: message, sentNothing: true) }
func string(_ input: [String: Any], _ key: String) throws -> String {
    guard let value = input[key] as? String, !value.isEmpty else { try fail("invalid_input", "Missing \(key)") }
    return value
}
func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var result: CFTypeRef?
    let read = { AXUIElementCopyAttributeValue(element, name as CFString, &result) }
    guard let code = AXReadBudget.current.map({ $0.perform(element, read) }) ?? read() else { return nil }
    UIChanges.validateRead(code, element: element, operation: name)
    return code == .success ? result : nil
}
func textAttribute(_ element: AXUIElement, _ name: String) -> String {
    guard let value = attribute(element, name) else { return "" }
    if let value = value as? String { return value }
    if let value = value as? NSNumber { return value.stringValue }
    return ""
}
func actions(_ element: AXUIElement) -> [String] {
    var result: CFArray?
    let read = { AXUIElementCopyActionNames(element, &result) }
    guard let code = AXReadBudget.current.map({ $0.perform(element, read) }) ?? read() else { return [] }
    UIChanges.validateRead(code, element: element, operation: "AXActions")
    return code == .success ? result as? [String] ?? [] : []
}
func frame(_ element: AXUIElement) -> CGRect? {
    guard let position = attribute(element, kAXPositionAttribute), let size = attribute(element, kAXSizeAttribute),
          CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
    var point = CGPoint.zero
    var dimensions = CGSize.zero
    guard AXValueGetValue(unsafeBitCast(position, to: AXValue.self), .cgPoint, &point),
          AXValueGetValue(unsafeBitCast(size, to: AXValue.self), .cgSize, &dimensions) else { return nil }
    // A frame an app reports as NaN or infinite has no place on screen (BENCHMARK item 100).
    guard [point.x, point.y, dimensions.width, dimensions.height].allSatisfy(\.isFinite) else { return nil }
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
    /// Observed frame; a batch step refuses a target that moved since (Batch.swift).
    var frame: CGRect? = nil
}
struct Snapshot {
    let id: String
    let pid: pid_t
    let bundle: String
    let created: Date
    let targets: [String: Target]
    let windows: [CGRect]
    let interventionToken: String
    /// Element IDs taken over from an earlier observation by an action's successor (Successor.swift):
    /// they were not read again, so using one also checks that its frame has not moved.
    var carried: Set<String> = []
    /// Set for a screenshot's captureId (CaptureObservation.swift): x/y are that image's pixels.
    var image: CaptureSpace? = nil
    /// The bounded read an observation-free command runs on: the model never saw it, so it is no
    /// look at the app (review of 354cadd).
    var implicit = false
}

final class Worker {
    var snapshots: [String: Snapshot] = [:]
    /// Observations that stopped authorizing actions and why (Retirement.swift), so a reused ID's
    /// refusal says what to use (docs/features/tool-loop.md, sections 11aa and 12).
    var retired: [String: Retirement] = [:]
    var stableIDs: [pid_t: [(AXUIElement, String)]] = [:]
    var nextElementID = 0
    let feedback: Feedback
    let captures = CaptureManager()
    let sessionID: String
    let keyCodes: [String: CGKeyCode] = ["a":0,"s":1,"d":2,"f":3,"h":4,"g":5,"z":6,"x":7,"c":8,"v":9,"b":11,"q":12,"w":13,"e":14,"r":15,"y":16,"t":17,"1":18,"2":19,"3":20,"4":21,"6":22,"5":23,"=":24,"9":25,"7":26,"-":27,"8":28,"0":29,"]":30,"o":31,"u":32,"[":33,"i":34,"p":35,"return":36,"enter":36,"l":37,"j":38,"'":39,"k":40,";":41,"\\":42,",":43,"/":44,"n":45,"m":46,".":47,"tab":48,"space":49,"`":50,"backspace":51,"delete":51,"escape":53,"esc":53,"left":123,"right":124,"down":125,"up":126,"home":115,"end":119,"pageup":116,"pagedown":121,"forwarddelete":117]
    var eventNumber = 1
    var isCancelled: () -> Bool = { false }
    let interventions = InterventionMonitor.shared
    var actingSnapshot: Snapshot?
    /// Window elements this session resolved (Topology.swift), by window ID. kAXWindows omits a
    /// window on a Space that is not shown, so one moved there stays reachable.
    var topologyElements: [Int: AXUIElement] = [:]
    var pointer = PointerPlan()
    /// The last image this session returned, at full density, for macos_zoom (ImageOutput.swift).
    var lastCapture: RetainedCapture?
    /// Counts input and window actions so a zoom can report that the app may have changed since.
    var actionGeneration = 0
    /// Apps whose last action ended without a next observation (it failed after sending input, or
    /// its outcome was not confirmed): an observation-free call waits for a fresh look at them
    /// (docs/features/tool-loop.md, section 14). Any observation or screenshot of the app clears it.
    /// Why each app waits for a look, said in the refusal (smoke-2 258922d0: a click that worked
    /// was called a failure).
    var needsObservation: [pid_t: String] = [:]
    /// A shortcut ran (or may have): it can change any app and returns no observation, so every app
    /// waits for its next look after this time (review of e51d009).
    /// In `uptime()` seconds: a wall clock set back would keep looks from lifting it (review of 0d3c222).
    /// When an action last began dispatching to each app: a look taken after it (an observation, a
    /// screenshot's captureId, the action's own next observation) is fresh (BENCHMARK item 103).
    var lastActed: [pid_t: Date] = [:]
    /// The session's latest look at the app since its last action, still valid; never an implicit one.
    func freshLook(_ pid: pid_t) -> String? {
        let since = lastActed[pid] ?? .distantPast
        return snapshots.values.filter { $0.pid == pid && !$0.implicit && $0.created > since && Date().timeIntervalSince($0.created) < maxAge }
            .max { $0.created < $1.created }?.id
    }
    /// What the model last saw of each app (BENCHMARK item 103, review of 354cadd): an observation,
    /// a screenshot's captureId or an action's next observation it was given, with the windows it
    /// showed; never an implicit read.
    struct Look { let id: String; let at: Date; let windows: [CGRect] }
    var looks: [pid_t: Look] = [:]
    /// The latest change to each app that no result of this session showed: a script ran in it,
    /// documents opened in it, something from another app was dropped on it.
    var unseenChanges: [pid_t: (at: Date, reason: String)] = [:]
    func markUnseenChange(_ pid: pid_t, _ reason: String) { unseenChanges[pid] = (Date(), reason) }
    var lookAgainSince: TimeInterval?
    var lastLook: [pid_t: TimeInterval] = [:]
    /// The app was looked at (an observation, a screenshot, an action's next observation); `id`
    /// names the observation the model was given.
    func looked(_ pid: pid_t, id: String? = nil) {
        needsObservation.removeValue(forKey: pid)
        lastLook[pid] = uptime()
        if let id = id, let snapshot = snapshots[id], !snapshot.implicit { looks[pid] = Look(id: id, at: snapshot.created, windows: snapshot.windows) }
    }
    /// Why an observation-free command must wait for a look at the app, or nil.
    func lookNeeded(_ pid: pid_t) -> String? {
        if let reason = needsObservation[pid] { return reason }
        if let since = lookAgainSince, (lastLook[pid] ?? -.infinity) < since { return "a shortcut ran since it was last observed" }
        return nil
    }
    /// The menu item an observation-free shortcut matched (PhaseTimings.implicitObservation), pressed
    /// as found: re-resolving its title would press the primary of an Option alternate.
    var shortcutItem: AXUIElement?
    /// The last macos_start_app of each app in this session: when, the action generation it made,
    /// and the window-server windows the app already had (none when it was not running). A
    /// window-created wait right after it counts windows opened since the start (Waits.swift).
    var starts: [pid_t: (at: Date, generation: Int, wasRunning: Bool, windows: Set<Int>)] = [:]
    /// The start record a window-created wait may use: same app, within 2 minutes, with no
    /// action since. Taken once.
    func takeStart(_ pid: pid_t) -> (wasRunning: Bool, windows: Set<Int>)? {
        guard let start = starts.removeValue(forKey: pid), start.generation == actionGeneration,
              Date().timeIntervalSince(start.at) < 120 else { return nil }
        return (start.wasRunning, start.windows)
    }
    static func windowNumbers(_ pid: pid_t) -> Set<Int> {
        Set((CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] ?? [])
            .filter { ($0[kCGWindowOwnerPID as String] as? Int) == Int(pid) }
            .compactMap { $0[kCGWindowNumber as String] as? Int })
    }
    /// Progress lines for the current request (WorkerProgress.swift).
    let progress = WorkerProgress()
    init(feedback: Feedback = Feedback()) {
        self.feedback = feedback; sessionID = UUID().uuidString
        feedback.registerStop(sessionID) { [weak self] in
            guard let self = self else { return }
            // Recordings finish before the screenshot streams stop: on macOS 14 stopping another
            // stream of the same window broke frames the recording's encoder still held.
            SessionRecordings.shared.stop(session: self.sessionID, reason: "operator_stop")
            self.captures.stopAll(); self.snapshots.removeAll(); self.lastCapture = nil
            self.interventions.release(owner: self.sessionID)
            SystemUI.forget(session: self.sessionID)
            LightMonitors.release(session: self.sessionID)
            Waits.cancel(session: self.sessionID, failure: Failure(code: "operator_paused", message: Waits.pausedMessage))
        }
        feedback.registerTargetStop(sessionID) { [weak self] pid in
            guard let self = self, let pid = pid else { return }
            SessionRecordings.shared.stop(session: self.sessionID, pid: pid, reason: "app_stopped_by_user")
            self.captures.stop(windowIds: Set(self.windowInfo(pid, cached: true).compactMap { $0["windowId"] as? Int }))
            self.snapshots = self.snapshots.filter { $0.value.pid != pid }
            self.interventions.release(owner: self.sessionID, pid: pid)
            AgentDesk.shared.targetStopped(pid)
            FocusGuard.shared.targetStopped(pid)
            SystemUI.forget(session: self.sessionID, pid: pid)
            LightMonitors.release(session: self.sessionID, pid: pid)
            Waits.cancel(session: self.sessionID, pid: pid, failure: Failure(code: "app_stopped_by_user", message: "The user stopped computer use in this app from the menu bar during the wait. Do not retry it in this task; ask the user before using it again."))
        }
    }
    func endSession() {
        // Recordings first, as in the Stop handlers above.
        SessionRecordings.shared.stop(session: sessionID, reason: "turn_ended")
        captures.stopAll(); feedback.endTurn(session: sessionID)
        snapshots.removeAll(); stableIDs.removeAll(); lastCapture = nil; interventions.release(owner: sessionID)
        Placement.stop(session: sessionID)
        ForegroundPolicy.shared.restoreActivation(session: sessionID)
        AgentDesk.shared.sessionEnded(sessionID)
        FocusGuard.shared.sessionEnded(sessionID)
        SystemUI.forget(session: sessionID)
        LightMonitors.release(session: sessionID)
        DistractionTracker.shared.forget(session: sessionID)
        Teach.sessionEnded(sessionID); Demonstrations.sessionEnded(sessionID)
    }
    func dispose() { endSession(); feedback.unregisterStop(sessionID) }
    let maxAge: TimeInterval = 60

    func requireAX() throws {
        guard TestSimulation.accessibility else {
            try fail("accessibility_permission_required", "Enable the launching app or macOS Computer Use Worker in System Settings > Privacy & Security > Accessibility, then restart this MCP server.")
        }
    }
    /// NSRunningApplication(processIdentifier:) intermittently returns nil for a live app; the
    /// workspace list is the fallback (observed while the app's window was on another Space).
    func runningApplication(_ pid: pid_t) -> NSRunningApplication? {
        NSRunningApplication(processIdentifier: pid) ?? NSWorkspace.shared.runningApplications.first { $0.processIdentifier == pid }
    }
    /// Running apps matching an identity: an exact bundle ID, name, path or PID first; only when
    /// none matches, the names macos_start_app accepts (the bundle's file name, CFBundleDisplayName,
    /// CFBundleName) and the app's name, ignoring case. "Visual Studio Code" is the process "Code"
    /// (docs/features/tool-loop.md, section 4).
    static func runningApps(matching identity: String) -> [NSRunningApplication] {
        let running = NSWorkspace.shared.runningApplications
        let exact = running.filter {
            $0.bundleIdentifier == identity || $0.localizedName == identity || $0.bundleURL?.path == identity || String($0.processIdentifier) == identity
        }
        guard exact.isEmpty, !identity.isEmpty else { return exact }
        return running.filter { app in
            guard let url = app.bundleURL, url.pathExtension == "app" else { return false }
            let bundle = Bundle(url: url)
            let names = [url.deletingPathExtension().lastPathComponent, bundle?.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String,
                         bundle?.object(forInfoDictionaryKey: "CFBundleName") as? String, app.localizedName].compactMap { $0 }
            return names.contains { $0.caseInsensitiveCompare(identity) == .orderedSame }
        }
    }
    func resolve(_ identity: String, allowProtected: Bool = false) throws -> NSRunningApplication {
        let found = Worker.runningApps(matching: identity)
        guard found.count == 1, let app = found.first, !app.isTerminated else {
            // Agents often observe an app before launching it (MacArena run): say how to start it.
            if found.isEmpty, let url = try? installedApp(identity) {
                try fail("app_not_running", "\(identity) is installed (\(url.path)) but not running. Start it with macos_start_app, which opens it in the background, then observe.")
            }
            try fail(found.isEmpty ? "app_not_running" : "ambiguous_app", "Expected one running app matching \(identity); found \(found.count). Use an exact bundle ID or PID from macos_list_apps.")
        }
        // Its Timeline window lists every session's history (docs/features/activity.md).
        guard app.processIdentifier != getpid() else { try fail("invalid_target", "macOS Computer Use Worker's own windows (setup, Activity Timeline, notices) are not a computer-use target.") }
        if !allowProtected { try refuseProtectedTarget(app.processIdentifier, bundleId: app.bundleIdentifier) }
        return app
    }
    func appJSON(_ app: NSRunningApplication) -> [String: Any] {
        ["pid": Int(app.processIdentifier), "bundleId": app.bundleIdentifier ?? "", "name": app.localizedName ?? "", "path": app.bundleURL?.path ?? "", "isFrontmost": app.isActive, "isRunning": !app.isTerminated]
    }
    func installedApps() -> [URL] {
        // macOS 13 and later keep Safari in the App cryptex, outside /Applications (MacArena run:
        // macos_start_app "Safari" was app_not_found on macOS 15.6.1).
        let bases = ["/Applications", "/Applications/Utilities", "/System/Applications", "/System/Applications/Utilities",
                     "/System/Volumes/Preboot/Cryptexes/App/System/Applications", FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications").path]
        // /Applications/Safari.app is a symlink into the cryptex where it exists: one entry per bundle.
        var seen = Set<String>()
        return bases.flatMap { (try? FileManager.default.contentsOfDirectory(at: URL(fileURLWithPath:$0), includingPropertiesForKeys:nil, options:[.skipsHiddenFiles])) ?? [] }
            .filter { $0.pathExtension == "app" }
            .map { url in realpath(url.path, nil).map { pointer in defer { free(pointer) }; return URL(fileURLWithPath: String(cString: pointer)) } ?? url }
            .filter { seen.insert($0.path).inserted }
    }
    /// URL schemes `open` passes to their own app: System Settings' pane links
    /// ("x-apple.systempreferences:com.apple.LoginItems-Settings.extension"; round 2, 92ee67c9).
    static let openSchemes: [String: String] = ["x-apple.systempreferences": "com.apple.systempreferences"]
    /// `macos_start_app`'s `open`: existing files or folders, absolute or `~` paths or `file://`
    /// URLs, or System Settings links for System Settings (1-20). Refusals name the entry (round 2,
    /// d2b53cf2 sent a `file://` URL).
    func documentURLs(_ raw: Any?, app bundleId: String? = nil, appURL: URL? = nil) throws -> [URL] {
        guard let raw = raw, !(raw is NSNull) else { return [] }
        guard let paths = raw as? [String], (1...20).contains(paths.count) else { try fail("invalid_input", "open must list 1 to 20 file paths") }
        return try paths.enumerated().map { index, path in
            var expanded = (path as NSString).expandingTildeInPath
            if let url = URL(string: path), let scheme = url.scheme?.lowercased(), scheme.count > 1 {
                if let owner = Worker.openSchemes[scheme] {
                    guard bundleId == owner else {
                        try fail("invalid_input", "open[\(index)] is a \(scheme): link, which opens in \(owner); start that app with it. Nothing was opened.")
                    }
                    return url
                }
                // A web page in a browser, as typing it into the address bar (round 2, beec16eb).
                if ["http", "https"].contains(scheme), let appURL = appURL {
                    guard NSWorkspace.shared.urlsForApplications(toOpen: url).contains(where: { $0.standardizedFileURL == appURL.standardizedFileURL }) else {
                        try fail("invalid_input", "open[\(index)] is a web page and \(bundleId ?? "this app") does not open web pages; start a browser with it. Nothing was opened.")
                    }
                    return url
                }
                guard url.isFileURL else {
                    try fail("invalid_input", "open[\(index)] is a \(scheme): URL; open takes files (absolute or ~ paths, or file:// URLs), web pages for a browser, and System Settings' x-apple.systempreferences: links. Nothing was opened.")
                }
                expanded = url.path
            }
            guard expanded.hasPrefix("/") else {
                try fail("invalid_input", "open[\(index)] is a relative path (\(path)); open takes absolute or ~ paths, or file:// URLs. Nothing was opened.")
            }
            guard FileManager.default.fileExists(atPath: expanded) else { try fail("file_not_found", "open[\(index)]: no file at \(expanded). Nothing was opened.") }
            return URL(fileURLWithPath: expanded)
        }
    }
    /// Opens documents in an app as Finder would, without activating it (docs/features/tool-loop.md,
    /// section 11f). The completion arrives on a background queue while this thread waits.
    func openDocuments(_ documents: [URL], with app: URL) throws -> NSRunningApplication {
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = false
        configuration.addsToRecentItems = false
        configuration.promptsUserIfNeeded = false
        final class Box { var app: NSRunningApplication?; var error: Error? }
        let box = Box()
        let done = DispatchSemaphore(value: 0)
        NSWorkspace.shared.open(documents, withApplicationAt: app, configuration: configuration) { running, error in
            box.app = running; box.error = error; done.signal()
        }
        guard done.wait(timeout: .now() + 15) == .success else { try fail("open_timeout", "The app did not answer the open request within 15 s; whether the files opened is unknown. Observe before trying again.") }
        guard let running = box.app else { try fail("open_failed", "macOS could not open the files in the app: \(box.error?.localizedDescription ?? "no process"). Nothing was opened.") }
        return running
    }
    func installedApp(_ identity: String) throws -> URL {
        if identity.hasPrefix("/") {
            let url = URL(fileURLWithPath:identity)
            guard url.pathExtension == "app", FileManager.default.fileExists(atPath:url.path) else { try fail("app_not_found", "No application bundle at that path") }
            return url
        }
        if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier:identity) { return url }
        // A running app by any of its names: Finder lives in /System/Library/CoreServices, outside
        // the folders below (macOSWorld: macos_start_app "Finder" was app_not_found). Never system UI.
        let running = Worker.runningApps(matching: identity).filter { ProtectedSystemUI.protectedKind(bundleId: $0.bundleIdentifier ?? "", pid: $0.processIdentifier) == nil }
        if running.count == 1, let url = running[0].bundleURL { return url }
        let matches = installedApps().filter { url in
            let names = [url.deletingPathExtension().lastPathComponent, Bundle(url:url)?.object(forInfoDictionaryKey:"CFBundleDisplayName") as? String, Bundle(url:url)?.object(forInfoDictionaryKey:"CFBundleName") as? String].compactMap { $0 }
            return names.contains { $0.caseInsensitiveCompare(identity) == .orderedSame }
        }
        // Launch Services' own name lookup for apps outside those folders ("System Events" in
        // /System/Library/CoreServices; round 2, 92ee67c9). Never system UI.
        if matches.isEmpty, let path = NSWorkspace.shared.fullPath(forApplication: identity), path.hasSuffix(".app"),
           let bundle = Bundle(path: path), ProtectedSystemUI.protectedKind(bundleId: bundle.bundleIdentifier ?? "") == nil {
            return URL(fileURLWithPath: path)
        }
        guard matches.count == 1, let url=matches.first else { try fail(matches.isEmpty ? "app_not_found" : "ambiguous_app", "Use an exact installed app path or bundle ID") }
        return url
    }
    /// The app's own windows, main window first. kAXWindows omits windows on another Space (for
    /// example while the user works in a full-screen app), but the main and focused windows still
    /// resolve, so they are included explicitly.
    func axWindows(_ pid: pid_t) -> [AXUIElement] {
        // Bounded wherever it runs (window lists, captures, observe): a hung app answers none of
        // these reads, and at the default timeout three of them took 18 s (worker-health.md).
        AXReadBudget.run(seconds: 3) { _ in axWindowsReading(pid) }
    }
    private func axWindowsReading(_ pid: pid_t) -> [AXUIElement] {
        let root = AXUIElementCreateApplication(pid)
        var result: [AXUIElement] = []
        func add(_ value: CFTypeRef?) {
            guard let value = value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return }
            let window = unsafeBitCast(value, to: AXUIElement.self)
            guard !result.contains(where: { CFEqual($0, window) }), !isSharingIndicator(window) else { return }
            result.append(window)
        }
        add(attribute(root, kAXMainWindowAttribute))
        add(attribute(root, kAXFocusedWindowAttribute))
        for window in attribute(root, kAXWindowsAttribute) as? [AXUIElement] ?? [] { add(window) }
        return result
    }
    /// macOS attaches windows to apps that are not app content: a screen-sharing indicator to
    /// captured apps, and (seen on macOS 27.0.1, appearing some time after launch) an untitled
    /// AXDialog hosting the "Siri Waveform Orb" button (identifier "siri") in AppKit apps. Both are
    /// skipped, so a single-window app keeps resolving to one window without an explicit windowId.
    func isSharingIndicator(_ window: AXUIElement) -> Bool {
        let children = attribute(window, kAXChildrenAttribute) as? [AXUIElement] ?? []
        if children.contains(where: {
            textAttribute($0, kAXTitleAttribute) == "WindowSharingSessionButton" || textAttribute($0, kAXIdentifierAttribute) == "WindowSharingSessionButton"
        }) { return true }
        guard children.count <= 2, textAttribute(window, kAXSubroleAttribute) == kAXDialogSubrole,
              textAttribute(window, kAXTitleAttribute).isEmpty else { return false }
        return children.contains { child in
            textAttribute(child, kAXIdentifierAttribute) == "siri" ||
                (attribute(child, kAXChildrenAttribute) as? [AXUIElement] ?? []).prefix(4).contains { textAttribute($0, kAXIdentifierAttribute) == "siri" }
        }
    }
    var windowCache: (pid: pid_t, at: Date, rows: [[String: Any]])?
    /// Window-server layers of an app's own windows: normal, modal panel, pop-up menu.
    static let appWindowLayers: Set<Int> = [0, Int(CGWindowLevelForKey(.modalPanelWindow)), Int(CGWindowLevelForKey(.popUpMenuWindow))]
    func windowInfo(_ pid: pid_t, cached: Bool = false) -> [[String: Any]] {
        if cached, let cache = windowCache, cache.pid == pid, Date().timeIntervalSince(cache.at) < 0.5 { return cache.rows }
        // List windows on every Space, then keep only those backed by an accessibility window. Besides
        // normal windows (layer 0), an app's modal panels (8: AppKit alerts run modally, Qt dialogs)
        // and pop-up windows (101: a Qt combo box's list) count when Accessibility lists them as
        // windows: round 3's Anaconda sign-in dialog could not be captured or clicked (d2b53cf2,
        // docs/features/tool-loop.md, section 12f). The fallback keeps layer 0 only.
        let rows = (CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []).filter {
            ($0[kCGWindowOwnerPID as String] as? Int) == Int(pid) && Worker.appWindowLayers.contains($0[kCGWindowLayer as String] as? Int ?? -1)
        }
        func bounds(_ row: [String: Any]) -> CGRect? { (row[kCGWindowBounds as String] as? [String: Any]).flatMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) } }
        func json(_ row: [String: Any], _ match: String = "on_screen") -> [String: Any] {
            ["windowId": row[kCGWindowNumber as String] ?? 0, "title": row[kCGWindowName as String] ?? "", "bounds": row[kCGWindowBounds as String] ?? [:], "onScreen": row[kCGWindowIsOnscreen as String] as? Bool ?? false, "match": match]
        }
        var result: [[String: Any]] = []
        func taken(_ row: [String: Any]) -> Bool { result.contains { ($0["windowId"] as? Int) == (row[kCGWindowNumber as String] as? Int) } }
        for window in axWindows(pid) {
            // R5: the exact window-server ID; frame equality cannot separate identical frames.
            if let id = TopologyPrivate.windowID(window) {
                if let row = rows.first(where: { ($0[kCGWindowNumber as String] as? Int) == id }), !taken(row) { result.append(json(row, "window_id")) }
                continue
            }
            guard let rect = frame(window), let row = rows.first(where: { row in
                guard let other = bounds(row), !taken(row) else { return false }
                return abs(rect.minX - other.minX) < 2 && abs(rect.minY - other.minY) < 2 && abs(rect.width - other.width) < 2 && abs(rect.height - other.height) < 2
            }) else { continue }
            result.append(json(row, "frame"))
        }
        if result.isEmpty { result = rows.filter { $0[kCGWindowIsOnscreen as String] as? Bool == true && ($0[kCGWindowLayer as String] as? Int) == 0 }.map { json($0) } }
        windowCache = (pid, Date(), result)
        return result
    }
    func observe(_ input: [String: Any], changes: UIChanges? = nil, deadline: Date? = nil, captureIndicator: Bool = true, implicit: Bool = false) throws -> [String: Any] {
        // Every read bounded, a hung app abandoned after a few timeouts (worker-health.md, 1-4).
        try AXReadBudget.run(seconds: 16) { budget in
            try observeReading(input, changes: changes, deadline: deadline, captureIndicator: captureIndicator, implicit: implicit, budget: budget)
        }
    }
    private func observeReading(_ input: [String: Any], changes: UIChanges?, deadline: Date?, captureIndicator: Bool, implicit: Bool, budget: AXReadBudget) throws -> [String: Any] {
        try requireAX()
        let app = try resolve(string(input, "app"))
        try feedback.begin(app: app.localizedName ?? "App", operation: "observing", session: sessionID, pid: app.processIdentifier)
        defer { feedback.finish() }
        let inputRead = interventions.begin(app, owner: sessionID)
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 1)
        // Electron and Chrome expose their web accessibility trees only after an assistive client requests it.
        enableWebAccessibility(root, pid: app.processIdentifier)
        let appWindows = axWindows(app.processIdentifier)
        // Observe the app's windows, not the menu bar: menus (including the system Apple menu's
        // Recent Items) are unrelated user data and exhaust the node budget. Opt in to include them.
        var rootChildren: [AXUIElement] = appWindows
        // UI without windows (the Dock's list of items): the app's own children, menu bar left out
        // (round 3, 1dac89be and 5a6b33d6 observed an empty Dock; docs/features/tool-loop.md, 12g).
        if appWindows.isEmpty {
            rootChildren = (attribute(root, kAXChildrenAttribute) as? [AXUIElement] ?? []).filter { textAttribute($0, kAXRoleAttribute) != kAXMenuBarRole }
        }
        // A named window is walked first: another window's slow subtree (an open panel's remote
        // file browser) can use up the traversal time before later windows are reached.
        if let wanted = input["windowId"] as? Int, let index = rootChildren.firstIndex(where: { TopologyPrivate.windowID($0) == wanted }), index > 0 {
            rootChildren.insert(rootChildren.remove(at: index), at: 0)
        }
        if input["includeMenuBar"] as? Bool == true, let menu = attribute(root, kAXMenuBarAttribute), CFGetTypeID(menu) == AXUIElementGetTypeID() {
            rootChildren.append(unsafeBitCast(menu, to: AXUIElement.self))
        }
        let limit = min(max(input["limit"] as? Int ?? 500, 1), 2000)
        let depthLimit = min(max(input["depth"] as? Int ?? 14, 1), 30)
        let id = UUID().uuidString
        var targets: [String: Target] = [:]
        var rows: [[String: Any]] = []
        var seen = Set<CFHashCode>()
        var truncated = false
        var timedOut = false
        // A wide container (a spreadsheet's hundreds of visible cells) is read up to its first
        // `wideChildren` children; the rest wait until the remaining tree is read, so the
        // window's other controls (a status bar, the toolbars) fit in the limit. Rows go back
        // into tree order below. Narrower trees read exactly as before (OSWorld 1334ca3e).
        let wideChildren = 150
        var deferred: [(children: ArraySlice<AXUIElement>, depth: Int, parent: String)] = []
        let traversalDeadline = min(deadline ?? Date().addingTimeInterval(15), Date().addingTimeInterval(15))
        func visit(_ element: AXUIElement, _ depth: Int, _ parent: String?, children override: [AXUIElement]? = nil) {
            guard !budget.exhausted else { truncated = true; return }
            guard Date() < traversalDeadline else { truncated = true; timedOut = true; return }
            guard rows.count < limit, depth <= depthLimit else { truncated = true; return }
            let hash = CFHash(element)
            guard seen.insert(hash).inserted else { return }
            // macOS 14: NSStepper lists its two arrow parts as children, and they answer every
            // attribute, even AXRole, with a generic failure. An element without a readable role is
            // not part of the app's state; skipping it (read raw, so it is not counted as a failed
            // read) keeps one stepper from refusing every paired capture of its app.
            var roleProbe: CFTypeRef?
            let strikes = budget.timeouts
            guard let probe = budget.perform(element, { AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &roleProbe) }) else { truncated = true; return }
            // An element that does not answer is left out with its subtree (a hung remote view
            // costs its own pane); a few of them and the app counts as not answering.
            if budget.timeouts > strikes { truncated = true; return }
            if depth > 0, probe == .failure || probe == .invalidUIElement { return }
            let gone = changes?.vanished ?? 0
            let key: String
            if let existing = stableIDs[app.processIdentifier]?.first(where: { CFEqual($0.0, element) }) { key = existing.1 }
            else {
                key = String(nextElementID)
                nextElementID += 1
                stableIDs[app.processIdentifier, default: []].append((element, key))
            }
            let role = textAttribute(element, kAXRoleAttribute)
            changes?.watch(element, role: role)
            let title = textAttribute(element, kAXTitleAttribute)
            let isSecure = secure(element)
            let value = isSecure ? "[REDACTED]" : textAttribute(element, kAXValueAttribute)
            let bounds = frame(element)
            var row: [String: Any] = ["elementId": key, "role": role, "title": String(title.prefix(1000)), "value": String(value.prefix(4000)), "description": String(textAttribute(element, kAXDescriptionAttribute).prefix(1000)), "actions": actions(element), "depth": depth, "secure": isSecure]
            if let parent = parent { row["parent"] = parent }
            if let bounds = bounds { row["bounds"] = rectJSON(bounds) }
            if let enabled = attribute(element, kAXEnabledAttribute) as? Bool { row["enabled"] = enabled }
            if let focused = attribute(element, kAXFocusedAttribute) as? Bool { row["focused"] = focused }
            if !isSecure, let selection = attribute(element, kAXSelectedTextRangeAttribute), CFGetTypeID(selection) == AXValueGetTypeID() {
                var range = CFRange()
                if AXValueGetValue(unsafeBitCast(selection, to: AXValue.self), .cfRange, &range) {
                    row["selectedTextRange"] = ["location": range.location, "length": range.length]
                }
            }
            let children = isSecure ? [] : override ?? attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? []
            // A read of this element timed out: its row would be partly empty.
            guard budget.timeouts == strikes else { truncated = true; return }
            // It was destroyed while it was read: it is no longer there (smoke-2 5649b5ef).
            guard (changes?.vanished ?? 0) == gone else { return }
            targets[key] = Target(element: element, role: role, title: title, value: value, frame: bounds)
            rows.append(row)
            guard !isSecure else { return }
            if override == nil, children.count > wideChildren {
                deferred.append((children[wideChildren...], depth + 1, key))
            }
            for child in override == nil ? Array(children.prefix(wideChildren)) : children { visit(child, depth + 1, key) }
        }
        visit(root, 0, nil, children: rootChildren)
        let widened = !deferred.isEmpty
        while !deferred.isEmpty, rows.count < limit, Date() < traversalDeadline {
            let rest = deferred.removeFirst()
            for child in rest.children { visit(child, rest.depth, rest.parent) }
        }
        if !deferred.isEmpty { truncated = true }
        if budget.timeouts > 0, rows.isEmpty {
            let name = app.localizedName ?? "The app"
            throw Failure(code: "app_unresponsive", message: "\(name) is not answering Accessibility (\(budget.timeouts) reads timed out), so no elements could be read. Nothing was sent. It may be busy or hung: a screenshot (macos_screenshot) still shows it; wait, then observe again.", details: ["timedOutReads": budget.timeouts], sentNothing: true)
        }
        if widened {
            // Tree order: each row after its parent and its parent's earlier children.
            var children: [String: [[String: Any]]] = [:]
            var tops: [[String: Any]] = []
            for row in rows {
                if let parent = row["parent"] as? String { children[parent, default: []].append(row) } else { tops.append(row) }
            }
            var ordered: [[String: Any]] = []
            ordered.reserveCapacity(rows.count)
            func emit(_ row: [String: Any]) {
                ordered.append(row)
                for child in children[row["elementId"] as? String ?? ""] ?? [] { emit(child) }
            }
            tops.forEach(emit)
            if ordered.count == rows.count { rows = ordered }
        }
        let observedWindows = windowInfo(app.processIdentifier)
        captures.onUserStop = { [weak self] in self?.feedback.captureStoppedByUser() }
        if captureIndicator, CGPreflightScreenCaptureAccess(), CapturePrivacy.exclusion(.of(app)) == nil, let windowId = observedWindows.first?["windowId"] as? Int { try? captures.ensure(windowId) }
        dropObservations(of: app.processIdentifier, except: id, .replaced(source: "a later macos_observe or capture"))
        let intervention = interventions.finish(inputRead, owner: sessionID, acknowledge: input["acknowledgeIntervention"] as? Bool ?? true)
        snapshots[id] = Snapshot(id: id, pid: app.processIdentifier, bundle: app.bundleIdentifier ?? "", created: Date(), targets: targets, windows: appWindows.compactMap(frame), interventionToken: inputRead.token)
        snapshots[id]?.implicit = implicit
        // An implicit read is no look: the model never sees it (review of 354cadd).
        if !implicit { looked(app.processIdentifier, id: id) }
        let currentElements = Set(targets.keys)
        stableIDs[app.processIdentifier] = stableIDs[app.processIdentifier]?.filter { currentElements.contains($0.1) }
        var result: [String: Any] = ["observationId": id, "observedAt": ISO8601DateFormatter().string(from: Date()), "app": appJSON(app), "elements": rows, "windows": observedWindows, "truncated": truncated, "expiresInSeconds": Int(maxAge), "intervention": intervention]
        // Only a time cut makes two reads incomparable (observeWithScreenshot).
        if timedOut { result["truncatedByTime"] = true }
        // Parts of the app did not answer: their elements are missing (worker-health.md, item 2).
        if budget.timeouts > 0 { result["appUnresponsive"] = ["timedOutReads": budget.timeouts, "stopped": budget.exhausted] }
        // How much of the window the tree describes, and the suggested route (docs/features/marks.md).
        result["axQuality"] = AXQuality.report(rows, truncated: truncated)
        if let web = webAccessibilityStatus(app.processIdentifier) { result["webAccessibility"] = web }
        return result
    }
    func validSnapshot(_ input: [String: Any]) throws -> Snapshot {
        try requireAX()
        let id = try string(input, "observationId")
        guard let state = snapshots[id], Date().timeIntervalSince(state.created) <= maxAge else {
            if let state = snapshots[id] {
                try fail("stale_observation", "Observation \(id) is older than \(Int(maxAge)) s (observed \(Int(Date().timeIntervalSince(state.created))) s ago). Nothing was sent; observe again.")
            }
            if let used = retired[id] { try fail("stale_observation", used.message(id) { self.snapshots[$0] != nil }) }
            try fail("stale_observation", "Observation \(id) is not known to this session: it expired more than 10 minutes ago, came from another session or worker, or was never issued. Nothing was sent. Observe again (IDs come from macos_observe, an action's result or a window screenshot's captureId).")
        }
        guard let app = runningApplication(state.pid), !app.isTerminated else { try fail("app_terminated", "Observed process no longer exists") }
        guard (app.bundleIdentifier ?? "") == state.bundle else { try fail("app_changed", "Process \(state.pid) no longer reports the observed bundle ID \(state.bundle) (now \(app.bundleIdentifier ?? "none")). Observe again.") }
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
        if state.carried.contains(id), let before = item.frame {
            guard let now = frame(item.element), Worker.sameFrame(before, now) else {
                try fail("element_changed", "Element \(id) moved since it was observed (an earlier action changed the layout); observe again")
            }
        }
        return item.element
    }
    /// For a point refused outside the app: the screen point it names as pixels of the session's
    /// last screenshot of this app, when that is inside an observed window. Screenshot pixels passed
    /// as screen points landed on another app (smoke-1 on 6f91869, Anaconda a08d4ef6).
    func screenshotPixelHint(_ x: Double, _ y: Double, _ state: Snapshot) -> String {
        guard let capture = lastCapture, capture.frame.pid == state.pid, capture.imageWidth > 0, capture.imageHeight > 0,
              x >= 0, y >= 0, x <= Double(capture.imageWidth), y <= Double(capture.imageHeight) else { return "" }
        let point = CaptureSpace(bounds: capture.frame.bounds, width: capture.imageWidth, height: capture.imageHeight).point(x, y)
        guard state.windows.contains(where: { $0.contains(point) }) else { return "" }
        return " If (\(Worker.number(x)), \(Worker.number(y))) are pixels of the last screenshot of this app (\(capture.imageWidth)x\(capture.imageHeight)), they are the screen point (\(Int(point.x.rounded())), \(Int(point.y.rounded()))): actions take screen points, or that screenshot's captureId as observationId for its pixels."
    }
    func point(_ input: [String: Any], _ state: Snapshot, prefix: String = "") throws -> CGPoint {
        guard let x = input[prefix + "x"] as? Double, let y = input[prefix + "y"] as? Double, x.isFinite, y.isFinite else { try fail("invalid_coordinates", "Finite x/y coordinates are required") }
        let point = CGPoint(x: x, y: y)
        guard state.windows.contains(where: { $0.contains(point) }) else {
            // Name what is there instead (macOSWorld: clicks on the Dock from another app's observation).
            // Accessibility's hit test follows where input goes; window bounds do not (the Dock owns
            // large transparent windows). Ordinary windows are the fallback.
            // Inside a window of this app, whatever covers it (background targets are often behind
            // the user's app): the window changed since the observation.
            if windowInfo(state.pid).contains(where: { row in
                (row["bounds"] as? [String: Any]).flatMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) }?.contains(point) == true
            }) {
                try refuse("outside_app_window", "(\(Int(x)), \(Int(y))) is in a window of this app that moved, resized or opened after this observation. Nothing was sent; observe again.")
            }
            var owner: pid_t?
            var hit: AXUIElement?
            let systemWide = AXUIElementCreateSystemWide()
            // The system-wide element's timeout is the process-wide default: this hit test only.
            AXUIElementSetMessagingTimeout(systemWide, 0.5)
            defer { AXUIElementSetMessagingTimeout(systemWide, 0) }
            var hitPid: pid_t = 0
            if AXUIElementCopyElementAtPosition(systemWide, Float(x), Float(y), &hit) == .success, let hit = hit,
               AXUIElementGetPid(hit, &hitPid) == .success, hitPid > 0, hitPid != getpid() { owner = hitPid }
            else { owner = blockerScreenWindows().first { $0.layer == 0 && $0.alpha > 0.01 && $0.bounds.contains(point) && $0.pid != getpid() }?.pid }
            if owner == state.pid {
                // The Dock and similar system UI draw their items without a window they report.
                if state.windows.isEmpty, windowInfo(state.pid).isEmpty {
                    let name = runningApplication(state.pid)?.localizedName ?? state.bundle
                    try refuse("outside_app_window", "(\(Int(x)), \(Int(y))) is over \(name)'s own UI, which has no window to capture or click by coordinates. Nothing was sent. Use its elements from macos_observe {app: \"\(state.bundle)\"} instead (a Dock item: macos_click its element to open it, cua performSecondaryAction(index, \"AXShowMenu\") in js for its menu).")
                }
                try refuse("outside_app_window", "(\(Int(x)), \(Int(y))) is in a window of this app that moved, resized or opened after this observation. Nothing was sent; observe again.")
            }
            if let pid = owner {
                let identity = ProtectedSystemUI.identity(pid)
                try refuse("outside_app_window", "(\(Int(x)), \(Int(y))) is over \(identity.name) (\(identity.bundleId.isEmpty ? "pid \(pid)" : identity.bundleId)), not inside an observed window of this app. Nothing was sent. To act there, observe \(identity.name) and use its observationId.\(screenshotPixelHint(x, y, state))")
            }
            try refuse("outside_app_window", "Coordinates must lie inside an observed app window. Nothing was sent.\(screenshotPixelHint(x, y, state))")
        }
        return point
    }
    func requireForeground(_ state: Snapshot) throws {
        guard FrontApp.isFront(state.pid) else {
            // Single tools turn delivery "foreground" into a lease (foregroundDelivery); this is a
            // batch step, or the app left the front in between.
            try refuse("foreground_required", ForegroundPolicy.shared.mode == .never
                ? "delivery \"foreground\" needs the app in front, and the user's foreground policy is \"never\". Nothing was sent. Use delivery \"background\" (the default)."
                : "delivery \"foreground\" needs the app in front. Nothing was sent. As a single tool, delivery \"foreground\" (or foreground: \"lease\") brings it to the front for the action; in a batch, use delivery \"background\".")
        }
    }
    func syntheticActivation(_ state: Snapshot, active: Bool) throws {
        // The reference service sends only this PID-local key-focus event (type 21, subtype 0x8000,
        // no flags, window or timestamp; SkyComputerUseService 0x10072d378/0x10072d500). An
        // appKitDefined applicationActivated event was tried here before: it left the app unable to
        // run menu shortcuts after the user brought it to the front, so their ⌘V/⌘C played the
        // alert sound instead (artifacts/review-20261015T172949Z, probe-synthact).
        guard let type = NSEvent.EventType(rawValue: 21), let focus = NSEvent.otherEvent(with: type,
            location: .zero, modifierFlags: [], timestamp: 0,
            windowNumber: 0, context: nil, subtype: active ? Int16(bitPattern: 0x8000) : 0x4000,
            data1: 0, data2: 0)?.cgEvent else { try fail("activation_event_failed", "Unable to construct the key-focus event") }
        focus.postToPid(state.pid)
        usleep(40_000)
    }
    func keyEvent(_ code: CGKeyCode, _ down: Bool, _ flags: CGEventFlags, _ pid: pid_t, modifier: Bool = false) throws {
        if down { try checkAction() }
        guard let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) else { try fail("event_creation_failed", "Could not construct keyboard event") }
        event.flags = flags
        if modifier { event.type = .flagsChanged }
        event.postToPid(pid)
    }
    func hold(_ milliseconds: Double) throws {
        guard milliseconds.isFinite, milliseconds >= 0, milliseconds <= 120000 else { try fail("invalid_duration", "durationMs must be between 0 and 120000") }
        let deadline = Date().addingTimeInterval(milliseconds / 1000)
        while Date() < deadline {
            try checkAction()
            RunLoop.current.run(until: min(deadline, Date().addingTimeInterval(0.01)))
        }
    }
    func heldKey(_ key: String?, pid: pid_t) throws -> (CGEventFlags, () -> Void) {
        guard let key = key, !key.isEmpty else { return ([], {}) }
        try refuseSecureFocus(pid)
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
            for (code,flag) in keys {
                var nextFlags = flags
                if let flag = flag { nextFlags.insert(flag) }
                try keyEvent(code,true,nextFlags,pid,modifier:flag != nil)
                flags = nextFlags; pressed.append((code,flag))
            }
        } catch { release(); throw error }
        return (flags, release)
    }
    func pressKey(_ key: String, _ pid: pid_t, durationMs: Double = 0, useMenu: Bool = true, foreground: Bool = false) throws {
        try refuseSecureFocus(pid)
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
                        try checkAction()
                        try axCheck(AXUIElementSetAttributeValue(field, kAXSelectedTextRangeAttribute as CFString, value), "select all")
                        return
                    }
                }
            }
        }
        // An app in front receives keys exactly like a hardware keyboard, so shortcuts, default
        // buttons and Escape behave normally.
        if foreground { try sessionKey(parts, pid: pid); return }
        // Key events posted to a background process are never treated as key equivalents: a
        // shortcut without a menu command, or any key with nothing focused, only plays the alert sound.
        // A matching menu command runs through AXPress (AppKit gives menus precedence over key
        // bindings, so this also covers ⌘/⌃ chords of editing keys); see docs/features/ax-actions.md.
        let commandChord = !Set(parts.dropLast()).isDisjoint(with: ["cmd", "command", "meta", "super", "ctrl", "control"])
        let shortcut = commandChord && !editingKeys.contains(last)
        if commandChord, useMenu {
            switch try menuShortcut(parts, pid: pid) {
            case .pressed: return
            case .disabled(let path) where shortcut:
                try refuse("shortcut_disabled", "\(key) is \(path.joined(separator: " > ")), which the app reports disabled; nothing was sent. A background app validates menus without a key window, so commands that act on its focused content stay disabled until it is in front. \(ForegroundPolicy.shared.frontRoute)")
            default: break
            }
        }
        if shortcut {
            try refuse("shortcut_requires_foreground", "No menu command matches \(key), and a background app would only play the alert sound for it. Nothing was sent. \(ForegroundPolicy.shared.frontRoute)")
        }
        guard focusedElement(pid) != nil else { try refuse("no_key_focus", "Nothing in the app has keyboard focus, so the key would only play the alert sound. Nothing was sent; click or focus a control first.") }
        try sendKey(parts, pid)
    }
    /// Keys that text views handle through key bindings (with or without modifiers).
    let editingKeys: Set<String> = ["left", "right", "up", "down", "home", "end", "pageup", "pagedown", "backspace", "delete", "forwarddelete", "return", "enter", "tab", "escape", "esc", "space"]
    func sendKey(_ parts: [String], _ pid: pid_t) throws {
        guard let last = parts.last, keyCodes[last] != nil else { try fail("unsupported_key", "Unsupported key \(parts.last ?? "")") }
        for modifier in parts.dropLast() where !["cmd", "command", "meta", "super", "shift", "ctrl", "control", "alt", "option"].contains(modifier) {
            try fail("invalid_modifier", "Unknown modifier \(modifier)")
        }
        let (_, release) = try heldKey(parts.joined(separator: "+"), pid: pid)
        defer { release() }
    }
    /// The element that would receive a key, or nil when only the window/app itself would (which
    /// makes AppKit play the alert sound for an unhandled key).
    func focusedElement(_ pid: pid_t) -> AXUIElement? {
        let root = AXUIElementCreateApplication(pid)
        if let focused = attribute(root, kAXFocusedUIElementAttribute), CFGetTypeID(focused) == AXUIElementGetTypeID() {
            let element = unsafeBitCast(focused, to: AXUIElement.self)
            if ![kAXWindowRole, kAXApplicationRole].contains(textAttribute(element, kAXRoleAttribute)) { return element }
        }
        // Chromium/Electron report no app-level focus while in the background, but the element with
        // keyboard focus inside the window still reports AXFocused.
        var found: AXUIElement?
        var budget = 3000
        let deadline = Date().addingTimeInterval(0.5)
        func visit(_ element: AXUIElement, _ depth: Int) {
            budget -= 1
            guard budget > 0, depth < 60, Date() < deadline else { return }
            if depth > 0, attribute(element, kAXFocusedAttribute) as? Bool == true { found = element }
            for child in attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] { visit(child, depth + 1) }
        }
        for name in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
            guard found == nil, let window = attribute(root, name), CFGetTypeID(window) == AXUIElementGetTypeID() else { continue }
            visit(unsafeBitCast(window, to: AXUIElement.self), 0)
        }
        return found
    }
    /// Background text entry: insert at the focused element's caret through AX when it supports it
    /// (no key events, so no alert sound; also reaches Chromium/Electron inputs), otherwise type keys.
    func typeText(_ text: String, pid: pid_t, foreground: Bool) throws {
        guard let element = focusedElement(pid) else { try refuse("no_text_focus", "Nothing in the app has keyboard focus, so typing would only play the alert sound. Nothing was typed; click or focus a text field first.") }
        guard !secure(element) else { try fail("secure_field", "Text input into secure fields is not supported") }
        if typesLines(text, into: element, pid: pid) { try typeLines(text, pid: pid); return }
        if typesFields(text, into: element) { try typeFields(text, from: element, pid: pid); return }
        if !foreground, try insertText(text, into: element) { return }
        try sendText(text, pid: pid)
    }
    /// Line breaks into an AppKit text area are typed like a person types them: each line as key
    /// events and each break as the Return key. Rich-text editors style paragraphs on Return (a
    /// new note's first line is Notes' Title); a break inside inserted text or a key event's string
    /// arrives as text instead (macOSWorld 12c3de99, a1b99040; docs/features/tool-loop.md, 11i).
    func typesLines(_ text: String, into element: AXUIElement, pid: pid_t) -> Bool {
        (text.contains("\n") || text.contains("\r")) && textAttribute(element, kAXRoleAttribute) == kAXTextAreaRole
            && PointerPolicy.kind(runningApplication(pid)) == .appkit
    }
    func typeLines(_ text: String, pid: pid_t) throws {
        let lines = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n").components(separatedBy: "\n")
        for (index, line) in lines.enumerated() {
            if index > 0 { try checkAction(); try sendKey(["return"], pid) }
            if !line.isEmpty { try sendText(line, pid: pid) }
        }
    }
    /// A tab or line break typed into a one-line field is the Tab or Return key, as on a keyboard:
    /// a spreadsheet cell moves on to the next cell or row, a form to its next field. Inserted as
    /// text, LibreOffice Calc kept "Total\t=SUM(…)\t…" in one cell (OSWorld 0a2e43bf;
    /// docs/features/native-actions.md, section 8).
    func typesFields(_ text: String, into element: AXUIElement) -> Bool {
        text.contains(where: { $0 == "\t" || $0 == "\n" || $0 == "\r" })
            && [kAXTextFieldRole, kAXComboBoxRole, "AXSearchField"].contains(textAttribute(element, kAXRoleAttribute))
    }
    func typeFields(_ text: String, from element: AXUIElement, pid: pid_t) throws {
        let normalized = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        // A line break before the end presses Return mid-text, which can send a message or submit a
        // form and type the rest wherever focus lands: only a grid cell moves on to the next row
        // (review of 90cee1b). A trailing one is Return, as before.
        if normalized.dropLast().contains("\n"), !gridCell(element) {
            try refuse("invalid_input", "The text has a line break before its end, and the focused element is a one-line field, where it would press Return (send or submit) and type the rest wherever focus lands. Nothing was typed. Type the parts separately, and press Return with macos_press_key when you mean it.")
        }
        let window = windowOf(element)
        var focused = element
        var run = "", typed = 0
        let characters = Array(normalized)
        for (index, character) in characters.enumerated() {
            guard character == "\t" || character == "\n" else { run.append(character); continue }
            if !run.isEmpty {
                try sendText(run, pid: pid)
                typed += run.count
                // Typing can move focus itself (Calc edits a cell in a new text area): the key's own
                // move is measured from where focus is once the run has arrived.
                focused = try focusAfterText(run, pid: pid) ?? focused
                run = ""
            }
            try checkAction()
            let key = character == "\t" ? "Tab" : "Return"
            try sendKey([character == "\t" ? "tab" : "return"], pid)
            typed += 1
            guard index < characters.count - 1 else { break }
            // The key moves focus asynchronously. The rest is typed only once focus has settled on
            // another editable, non-secure element of the same window; anything else stops here
            // with nothing more sent (review of 90cee1b).
            func stop(_ code: String, _ why: String) -> Failure {
                Failure(code: code, message: "\(key) \(why), so the rest of the text was not typed (\(typed) of \(normalized.count) characters were). Observe before deciding what to do; do not replay.", details: ["typedCharacters": typed, "totalCharacters": normalized.count])
            }
            let deadline = Date().addingTimeInterval(1)
            var now = focusedElement(pid)
            while now.map({ CFEqual($0, focused) }) ?? true, Date() < deadline {
                try hold(20)
                now = focusedElement(pid)
            }
            guard let current = now, !CFEqual(current, focused) else { throw stop("focus_not_moved", "did not move keyboard focus within 1 s") }
            if secure(current) { throw stop("secure_field", "moved keyboard focus to a secure field; text input into secure fields is not supported") }
            guard editableText(current), let here = window, let there = windowOf(current), CFEqual(here, there) else {
                throw stop("focus_unconfirmed", "moved keyboard focus to an element that is not an editable field of the same window")
            }
            focused = current
        }
        if !run.isEmpty { try sendText(run, pid: pid) }
    }
    /// The focused element once it shows the typed run (0.5 s at most; its value may be unreadable
    /// or changed by the app, then whatever has focus at the end).
    func focusAfterText(_ run: String, pid: pid_t) throws -> AXUIElement? {
        let deadline = Date().addingTimeInterval(0.5)
        var now = focusedElement(pid)
        while Date() < deadline {
            if let current = now, let value = stringValue(current), value.contains(run) { return current }
            try hold(15)
            now = focusedElement(pid)
        }
        return now
    }
    /// A spreadsheet cell: Return moves to the next row there (Calc lists cells in an AXTable).
    func gridCell(_ element: AXUIElement) -> Bool {
        if textAttribute(element, kAXRoleAttribute) == kAXCellRole { return true }
        guard let parent = attribute(element, kAXParentAttribute), CFGetTypeID(parent) == AXUIElementGetTypeID() else { return false }
        return [kAXTableRole, "AXGrid"].contains(textAttribute(unsafeBitCast(parent, to: AXUIElement.self), kAXRoleAttribute))
    }
    /// A field that takes typed text.
    func editableText(_ element: AXUIElement) -> Bool {
        // Text roles, or an element whose text selection can be set (a web contenteditable area).
        // A settable AXValue alone is no text: a checkbox or slider has one, and a space toggles
        // the checkbox (review of eabeb57).
        [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole].contains(textAttribute(element, kAXRoleAttribute))
            || AXActionSupport.settable(element, kAXSelectedTextRangeAttribute)
    }
    /// The element's window: AXWindow, else the nearest ancestor that is one.
    func windowOf(_ element: AXUIElement) -> AXUIElement? {
        if let window = attribute(element, kAXWindowAttribute), CFGetTypeID(window) == AXUIElementGetTypeID() { return unsafeBitCast(window, to: AXUIElement.self) }
        var current = element
        for _ in 0..<40 {
            if [kAXWindowRole, kAXSheetRole].contains(textAttribute(current, kAXRoleAttribute)) { return current }
            guard let parent = attribute(current, kAXParentAttribute), CFGetTypeID(parent) == AXUIElementGetTypeID() else { return nil }
            current = unsafeBitCast(parent, to: AXUIElement.self)
        }
        return nil
    }
    // findMenuItem/menuShortcut live in AXActions.swift.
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
            try checkAction()
            for down in [true, false] {
                guard let event = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down) else { try fail("event_creation_failed", "Could not create text event") }
                event.flags = []
                chunk.withUnsafeBufferPointer { event.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: $0.baseAddress!) }
                event.postToPid(pid)
            }
        }
    }
    func replaceFocusedSelection(_ text:String, pid:pid_t) throws -> Bool {
        guard let field = focusedElement(pid) else { return false }
        guard !secure(field) else { try fail("secure_field","Pasting into secure fields is not supported") }
        return try insertText(text, into: field)
    }
    /// Replaces the element's selection with text through AX and confirms the value changed.
    /// Chromium accepts AXSelectedText without applying it to an inactive window, so a confirmed
    /// whole-value replacement at the caret (which fires the page's input event) is the fallback.
    /// An insert the app answers late still lands, so no other route runs before `awaitInsert` has
    /// confirmed it did not (docs/features/native-actions.md, section 8): a fallback after a late
    /// insert typed the text twice. Returns false only when nothing can have been applied.
    func insertText(_ text: String, into field: AXUIElement) throws -> Bool {
        try checkAction()
        let readable = stringValue(field)
        var settable: DarwinBoolean = false
        if AXUIElementIsAttributeSettable(field, kAXSelectedTextAttribute as CFString, &settable) == .success, settable.boolValue {
            let code = AXUIElementSetAttributeValue(field, kAXSelectedTextAttribute as CFString, text as CFString)
            if code == .success || code == .cannotComplete, try awaitInsert(text, field, code: code, before: readable) { return true }
        }
        guard let before = readable, [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole].contains(textAttribute(field, kAXRoleAttribute)),
              AXUIElementIsAttributeSettable(field, kAXValueAttribute as CFString, &settable) == .success, settable.boolValue else { return false }
        var range = CFRange(location: (before as NSString).length, length: 0)
        if let selected = attribute(field, kAXSelectedTextRangeAttribute), CFGetTypeID(selected) == AXValueGetTypeID() {
            AXValueGetValue(unsafeBitCast(selected, to: AXValue.self), .cfRange, &range)
        }
        let value = before as NSString
        guard range.location >= 0, range.length >= 0, range.location + range.length <= value.length else { return false }
        let replacement = value.replacingCharacters(in: NSRange(location: range.location, length: range.length), with: text)
        try checkAction()
        try axCheck(AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString, replacement as CFString), "insert text value")
        var cursor = CFRange(location: range.location + (text as NSString).length, length: 0)
        if let selection = AXValueCreate(.cfRange, &cursor) { try checkAction(); _ = AXUIElementSetAttributeValue(field, kAXSelectedTextRangeAttribute as CFString, selection) }
        return textAttribute(field, kAXValueAttribute) != before
    }
    func paste(_ input: [String: Any], pid: pid_t, foreground: Bool) throws -> [String: Any] {
        guard let text = input["text"] as? String else { try fail("invalid_input", "text must be a string") }
        let format = input["format"] as? String ?? "text"
        guard ["text", "md", "html"].contains(format) else { try fail("invalid_format", "paste format must be text, md, or html") }
        // Editable AX selections work without a real key window and avoid
        // stale menu validation. Unsupported/rich editors retain clipboard input.
        if format == "text", try replaceFocusedSelection(text,pid:pid) { return ["delivery": "accessibility"] }
        try refuseSecureFocus(pid)
        // macOS does not run a background app's Paste command for synthetic key events, and its AX
        // menu items stay disabled until the app validates them, so formatted content needs the app
        // in front. Plain text without AX insertion is typed instead.
        guard foreground else {
            if format == "text" { try sendText(text, pid: pid); return ["delivery": "keyboard"] }
            try fail("rich_paste_requires_foreground", "Formatted paste is only delivered to the frontmost app. Nothing was pasted. Paste plain text, or retry with {foreground: \"lease\"} if the user's foreground policy allows it (now \"\(ForegroundPolicy.shared.mode.rawValue)\").")
        }
        try ForegroundPolicy.shared.authorizeForegroundInput("formatted paste in front")
        var values: [NSPasteboard.PasteboardType: Data] = [.string: Data(text.utf8)]
        if format == "md" {
            let attributed = try markdownText(text)
            values[.string] = Data(attributed.string.utf8)
            values[.rtf] = try attributed.data(from: NSRange(location:0,length:attributed.length),documentAttributes:[.documentType:NSAttributedString.DocumentType.rtf])
        } else if format == "html" { values[.html] = Data(text.utf8) }
        let root = AXUIElementCreateApplication(pid)
        guard let value = attribute(root, kAXFocusedUIElementAttribute), CFGetTypeID(value) == AXUIElementGetTypeID(),
              let before = focusedTextState(pid) else { try fail("paste_focus_unavailable", "Cannot verify the focused editor; nothing was pasted") }
        let focused = unsafeBitCast(value, to: AXUIElement.self)
        let changes = try UIChanges(pid: pid)
        changes.watch(root, role: kAXApplicationRole)
        changes.watch(focused, role: textAttribute(focused, kAXRoleAttribute))
        defer { changes.stop() }
        let lease = try PasteboardLease(values: values, check: checkAction)
        defer { _ = try? lease.finish() }
        try lease.checkActive()
        try sessionKey(["cmd", "v"], pid: pid)
        // Without a data request delivery must be confirmed within 2 s. Once the app has requested
        // the data, a slow app (an HTML import on a loaded or virtual Mac) gets up to 5 s in all to
        // change the editor and go quiet.
        let started = Date()
        var busyReads = 0
        var previous = before
        var generation = changes.generation
        var lastChange = Date()
        var changed = false
        var confirmed = false
        while Date() < started.addingTimeInterval(lease.providedTypes.isEmpty ? 2 : 5) {
            RunLoop.current.run(until: Date().addingTimeInterval(0.02))
            try checkAction(); try lease.checkActive()
            let front = NSWorkspace.shared.frontmostApplication
            var focusedValue: CFTypeRef?
            let focusRead = AXUIElementCopyAttributeValue(root, kAXFocusedUIElementAttribute as CFString, &focusedValue)
            // An app busy applying the paste (an HTML import runs WebKit on its main thread) cannot
            // answer Accessibility for a while; that is not a focus change. Keep waiting.
            if front?.processIdentifier == pid, focusRead == .cannotComplete { busyReads += 1; lastChange = Date(); continue }
            let focusedNow = focusRead == .success ? focusedValue : nil
            guard front?.processIdentifier == pid, let current = focusedNow, CFEqual(current, focused) else {
                // Which check failed, so the caller (and E2E evidence) can tell an app switch from a focus move.
                let now = focusedNow.flatMap { CFGetTypeID($0) == AXUIElementGetTypeID() ? unsafeBitCast($0, to: AXUIElement.self) : nil }
                throw Failure(code: "paste_focus_changed", message: "Focus changed during paste; delivery is uncertain. Observe before deciding what to do; do not replay automatically.",
                              details: ["frontmostPid": Int(front?.processIdentifier ?? 0), "frontmostBundleId": front?.bundleIdentifier ?? "", "targetPid": Int(pid),
                                        "focusedRole": now.flatMap { textAttribute($0, kAXRoleAttribute) } ?? "none",
                                        "expectedRole": textAttribute(focused, kAXRoleAttribute) ?? "unknown",
                                        "elapsedMs": Int(Date().timeIntervalSince(started) * 1000), "axError": Int(focusRead.rawValue)])
            }
            // Unreadable for now (busy): the deadline below still ends an editor that never answers.
            guard let state = focusedTextState(pid) else { busyReads += 1; lastChange = Date(); continue }
            if state != previous || changes.generation != generation {
                lastChange = Date(); previous = state; generation = changes.generation
            }
            changed = changed || state != before
            // A clipboard manager can request data too. Require both a provider read and a
            // changed editor; neither alone certifies delivery. Quiet time is reset by AX events.
            confirmed = changed && !lease.providedTypes.isEmpty
            if confirmed, Date().timeIntervalSince(lastChange) >= 0.2 {
                let restored = try lease.finish()
                return ["delivery": "clipboard", "providedTypes": lease.providedTypes.sorted(),
                    "editorChanged": true, "quietMs": 200, "notifications": changes.generation,
                    "clipboardRestoration": restored]
            }
        }
        let timing: [String: Any] = ["elapsedMs": Int(Date().timeIntervalSince(started) * 1000), "notifications": changes.generation,
            "msSinceLastChange": Int(Date().timeIntervalSince(lastChange) * 1000), "editorChanged": changed, "providedTypes": lease.providedTypes.sorted(),
            "busyReads": busyReads]
        if confirmed { throw Failure(code: "paste_ui_not_settled", message: "Paste changed the editor, but its UI did not settle within 5 seconds. Observe the result; do not replay automatically.", details: timing) }
        throw Failure(code: "paste_not_confirmed", message: "A clipboard read and editor change were not both confirmed within \(lease.providedTypes.isEmpty ? 2 : 5) seconds. Observe the result; do not replay automatically.", details: timing)
    }
    /// Markdown inline styles as font traits. AttributedString(markdown:) only records presentation
    /// intents, which RTF drops, so emphasis would otherwise paste as plain text.
    func markdownText(_ text: String) throws -> NSAttributedString {
        let parsed = try AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))
        let result = NSMutableAttributedString(string: String(parsed.characters))
        let base = NSFont.systemFont(ofSize: NSFont.systemFontSize)
        var location = 0
        for run in parsed.runs {
            let range = NSRange(location: location, length: String(parsed[run.range].characters).utf16.count)
            location += range.length
            var font = base
            if let intent = run.inlinePresentationIntent {
                if intent.contains(.code) { font = .monospacedSystemFont(ofSize: base.pointSize, weight: .regular) }
                var traits: NSFontDescriptor.SymbolicTraits = []
                if intent.contains(.stronglyEmphasized) { traits.insert(.bold) }
                if intent.contains(.emphasized) { traits.insert(.italic) }
                if !traits.isEmpty { font = NSFont(descriptor: font.fontDescriptor.withSymbolicTraits(traits), size: font.pointSize) ?? font }
                if intent.contains(.strikethrough) { result.addAttribute(.strikethroughStyle, value: NSUnderlineStyle.single.rawValue, range: range) }
            }
            if let link = run.link { result.addAttribute(.link, value: link, range: range) }
            result.addAttribute(.font, value: font, range: range)
        }
        return result
    }
    func focusedTextState(_ pid: pid_t) -> String? {
        let root = AXUIElementCreateApplication(pid)
        guard let focused = attribute(root, kAXFocusedUIElementAttribute), CFGetTypeID(focused) == AXUIElementGetTypeID() else { return nil }
        let element = unsafeBitCast(focused, to: AXUIElement.self)
        var range = CFRange()
        if let selected = attribute(element, kAXSelectedTextRangeAttribute), CFGetTypeID(selected) == AXValueGetTypeID() { AXValueGetValue(unsafeBitCast(selected, to: AXValue.self), .cfRange, &range) }
        return "\(textAttribute(element, kAXNumberOfCharactersAttribute))|\(range.location),\(range.length)|\(textAttribute(element, kAXValueAttribute).hashValue)"
    }
    /// Delivers a shortcut through the login session like a hardware keyboard. Only for an app the
    /// caller explicitly put in front: synthetic per-process key events are not treated as key
    /// equivalents, so menus never run them (and the unhandled key plays the alert sound).
    func sessionKey(_ parts: [String], pid: pid_t) throws {
        try ForegroundPolicy.shared.authorizeForegroundInput("keys to the app in front")
        guard FrontApp.isFront(pid) else { try refuse("foreground_required", "The app is no longer in front; nothing was sent") }
        guard let key = parts.last, let code = keyCodes[key] else { try fail("unsupported_key", "Unsupported key \(parts.last ?? "")") }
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
        let source = CGEventSource(stateID: .privateState)
        var flags: CGEventFlags = []
        var pressed: [(CGKeyCode, CGEventFlags)] = []
        func post(_ code: CGKeyCode, _ down: Bool, _ eventFlags: CGEventFlags, modifier: Bool) throws {
            if down {
                try checkAction()
                guard FrontApp.isFront(pid) else { try fail("foreground_changed", "The app left the foreground during input. Held modifiers are being released; observe before another action.") }
            }
            guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { try fail("event_creation_failed", "Could not construct keyboard event") }
            event.flags = eventFlags
            if modifier { event.type = .flagsChanged }
            event.post(tap: .cgSessionEventTap)
        }
        // Press and release modifiers like a keyboard; a key event that only carries a modifier flag
        // leaves that modifier latched in the session's state. Release even after a failure.
        defer { for (code, flag) in pressed.reversed() { flags.remove(flag); try? post(code, false, flags, modifier: true) } }
        for (code, flag) in held {
            let nextFlags = flags.union(flag)
            try post(code, true, nextFlags, modifier: true)
            flags = nextFlags; pressed.append((code, flag))
        }
        try post(code, true, flags, modifier: false)
        defer { try? post(code, false, flags, modifier: false) }
    }
    func refuseSecureFocus(_ pid: pid_t) throws {
        if let focused = focusedElement(pid), secure(focused) {
            try fail("secure_field", "Text input into secure fields is not supported")
        }
    }
    func mouse(_ point: CGPoint, type: CGEventType, button: CGMouseButton, count: Int, pid: pid_t, flags: CGEventFlags = []) throws {
        if ![CGEventType.leftMouseUp, .rightMouseUp, .otherMouseUp].contains(type) { try checkAction() }
        if warpPointer {
            CGWarpMouseCursorPosition(point)
            CGAssociateMouseAndMouseCursorPosition(1)
            pointer.movedPointer = true
        }
        let windows = windowInfo(pid, cached: true)
        let window = capturedWindow(containing: point, in: windows) ?? modalAwareWindow(containing: point, in: windows) ?? windows.first
        let windowId = window?["windowId"] as? Int ?? 0
        try primePointerIfNeeded(type, pid: pid, window: window)
        guard let cocoaType = NSEvent.EventType(rawValue: UInt(type.rawValue)),
              let event = NSEvent.mouseEvent(with: cocoaType, location: point, modifierFlags: [],
                  timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: windowId,
                  context: nil, eventNumber: eventNumber, clickCount: count, pressure: 1)?.cgEvent else { try fail("event_creation_failed", "Could not construct mouse event") }
        eventNumber += 1
        event.flags = flags
        event.location = point
        event.setIntegerValueField(.mouseEventButtonNumber, value: Int64(button.rawValue))
        event.setIntegerValueField(.mouseEventSubtype, value: 3)
        // ⌘ is off by default: it changes the click's meaning (list toggle, link in a new tab) and was
        // not needed to keep background apps inactive (PointerRoute.swift, docs/features/chromium-input.md).
        if pointer.backgroundCommand, NSWorkspace.shared.frontmostApplication?.processIdentifier != pid { event.flags.insert(.maskCommand) }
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
        try postPointer(event, pid: pid)
    }
    /// The action would post pointer events to an app that reads the real pointer (GlobalPointerApps):
    /// a coordinate click, a click on an element without AXPress that is not a text-like element it
    /// focuses, a right-click, a drag, a scroll, or a context menu opened by a right-click.
    func pointerInputToGlobalPointerApp(_ input: [String: Any], _ state: Snapshot) -> Bool {
        let operation = input["operation"] as? String ?? ""
        guard ["click", "drag", "scroll", "context_menu"].contains(operation), GlobalPointerApps.uses(runningApplication(state.pid)) else { return false }
        let element = input["elementId"] != nil ? try? target(input, state) : nil
        switch operation {
        case "click":
            let special = (input["button"] as? String ?? "left") != "left" || (input["count"] as? Int ?? 1) != 1 || input["key"] != nil || (input["durationMs"] as? Double ?? 0) > 0
            guard let element = element, !special else { return true }
            return !actions(element).contains(kAXPressAction) && !focusableTextElement(element)
        case "context_menu":
            let method = input["menuMethod"] as? String ?? "auto"
            return method == "right_click" || !(element.map { actions($0).contains("AXShowMenu") } ?? false)
        default: return true
        }
    }
    func focusableTextElement(_ element: AXUIElement) -> Bool {
        [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole, "AXSearchField", kAXCellRole].contains(textAttribute(element, kAXRoleAttribute))
            && AXActionSupport.settable(element, kAXFocusedAttribute)
    }
    /// The app's window that covers this action's point above the screenshot's window, if any.
    func windowCoveringCapture(at point: CGPoint, pid: pid_t) -> BlockerScreenWindow? {
        guard let id = captureWindow else { return nil }
        let rows = blockerScreenWindows().filter { $0.pid == pid && $0.layer == 0 && $0.bounds.contains(point) }
        guard let index = rows.firstIndex(where: { $0.id == id }), index > 0 else { return nil }
        return rows.first
    }
    /// The screenshot's window, when this action's point came from its image and lies in it.
    func capturedWindow(containing point: CGPoint, in windows: [[String: Any]]) -> [String: Any]? {
        guard let id = captureWindow else { return nil }
        return windows.first { row in
            (row["windowId"] as? Int) == id
                && ((row["bounds"] as? [String: Any]).flatMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) }?.contains(point) ?? false)
        }
    }
    func windowLocal(_ point: CGPoint, bounds: CGRect, pid: pid_t) -> CGPoint {
        // CGEventSetWindowLocation uses top-left coordinates. AppKit performs
        // its own conversion to locationInWindow; pre-flipping inverts input.
        return CGPoint(x: point.x - bounds.minX, y: point.y - bounds.minY)
    }
    func routeScroll(_ event: CGEvent, point: CGPoint, pid: pid_t) throws {
        let windows = windowInfo(pid, cached: true)
        let window = capturedWindow(containing: point, in: windows) ?? modalAwareWindow(containing: point, in: windows) ?? windows.first
        guard let window = window, let id = window["windowId"] as? Int,
              let bounds = window["bounds"] as? [String: Any], let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { try fail("window_not_found", "No window for scroll delivery") }
        event.location = point
        if warpPointer {
            CGWarpMouseCursorPosition(point)
            CGAssociateMouseAndMouseCursorPosition(1)
            pointer.movedPointer = true
        }
        event.setIntegerValueField(.eventTargetUnixProcessID, value: Int64(pid))
        event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(id))
        event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(id))
        if let windowField = CGEventField(rawValue: 51) { event.setIntegerValueField(windowField, value: Int64(id)) }
        typealias SetWindowLocation = @convention(c) (CGEvent, CGPoint) -> Void
        guard let handle = dlopen(nil, RTLD_LAZY) else { try fail("window_routing_unavailable", "Cannot load macOS event routing") }
        defer { dlclose(handle) }
        guard let symbol = dlsym(handle, "CGEventSetWindowLocation") else { try fail("window_routing_unavailable", "macOS does not expose window-local event routing") }
        unsafeBitCast(symbol, to: SetWindowLocation.self)(event, windowLocal(point, bounds: rect, pid: pid))
        try checkAction()
        event.postToPid(pid)
    }
    /// A foreground lease (ForegroundLease.swift) holds the lock from its snapshot to its restore
    /// and runs the wrapped action inside it; the guard adds its user-input check to every checkpoint.
    var actionLockHeld = false
    var actionLockFD: Int32 = -1
    var actionGuard: (() throws -> Void)?
    /// Pointer events of this action move the hardware pointer first (GlobalPointerApps, in front).
    var warpPointer = false
    /// The window of the screenshot this action's coordinates came from (screenCoordinates).
    var captureWindow: Int?
    /// The main-thread request this worker is running (WorkerMain.response): the lock's holder record.
    var requestInfo: RequestInfo?
    func withActionLock<T>(_ body: () throws -> T) throws -> T {
        if actionLockHeld { return try body() }
        let directory = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Caches/macos-computer-use")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let fd = open(directory.appendingPathComponent("action.lock").path, O_CREAT | O_RDWR | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { try fail("lock_failed", "Cannot open action lock") }
        defer { close(fd) }
        if flock(fd, LOCK_EX | LOCK_NB) != 0 {
            // Name the holder; one that another process abandoned past its deadline is ended
            // (docs/features/worker-health.md, items 9 and 10).
            let details = ActionLockHolder.details(ActionLockHolder.read(fd))
            guard let stale = ActionLockHolder.abandoned(details), ActionLockHolder.breakLock(fd, holder: stale) else {
                var message = "Another macOS Computer Use request is acting"
                if let details = details {
                    message += " (\(details["method"] as? String ?? "a request")\((details["client"] as? String).map { " for \($0)" } ?? ""), pid \(details["holderPid"] ?? 0), for \((details["heldMs"] as? Int ?? 0) / 1000) s)"
                    if let overdue = details["overdueMs"] as? Int { message += ", \(overdue / 1000) s past its deadline; a worker that stays stuck is restarted" }
                }
                throw Failure(code: "action_busy", message: message + ". Observe again later.", details: details)
            }
        }
        ActionLockHolder.write(fd, requestInfo)
        defer { ActionLockHolder.clear(fd); flock(fd, LOCK_UN) }
        actionLockHeld = true
        actionLockFD = fd
        defer { actionLockHeld = false; actionLockFD = -1 }
        return try body()
    }
    /// The process of the frontmost ordinary window under a screen point, or nil.
    static func windowOwner(at point: CGPoint) -> pid_t? {
        let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        for row in rows where (row[kCGWindowLayer as String] as? Int) == 0 {
            guard let bounds = (row[kCGWindowBounds as String] as? [String: Any]).flatMap({ CGRect(dictionaryRepresentation: $0 as CFDictionary) }),
                  bounds.contains(point), let pid = row[kCGWindowOwnerPID as String] as? Int else { continue }
            return pid_t(pid)
        }
        return nil
    }
    /// Where a click whose AXPress the element refused may go instead (review of 354cadd): the
    /// centre of a non-empty frame, on a display and inside the element's window, of an element
    /// that is not disabled, where a hit test finds that element or one of its descendants (not
    /// another element lying over it). Anything else keeps the refusal.
    func pressFallbackPoint(_ element: AXUIElement, pid: pid_t) -> CGPoint? {
        guard let rect = frame(element), rect.width >= 1, rect.height >= 1,
              attribute(element, kAXEnabledAttribute) as? Bool != false else { return nil }
        let center = CGPoint(x: rect.midX, y: rect.midY)
        var displays: UInt32 = 0
        guard CGGetDisplaysWithPoint(center, 0, nil, &displays) == .success, displays > 0 else { return nil }
        if let window = AXActionSupport.element(attribute(element, kAXWindowAttribute)), let bounds = frame(window), !bounds.contains(center) { return nil }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 1)
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(app, Float(center.x), Float(center.y), &hit) == .success, var current = hit else { return nil }
        for _ in 0..<32 {
            if CFEqual(current, element) { return center }
            guard let parent = AXActionSupport.element(attribute(current, kAXParentAttribute)) else { return nil }
            current = parent
        }
        return nil
    }
    /// After an Objective-C exception unwound a request (SafeReplies.swift), none of its Swift
    /// cleanups ran: the read budget's scope, the action lock, the activity indicator and the
    /// request's bookkeeping are put back here. Keys or buttons an input step held stay as they
    /// are (docs/features/worker-health.md, item 17).
    func recoverAfterException(feedbackDepth: Int) {
        AXReadBudget.abandon()
        if actionLockFD >= 0 {
            ActionLockHolder.clear(actionLockFD)
            flock(actionLockFD, LOCK_UN)
            close(actionLockFD)
            actionLockFD = -1
        }
        actionLockHeld = false
        feedback.unwind(to: feedbackDepth)
        requestInfo = nil
        progress.end()
        FocusGuard.shared.requestFinished(sessionID)
    }
    func checkAction() throws {
        try feedback.check()
        if isCancelled() { try fail("cancelled", "The client disconnected during input; held keys/buttons are being released") }
        try actionGuard?()
        if let state = actingSnapshot {
            try interventions.check(pid: state.pid, owner: sessionID, token: state.interventionToken, checkControl: feedback.check)
        }
    }
    /// macOS 14 delivers an unmodified background click to NSTableView without selecting its row.
    /// Adding Command changes the click's semantics. For a plain row/cell label, use the table's
    /// public AXSelectedRows instead; buttons, editors, modified and double clicks keep their routes.
    func selectBackgroundRow(at point: CGPoint, pid: pid_t) throws -> Bool {
        if #available(macOS 15.0, *) { return false }
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(AXUIElementCreateApplication(pid), Float(point.x), Float(point.y), &hit) == .success,
              let hit = hit, [kAXStaticTextRole, kAXCellRole, kAXRowRole].contains(textAttribute(hit, kAXRoleAttribute)) else { return false }
        var current: AXUIElement? = hit
        var row: AXUIElement?
        for _ in 0..<20 {
            guard let item = current else { break }
            let role = textAttribute(item, kAXRoleAttribute)
            if role == kAXRowRole { row = item }
            if [kAXTableRole, kAXOutlineRole].contains(role) {
                guard let row = row else { return false }
                var settable: DarwinBoolean = false
                guard AXUIElementIsAttributeSettable(item, kAXSelectedRowsAttribute as CFString, &settable) == .success, settable.boolValue else { return false }
                try checkAction()
                try axCheck(AXUIElementSetAttributeValue(item, kAXSelectedRowsAttribute as CFString, [row] as CFArray), "select background table row")
                return true
            }
            current = AXActionSupport.element(attribute(item, kAXParentAttribute))
        }
        return false
    }
    func act(_ input: [String: Any]) throws -> [String: Any] {
        return try withActionLock {
            let state = try validSnapshot(input)
            actingSnapshot = state
            defer { actingSnapshot = nil }
            // Windows on screen when this action starts: later ones are possible distractions.
            DistractionTracker.shared.noteAction(session: sessionID, pid: state.pid)
            try checkAction()
            let operation = try string(input, "operation")
            try enforceBlockers(state, input, operation: operation)
            pointer = try pointerPlan(input, pid: state.pid)
            defer { pointer = PointerPlan() }
            var pasteResult: [String: Any]?
            var extraResult: [String: Any]?
            let duration = input["durationMs"] as? Double ?? 0
            guard duration.isFinite, duration >= 0, duration <= 120000 else { try fail("invalid_duration", "durationMs must be between 0 and 120000") }
            // Pressing a Dock item opens its app or brings it to the front, which the user's foreground
            // policy decides; its menu (right-click, AXShowMenu) takes no focus (review of 56dc0c8).
            if input["elementId"] != nil, (operation == "click" && (input["button"] as? String ?? "left") == "left") || (operation == "secondary_action" && input["action"] as? String == kAXPressAction),
               let item = try? target(input, state), textAttribute(item, kAXRoleAttribute) == "AXDockItem" {
                let previous: NSRunningApplication?
                do { previous = try ForegroundPolicy.shared.authorizeActivation("pressing a Dock item") }
                catch let failure as Failure {
                    throw Failure(code: failure.code, message: "Pressing a Dock item opens its app or brings it to the front. \(failure.message)", details: failure.details, sentNothing: true)
                }
                // Allowed: the item's app, when it runs, comes forward like an explicit activation
                // (the focus guard lets it, and when_idle gives the user's app back at turn end).
                if let url = (attribute(item, kAXURLAttribute) as? URL) ?? (attribute(item, kAXURLAttribute) as? NSURL).map({ $0 as URL }),
                   let bundle = Bundle(url: url)?.bundleIdentifier,
                   let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first {
                    FocusGuard.shared.allowActivation(app.processIdentifier)
                    ForegroundPolicy.shared.didActivate(app, previous: previous, session: sessionID)
                }
            }
            let specialClick = (input["button"] as? String ?? "left") != "left" || (input["count"] as? Int ?? 1) != 1 || input["key"] != nil || duration > 0
            let axClick = try operation == "click" && input["elementId"] != nil && !specialClick && actions(target(input,state)).contains(kAXPressAction)
            // LibreOffice (VCL) places a click at the real pointer, not at the event's position, so a
            // click sent in the background lands wherever the user's pointer is (OSWorld 1334ca3e,
            // 0bf05a7d, 0a2e43bf). An element that takes focus (a sheet's cell) is focused through
            // Accessibility; other pointer input needs the app in front under a lease, which moves
            // the pointer for it and puts it back (docs/features/native-actions.md, section 11).
            let globalPointer = pointerInputToGlobalPointerApp(input, state)
            // Focusing is what a click does only for text-like elements (a cell, a field); a radio
            // button focused this way stays unselected (measured in LibreOffice's Zoom dialog).
            let focusClick = GlobalPointerApps.uses(runningApplication(state.pid)) && operation == "click" && input["elementId"] != nil && !axClick && !specialClick
                && ((try? target(input, state)).map(focusableTextElement) ?? false)
            // Moving the real pointer is foreground input: only under a lease (delivery "foreground"
            // always makes one for these actions, also for an app already in front), which applies
            // the user's foreground policy, watches their input and puts the pointer back (review
            // of 90cee1b).
            let pointerLeased = actionGuard != nil && NSWorkspace.shared.frontmostApplication?.processIdentifier == state.pid
            if globalPointer, !pointerLeased {
                throw Failure(code: "pointer_requires_foreground", message: "\(runningApplication(state.pid)?.localizedName ?? "This app") takes a click's position from the real mouse pointer, not from the event, so pointer input sent in the background lands wherever the pointer is. Nothing was sent. Click a cell or another focusable element by elementId (it is selected through Accessibility), use keys and macos_menu, or pass delivery \"foreground\": the pointer then moves to the point for the action and is put back, when the user's foreground policy allows it.", details: ["appKind": "global_pointer"], sentNothing: true)
            }
            captureWindow = input["captureWindowId"] as? Int
            defer { captureWindow = nil }
            // GTK takes a click in the topmost of the app's windows under the point, whatever window
            // the event names: a click in GIMP's Preferences, under its main window, opened the main
            // window's colour dialog (OSWorld fbb548ca). Raising it inside the action did not take
            // (GTK kept the main window key, measured); a raise before the screenshot does.
            if ["click", "drag"].contains(operation), let x = input["x"] as? Double, let y = input["y"] as? Double,
               GtkApps.uses(runningApplication(state.pid)), let cover = windowCoveringCapture(at: CGPoint(x: x, y: y), pid: state.pid), let captured = captureWindow {
                throw Failure(code: "window_covered", message: "Window \(cover.id)\(cover.name.isEmpty ? "" : " \"\(cover.name)\"") of the app covers this point above the screenshot's window \(captured), and this app (GTK) takes a click in the topmost of its windows there. Nothing was sent. Raise the screenshot's window first with macos_window {operation: \"raise\", windowId: \(captured)}, then take a new screenshot of it.", details: ["coveringWindowId": cover.id, "windowId": captured], sentNothing: true)
            }
            warpPointer = globalPointer && pointerLeased
            defer { warpPointer = false }
            try feedback.begin(app: runningApplication(state.pid)?.localizedName ?? state.bundle, operation: operation, session: sessionID, pid: state.pid)
            defer { feedback.finish() }
            let location: CGPoint?
            if input["elementId"] != nil, let rect = frame(try target(input, state)) { location = CGPoint(x: rect.midX, y: rect.midY) }
            else if input["x"] != nil { location = try point(input, state) }
            else { location = nil }
            if let location = location {
                let windows = windowInfo(state.pid, cached: true)
                let under = windows.first { row in
                    (row["bounds"] as? [String: Any]).flatMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) }?.contains(location) == true
                } ?? windows.first
                try feedback.move(to: location, above: under?["windowId"] as? Int)
                if operation == "click" { try feedback.press() }
            }
            try checkAction()
            let needsEvents = ["type_text", "press_key", "paste", "scroll", "drag", "move", "context_menu"].contains(operation) || (operation == "click" && !axClick && !focusClick)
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
            try checkAction()
            switch operation {
            case "click", "secondary_action":
                if operation == "secondary_action" || axClick {
                    let element = try target(input, state)
                    let action = operation == "click" ? kAXPressAction : try string(input, "action")
                    guard actions(element).contains(action) else { try fail("unsupported_action", "Element does not expose \(action); use an observed coordinate if appropriate") }
                    try checkAction()
                    // The effect check reads this element with a 0.5 s timeout (Effects.swift), and the
                    // timeout belongs to the element reference: a press the app takes longer to handle
                    // (a dialog opening) answered -25204 although it happened. The action gets 3 s.
                    AXUIElementSetMessagingTimeout(element, 3)
                    let code = AXUIElementPerformAction(element, action as CFString)
                    // -25204: the app did not answer in time (busy), so the press may still land. A
                    // single tool waits briefly and reports what changed (Effects.swift) instead of
                    // failing; a batch stops as before (docs/features/tool-loop.md, section 11j).
                    if code == .cannotComplete, input["reportLateAction"] as? Bool == true {
                        try hold(500)
                        extraResult = ["lateAction": ["action": action, "axError": Int(code.rawValue)]]
                    } else if code == .failure || code == .actionUnsupported, action == kAXPressAction, operation == "click",
                              !GlobalPointerApps.uses(runningApplication(state.pid)), let location = pressFallbackPoint(element, pid: state.pid) {
                        // The app refused the press or does not support it on this element, so it did
                        // not happen: click its centre with the pointer, as for an element without
                        // AXPress (Disk Utility -25205, smoke-2 878dd2c5). An app that clicks at the
                        // real pointer (LibreOffice) is told instead, below.
                        try mouse(location, type: .leftMouseDown, button: .left, count: 1, pid: state.pid, flags: [])
                        defer { try? mouse(location, type: .leftMouseUp, button: .left, count: 1, pid: state.pid, flags: []) }
                        try hold(50)
                        extraResult = ["pressFallback": ["axError": Int(code.rawValue), "route": "pointer", "x": location.x, "y": location.y]]
                    } else if code == .failure || code == .actionUnsupported, action == kAXPressAction, let rect = frame(element) {
                        // The app refused the press (Contacts' fields; round 2, 9e632e2e; Shortcuts'
                        // -25205, 2131d094; docs/features/tool-loop.md, sections 11ai and 12d): name
                        // the pointer route.
                        let reason = code == .failure ? "-25200: the app refused it" : "-25205: the app does not support it on this element"
                        try fail("accessibility_error", "AXPress failed (AX error \(reason), so it most likely did not happen). Observe again; if the element is unchanged, click its center with x \(Int(rect.midX.rounded())), y \(Int(rect.midY.rounded())) instead, which such apps accept.")
                    } else { try axCheck(code, action) }
                } else if focusClick {
                    let element = try target(input, state)
                    try checkAction()
                    try axCheck(AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue), "focus the element")
                    extraResult = ["selection": ["route": "accessibility_focus"]]
                } else {
                    let location: CGPoint
                    if input["elementId"] != nil, let rect = frame(try target(input,state)) { location = CGPoint(x:rect.midX,y:rect.midY) }
                    else { location = try point(input, state) }
                    if wasBackground, pointer.kind == .appkit, !specialClick,
                       pointer.requestedRoute == "auto", pointer.requestedModifier == "auto", !pointer.backgroundCommand,
                       try selectBackgroundRow(at: location, pid: state.pid) {
                        extraResult = ["selection": ["route": "accessibility_selected_rows"]]
                        break
                    }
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
                guard !secure(element) else { try fail("secure_field", "Secure values cannot be set through this tool") }
                guard let text = input["text"] as? String else { try fail("invalid_input", "text must be a string") }
                try checkAction()
                if textAttribute(element, kAXRoleAttribute) == kAXSliderRole { extraResult = try setSlider(element, text) }
                else { try axCheck(AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, text as CFString), "set value") }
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
                try checkAction()
                try axCheck(AXUIElementSetAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, value), "select text")
            case "type_text":
                extraResult = try typeTextAction(input, state, foreground: !wasBackground)
            case "paste": pasteResult = try paste(input, pid: state.pid, foreground: !wasBackground)
            case "press_key":
                let focus = try pressKeyTarget(input, state)
                try pressKey(string(input, "key"), state.pid, durationMs: duration, foreground: !wasBackground)
                extraResult = takeMenuRoute()
                if let focus = focus { extraResult = (extraResult ?? [:]).merging(focus) { current, _ in current } }
            case "scroll_to": extraResult = try axScrollTo(input, state)
            case "menu_invoke": extraResult = try axInvokeMenu(input, state)
            case "scroll":
                let direction = try string(input, "direction")
                guard ["up", "down", "left", "right"].contains(direction) else { try fail("invalid_direction", "direction must be up, down, left or right") }
                let amount = Int32(min(max(input["amount"] as? Int ?? 300, 1), 3000))
                let vertical = direction == "up" || direction == "down"
                let towardEnd = direction == "down" || direction == "right"
                // A negative delta scrolls toward the end once delivered. Where this session inverts
                // posted wheels (natural scrolling on a Mac, not in a VM), post the opposite sign so
                // the target still receives it (WheelDirection.swift).
                let session = WheelDirection.session()
                let delta = (towardEnd == session.inverted ? amount : -amount)
                guard let source = CGEventSource(stateID: .hidSystemState), let event = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: vertical ? 1 : 2, wheel1: vertical ? delta : 0, wheel2: vertical ? 0 : delta, wheel3: 0) else { try fail("event_creation_failed", "Could not create scroll event") }
                event.flags = []
                // AppKit smooths and accelerates wheel events, so the distance is approximate (300 px
                // requested scrolls about 700 px in the fixture). Continuous/phased events posted to a
                // process were not delivered at all, so they are not used.
                var hit: AXUIElement?
                if input["elementId"] != nil { let element = try target(input, state); hit = element; if let bounds = frame(element) { event.location = CGPoint(x: bounds.midX, y: bounds.midY) } }
                if input["elementId"] == nil || hit.flatMap(frame) == nil {
                    event.location = try point(input, state)
                    var found: AXUIElement?
                    if AXUIElementCopyElementAtPosition(AXUIElementCreateApplication(state.pid), Float(event.location.x), Float(event.location.y), &found) == .success { hit = found }
                }
                let area = hit.flatMap(enclosingScrollArea)
                let before = area.flatMap(scrollGeometry)
                try routeScroll(event, point: event.location, pid: state.pid)
                let wheelInversion: [String: Any] = ["inverted": session.inverted, "source": session.source, "naturalScrolling": session.natural]
                var scroll: [String: Any] = ["route": "wheel_event", "direction": "unverified", "wheelInversion": wheelInversion]
                // Check the direction, not only movement: a wheel that moved the area away from the
                // requested end is as wrong as one that was ignored. Some sessions ignore wheel events
                // posted to a process (a macOS virtual machine does; clicks still arrive). In both
                // cases set the area's scroll bar from the starting position through Accessibility
                // instead: still background, still no pointer or focus change.
                if let area = area, let before = before {
                    let after = settledScroll(area, from: before, timeout: 0.5)
                    let wheel = scrollDirection(before, after, vertical: vertical, towardEnd: towardEnd)
                    scroll["direction"] = wheel
                    if wheel == "none" || wheel == "opposite" {
                        // Let a wrong-way wheel's smoothed tail finish before setting the bar.
                        let rest = wheel == "opposite" ? settledScroll(area, from: after, timeout: 0.6) : after
                        let axis = vertical ? before.vertical : before.horizontal
                        if let value = axis.value, let range = axis.range, range > 0, axis.settable {
                            let code = try setScrollValue(axis, value + Double(towardEnd ? amount : -amount) / range)
                            let moved = settledScroll(area, from: rest, timeout: 0.6)
                            scroll = ["route": "scroll_bar", "wheel": wheel == "none" ? "ignored" : "opposite", "axError": Int(code.rawValue),
                                      "direction": scrollDirection(before, moved, vertical: vertical, towardEnd: towardEnd), "after": moved.json, "wheelInversion": wheelInversion]
                        } else { scroll["scrollBarSettable"] = axis.settable }
                    }
                }
                extraResult = ["scroll": scroll]
            case "move": extraResult = try hoverAction(input, state)
            case "context_menu": extraResult = try contextMenuAction(input, state)
            case "drag":
                let path = try dragPath(input, state)
                let from = path[0], to = path[path.count - 1]
                // A drop on another app's window changes that app where no look of it shows.
                if let owner = Worker.windowOwner(at: to), owner != state.pid { markUnseenChange(owner, "something was dropped on it from another app") }
                var hit: AXUIElement?
                _ = AXUIElementCopyElementAtPosition(AXUIElementCreateApplication(state.pid), Float(from.x), Float(from.y), &hit)
                // The hit test can return the slider's knob (AXValueIndicator); look a few parents up.
                var slider: AXUIElement?
                var candidate = hit
                for _ in 0..<3 {
                    guard let element = candidate else { break }
                    if textAttribute(element, kAXRoleAttribute) == kAXSliderRole {
                        if AXActionSupport.settable(element, kAXValueAttribute) { slider = element }
                        break
                    }
                    candidate = AXActionSupport.element(attribute(element, kAXParentAttribute))
                }
                let sliderBefore = slider.flatMap { (attribute($0, kAXValueAttribute) as? NSNumber)?.doubleValue }
                try mouse(from, type: .leftMouseDown, button: .left, count: 1, pid: state.pid)
                var last = from
                do {
                    defer { try? mouse(last,type:.leftMouseUp,button:.left,count:1,pid:state.pid) }
                    for step in dragSteps(path) {
                        last = step
                        try mouse(last, type: .leftMouseDragged, button: .left, count: 0, pid: state.pid)
                        try hold(10)
                    }
                }
                extraResult = ["drag": ["route": "mouse_events", "points": path.count]]
                // macOS 15 and earlier: AppKit's slider tracking follows the real mouse button, so a drag
                // posted to the process never moves a slider (clicks still work). When the slider under
                // the start point did not move, set its value at the end point through Accessibility.
                if let slider = slider, let before = sliderBefore {
                    try hold(150)
                    let now = (attribute(slider, kAXValueAttribute) as? NSNumber)?.doubleValue
                    if now == before, let bounds = frame(slider), bounds.width > 0, bounds.height > 0,
                       let minimum = (attribute(slider, kAXMinValueAttribute) as? NSNumber)?.doubleValue,
                       let maximum = (attribute(slider, kAXMaxValueAttribute) as? NSNumber)?.doubleValue, maximum > minimum {
                        let vertical = textAttribute(slider, kAXOrientationAttribute) == kAXVerticalOrientationValue
                        let fraction = min(1, max(0, vertical ? Double((bounds.maxY - to.y) / bounds.height) : Double((to.x - bounds.minX) / bounds.width)))
                        try checkAction()
                        let code = AXUIElementSetAttributeValue(slider, kAXValueAttribute as CFString, NSNumber(value: minimum + fraction * (maximum - minimum)))
                        extraResult = ["drag": ["route": "slider_value", "mouseEventsIgnored": true, "axError": Int(code.rawValue),
                                                "value": (attribute(slider, kAXValueAttribute) as? NSNumber) ?? NSNull()]]
                    }
                }
            default: try fail("unknown_operation", "Unsupported action \(operation)")
            }
            // The app reads the pointer when it handles each event, not when it was posted: keep it
            // there until the input is handled, watching for the user's own (the lease's check
            // stops the action); the lease then puts the pointer back.
            if warpPointer { for _ in 0..<5 { try hold(30); try checkAction() } }
            // The single tools add the next observation (Successor.swift); batch steps strip these keys.
            var result: [String: Any] = ["status": "dispatched", "operation": operation, "message": input["coordinateSpace"] as? String == "screenshot"
                ? "Dispatched, not verified. Never replay it blindly. The screenshot's observation is used up: take a new screenshot or observe for the next action."
                : "Dispatched, not verified. Never replay it blindly."]
            if let pasteResult = pasteResult { result["paste"] = pasteResult }
            if let focus = input["resolvedFocus"] { result["focusedTarget"] = focus }
            if let extraResult = extraResult { result.merge(extraResult) { current, _ in current } }
            if pointer.used { result["pointer"] = pointer.json }
            if let warning = pointerAdvisory(operation, pid: state.pid) { result["warning"] = warning }
            return result
        }
    }
    func screenshot(_ input: [String: Any]) throws -> [String: Any] {
        if input["displayId"] != nil, !(input["displayId"] is NSNull) {
            // Its captureId is no observation; using one as observationId says so (1dac89be).
            let result = try displayScreenshot(input)
            if let id = result["captureId"] as? String { retire(id, .display) }
            return result
        }
        let options = try ImageOutputOptions(input["image"])
        guard CGPreflightScreenCaptureAccess() else { try fail("screen_recording_permission_required", "Enable Screen & System Audio Recording permission for the launching app or macOS Computer Use Worker, then restart this MCP server.") }
        let app = try resolve(string(input, "app"))
        try CapturePrivacy.refuseExcluded(app)
        try CapturePrivacy.requireAccessibility("A screenshot")
        try feedback.begin(app: app.localizedName ?? "App", operation: "capturing", session: sessionID, pid: app.processIdentifier)
        defer { feedback.finish() }
        var windows = windowInfo(app.processIdentifier)
        if input["windowId"] == nil, !windows.contains(where: { $0["onScreen"] as? Bool == true }) { windows = awaitWindow(app.processIdentifier) }
        let inputRead = interventions.begin(app, owner: sessionID)
        let selected: Int
        var choice: String?
        if let requested = input["windowId"] as? Int {
            // A sheet, panel or pop-up has its own window ID but is no Accessibility window, and the
            // blockers report names it: an on-screen window the app owns can be captured by its ID
            // (smoke-1 on 6f91869, Automator 258922d0: a save sheet's window was refused).
            if !windows.contains(where: { $0["windowId"] as? Int == requested }),
               let row = screenWindows(app.processIdentifier).first(where: { ($0[kCGWindowNumber as String] as? Int) == requested }) {
                windows.append(["windowId": requested, "title": row[kCGWindowName as String] ?? "", "bounds": row[kCGWindowBounds as String] ?? [:], "onScreen": true, "match": "owned"])
            }
            guard windows.contains(where: { $0["windowId"] as? Int == requested }) else { try fail("wrong_window", "Requested window does not belong to the app. Its windows: \(Worker.windowList(windows))") }
            selected = requested
        } else { (selected, choice) = try defaultWindow(app.processIdentifier, windows) }
        var result = try returnImage(CapturePrivacy.redactWindow(captures.capture(selected)), options: options)
        // The capture is an observation of this window for one action (CaptureObservation.swift).
        _ = interventions.finish(inputRead, owner: sessionID, acknowledge: true)
        registerCapture(result, pid: app.processIdentifier, bundle: app.bundleIdentifier ?? "", token: inputRead.token)
        // Which window was taken, and the others to ask for by windowId (no observe needed).
        if let choice = choice, windows.count > 1 {
            result["windowChoice"] = choice
            result["otherWindows"] = windows.filter { $0["windowId"] as? Int != selected }.prefix(8).map { ["windowId": $0["windowId"] ?? 0, "title": String(($0["title"] as? String ?? "").prefix(80))] }
        }
        return result
    }
    /// `windowId 12 "Title", …` for messages: up to 8 windows, titles cut at 80 characters.
    static func windowList(_ windows: [[String: Any]]) -> String {
        let rows = windows.prefix(8).map { "\($0["windowId"] as? Int ?? 0) \"\(String(($0["title"] as? String ?? "").prefix(80)))\"" }
        return rows.isEmpty ? "none" : rows.joined(separator: ", ") + (windows.count > 8 ? ", …" : "")
    }
    /// An app with no window on screen yet, just launched or between windows (a launcher closing, a
    /// document opening): up to 3 s for one (docs/features/tool-loop.md, section 11x).
    func awaitWindow(_ pid: pid_t, seconds: TimeInterval = 3) -> [[String: Any]] {
        let until = Date().addingTimeInterval(seconds)
        var windows = windowInfo(pid)
        let onScreen = { windows.contains(where: { $0["onScreen"] as? Bool == true }) }
        while !onScreen(), Date() < until, !isCancelled() {
            RunLoop.current.run(until: Date().addingTimeInterval(0.15))
            windows = windowInfo(pid)
        }
        return windows
    }
    /// The window a capture takes when none is named (docs/features/tool-loop.md, section 3): the
    /// only one, else the focused window, else the main window, else the only one on screen.
    func defaultWindow(_ pid: pid_t, _ windows: [[String: Any]]) throws -> (Int, String) {
        try AXReadBudget.run(seconds: 3) { _ in try defaultWindowReading(pid, windows) }
    }
    private func defaultWindowReading(_ pid: pid_t, _ windows: [[String: Any]]) throws -> (Int, String) {
        let ids = windows.compactMap { $0["windowId"] as? Int }
        guard !ids.isEmpty else {
            // The Dock and other system UI never have one (round 3, 1dac89be).
            if let app = runningApplication(pid), app.activationPolicy != .regular, axWindows(pid).isEmpty {
                try fail("window_not_found", "\(app.localizedName ?? "The app") has no window of its own to capture (it is system UI). Nothing was captured. macos_observe lists its elements, and macos_screenshot {displayId} (cua.getLayout() in js) shows the display it draws on.")
            }
            try fail("window_not_found", "The app has no window to capture (none open, all minimized or hidden, or it is still launching). Nothing was captured; observe again in a moment.")
        }
        if ids.count == 1 { return (ids[0], "only") }
        let root = AXUIElementCreateApplication(pid)
        func id(_ name: String) -> Int? {
            guard let value = attribute(root, name), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
            let window = unsafeBitCast(value, to: AXUIElement.self)
            if let number = TopologyPrivate.windowID(window) { return ids.contains(number) ? number : nil }
            guard let rect = frame(window) else { return nil }
            return windows.first { row in
                (row["bounds"] as? [String: Any]).flatMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) }.map { Worker.sameFrame($0, rect) } ?? false
            }?["windowId"] as? Int
        }
        if let focused = id(kAXFocusedWindowAttribute) { return (focused, "focused") }
        if let main = id(kAXMainWindowAttribute) { return (main, "main") }
        let onScreen = windows.filter { $0["onScreen"] as? Bool == true }.compactMap { $0["windowId"] as? Int }
        if onScreen.count == 1 { return (onScreen[0], "on_screen") }
        throw Failure(code: "window_required", message: "The app has \(ids.count) windows and none is focused, main or alone on screen. Pass one windowId: \(Worker.windowList(windows)).",
                      details: ["windows": windows.prefix(8).map { ["windowId": $0["windowId"] ?? 0, "title": String(($0["title"] as? String ?? "").prefix(80))] }])
    }
    /// Method dispatch; requests enter through handle() (MandatoryFeedback.swift), which keeps the
    /// menu-bar indicator visible around every non-passive method.
    func dispatch(_ input: [String: Any]) throws -> [String: Any] {
        let method = try string(input, "method")
        if ["act", "window", "start_app", "activate_app", "agent_desk"].contains(method) { actionGeneration += 1 }
        switch method {
        case "shutdown_if_idle":
            guard !feedback.hasActiveTasks, Waits.activeCount == 0, StructuredActions.activeCount == 0 else { try fail("active_sessions", "Finish active computer-use sessions, waits and shortcut or script runs before restarting the worker") }
            if let deferred = ConsentKeepAlive.deferExit() { return deferred }
            DispatchQueue.main.asyncAfter(deadline:.now()+0.15) { NSApp.terminate(nil) }
            return ["stopping":true]
        case "permissions":
            if input["foregroundPolicyAdded"] == nil {
                var plain = input
                plain["foregroundPolicyAdded"] = true
                return try handle(plain).merging(["foregroundPolicy": ForegroundPolicy.shared.json,
                                                  "automationPrompt": AutomationPromptDefault.allows ? "allow" : "never"]) { current, _ in current }
            }
            let cursor = CGEvent(source: nil)?.location ?? .zero
            // A plain read never touches ScreenCaptureKit; recheckScreenCapture asks it once, bounded.
            // screenRecording stays the raw stored grant; screenRecordingUsable needs a recorded success.
            if input["recheckScreenCapture"] as? Bool == true, !TestSimulation.missingGrants {
                var done = false
                ScreenCaptureConsent.shared.recheck { _ in done = true }
                let deadline = Date().addingTimeInterval(5)
                while !done, Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.02)) }
            }
            let consent = ScreenCaptureConsent.shared
            let privacy = PrivacyStatus.report().merging(["capabilities": Capabilities.report(), "clipboardIdentity": ClipboardService.json(), "consentKeepAlive": ConsentKeepAlive.json()]) { current, _ in current }
            return TestSimulation.apply(privacy.merging(["accessibility": AXIsProcessTrusted(), "screenRecording": CGPreflightScreenCaptureAccess(), "screenCapture": consent.json, "screenRecordingUsable": CGPreflightScreenCaptureAccess() && consent.state == .ok && !consent.checking,
                "screenRecordingPendingRestart": !TestSimulation.missingGrants && ScreenAccessRestart.pending(), "platform": "macOS", "runtime": "independent-swift", "bundlePath":Bundle.main.bundlePath,"buildId":WorkerMain.buildID, "pid": Int(getpid()), "hardwarePointer": ["x": cursor.x, "y": cursor.y], "frontmostPid": Int(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0), "modifierFlags": Int(CGEventSource.flagsState(.combinedSessionState).rawValue & 0x1e0000), "secondsSinceUserPointerMove": CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .mouseMoved), "pointerInput": PointerPolicy.capability]) { _, base in base })
        case "capabilities": return Capabilities.report()
        case "clipboard": return try ClipboardService.handle(input)
        case "list_apps":
            if input["includeBackground"] as? Bool == true { return listAppsIncludingBackground() }
            let running = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }
            var result = running.map(appJSON)
            let paths = Set(running.compactMap { $0.bundleURL?.path })
            for url in installedApps() where !paths.contains(url.path) {
                let bundle = Bundle(url:url)
                result.append(["pid":0,"bundleId":bundle?.bundleIdentifier ?? url.path,"name":bundle?.object(forInfoDictionaryKey:"CFBundleDisplayName") as? String ?? url.deletingPathExtension().lastPathComponent,"path":url.path,"isRunning":false,"isFrontmost":false])
            }
            return ["apps": result]
        case "menu": return try axListMenus(input)
        case "observe": return try withBlockers(input, withDistractions(observe(input)))
        case "observe_with_screenshot": return try withBlockers(input, withDistractions(wantsMarks(input) ? observeMarks(input) : observeWithScreenshot(input)))
        case "blockers": return try blockers(input)
        // Text targets resolve to coordinates first; an explicit lease then wraps the unchanged act.
        case "act": return try actEntry(input)
        case "batch": return try batch(input)
        case "quit_app": return try quitApp(input)
        case "record": return try SessionRecordings.shared.handle(input, worker: self)
        case "read_text": return try withDistractions(readText(input))
        case "screenshot": return try screenshot(input)
        case "zoom": return try zoom(input)
        case "macos_layout": return try desktopLayout(input)
        case "window":
            // An arrangement changes the window a menu command acts on and returns no observation:
            // an observation-free command waits for a look, as after an action (review of e51d009).
            let arranges = input["operation"] as? String != "get"
            let pid = arranges ? (try? resolve(string(input, "app")))?.processIdentifier : nil
            do {
                let result = try windowOperation(input)
                if let pid = pid { needsObservation[pid] = "a window arrangement changed it" }
                return result
            } catch let failure as Failure {
                if let pid = pid, !failure.sentNothing { needsObservation[pid] = "a window arrangement failed after it began (\(failure.code))" }
                throw failure
            }
        case "menu_extras": return try menuExtras(input)
        case "notifications": return try notifications(input)
        case "dock_items": return try dockItems(input)
        case "feedback": return feedback.state(session: sessionID).merging(["capturedWindows": captures.count, "automationPrompts": AutomationPrompt.shown.map(\.json), "interventionMonitors": interventions.status(owner: sessionID), "focusGuard": FocusGuard.shared.status(), "waits": Waits.status(session: sessionID), "statusItem": StatusItemProbe.report(feedback.item)].merging(TestWorker.flagged ? ["testWorker": TestWorker.status] : [:]) { current, _ in current }) { _, new in new }
        case "browser_activity":
            let name = input["name"] as? String ?? "Browser"
            try feedback.begin(app:name,operation:"browser",session:sessionID,pid:Int32(input["app"] as? String ?? ""),taskId:input["taskId"] as? String)
            defer { feedback.finish() }
            if CGPreflightScreenCaptureAccess(), let identity=input["app"] as? String, let app=try? resolve(identity), CapturePrivacy.exclusion(.of(app)) == nil, let windowId=windowInfo(app.processIdentifier).first?["windowId"] as? Int { try captures.ensure(windowId) }
            return ["active":true,"capturedWindows":captures.count]
        case "turn_ended": endSession(); return ["ok": true]
        case "request_permissions":
            PermissionSetup.shared.show()
            return ["accessibility": AXIsProcessTrusted(), "screenRecording": CGPreflightScreenCaptureAccess(), "screenCapture": ScreenCaptureConsent.shared.json, "setupWindowShown": true]
        case "activate_app":
            let app = try resolve(string(input, "app"))
            try requireAX()
            let inputRead = interventions.begin(app, owner: sessionID)
            try interventions.check(pid: app.processIdentifier, owner: sessionID, token: inputRead.token, checkControl: feedback.check)
            let previousForeground = try ForegroundPolicy.shared.authorizeActivation("macos_activate_app")
            try feedback.begin(app: app.localizedName ?? "App", operation: "activating", session: sessionID, pid: app.processIdentifier)
            defer { feedback.finish() }
            dropObservations(of: app.processIdentifier, except: nil, .activation)
            return try activateApp(app, previous: previousForeground)
        case "start_app":
            let identity = try string(input, "app")
            let url = try installedApp(identity)
            let status = feedback.state()
            if status["paused"] as? Bool == true { try fail("operator_paused", "Computer use is paused; no app was launched") }
            if let bundleId = Bundle(url: url)?.bundleIdentifier,
               let stopped = status["stoppedTargets"] as? [[String: Any]],
               stopped.contains(where: { ($0["bundleId"] as? String) == bundleId && (($0["sessions"] as? [String]) ?? []).contains(sessionID) }) {
                try fail("app_stopped_by_user", "The user stopped this app in the current task; no app was launched")
            }
            let bundleId = Bundle(url: url)?.bundleIdentifier
            let running = NSWorkspace.shared.runningApplications.first { $0.bundleURL?.standardizedFileURL == url.standardizedFileURL || (bundleId != nil && $0.bundleIdentifier == bundleId) }
            let wasRunning = running != nil
            let windowsBefore = running.map { Worker.windowNumbers($0.processIdentifier) } ?? []
            let onAgentDesk = input["onAgentDesk"] as? Bool == true
            if onAgentDesk { try requireAX(); try AgentDesk.shared.requireEnabled() }
            let documents = try documentURLs(input["open"], app: bundleId, appURL: url)
            let app = documents.isEmpty
                ? try NSWorkspace.shared.launchApplication(at: url, options: [.withoutActivation], configuration: [:])
                : try openDocuments(documents, with: url)
            try feedback.begin(app: app.localizedName ?? identity, operation: "starting", session: sessionID, pid: app.processIdentifier)
            defer { feedback.finish() }
            starts[app.processIdentifier] = (Date(), actionGeneration, wasRunning, wasRunning ? windowsBefore : [])
            if !documents.isEmpty { markUnseenChange(app.processIdentifier, "documents were opened in it") }
            var started: [String: Any] = ["status": "dispatched", "app": appJSON(app)]
            if !documents.isEmpty { started["opened"] = documents.map { $0.isFileURL ? $0.path : $0.absoluteString } }
            // The Agent Desk manages the windows it adopts; otherwise Placement.swift moves new
            // windows to the agent display (the Agent Desk display when it is enabled).
            if onAgentDesk {
                started["agentDesk"] = AgentDesk.shared.adoptLaunched(app, worker: self)
                started["placement"] = ["policy": "agent_desk", "active": false, "reason": "the Agent Desk adopted the launch"]
            } else { started["placement"] = startPlacement(app, fresh: !wasRunning, input: input) }
            return started
        case "agent_desk": return try AgentDesk.shared.handle(input, worker: self)
        case "focus_guard": return try FocusGuard.shared.handle(input, worker: self)
        case "workflow_describe": return try workflowDescribe(input)
        case "workflow_resolve": return try workflowResolve(input)
        case let method where method.hasPrefix("teach_"): return try Teach.handle(method, input, worker: self)
        case let method where method.hasPrefix("demonstration_"): return try Demonstrations.handle(method, input, worker: self)
        case "e2e_nonfinite" where Consent.testMode:
            // Test-only (e2e/worker-health.ts): a result JSON cannot hold as it is.
            return ["value": Double.infinity, "values": [Double.nan, 1.5]]
        case "e2e_raise" where Consent.testMode:
            // Test-only (e2e/worker-health.ts, private transport): a request that raises an
            // Objective-C exception while it holds a read budget, the action lock and an activity
            // frame, as an infinite frame in a paired read's fingerprint did (BENCHMARK item 100).
            return try AXReadBudget.run(seconds: 5) { _ in try withActionLock {
                try feedback.begin(app: "Worker health", operation: "observing", session: sessionID)
                NSException(name: .invalidArgumentException, reason: "e2e_raise", userInfo: nil).raise()
                return [:]
            } }
        case "e2e_stall" where Consent.testMode:
            // Test-only (e2e/worker-health.ts, private transport): a request that holds the action
            // lock and blocks the main thread past its deadline, as the stuck read in efddc032 did.
            let milliseconds = min(max(input["ms"] as? Double ?? 0, 0), 120_000)
            return try withActionLock { usleep(UInt32(milliseconds * 1000)); return ["stalledMs": Int(milliseconds)] }
        default: try fail("unknown_method", "Unknown native method")
        }
    }
}

@main
enum WorkerMain {
    static let buildID = Bundle.main.object(forInfoDictionaryKey:"MacOSComputerUseBuildID") as? String ?? "development"
    /// One request's reply, also when its handler raised an Objective-C exception (SafeReplies.swift).
    static func response(_ line: String, worker: Worker) -> Data {
        let depth = worker.feedback.depth
        return ExceptionSafe.reply(line, recover: { worker.recoverAfterException(feedbackDepth: depth) }) {
            handled(line, worker: worker)
        } ?? Data("{}".utf8)
    }
    private static func handled(_ line: String, worker: Worker) -> Data {
      return autoreleasepool {
        var result: [String: Any]
        var id: Any = NSNull()
        defer { FocusGuard.shared.requestFinished(worker.sessionID) }
        do {
            guard line.utf8.count <= ClipboardService.lineLimit, let data = line.data(using: .utf8), let input = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                  line.utf8.count <= 1_000_000 || input["method"] as? String == "clipboard" else { try fail("invalid_request", "Expected one JSON object under 1 MB") }
            id = input["id"] ?? NSNull()
            worker.requestInfo = RequestInfo(input)
            defer { worker.requestInfo = nil }
            worker.progress.begin(input)
            defer { worker.progress.end() }
            result = ["id": id, "ok": true, "result": FocusGuard.shared.annotate(AgentDesk.shared.annotate(try ActivityRecorder.run(worker, input) { try worker.handle(input) }, method: input["method"] as? String, session: worker.sessionID), method: input["method"] as? String, session: worker.sessionID)]
        } catch var error as Failure {
            // Allowed in System Settings after this process started: say so, and restart when idle.
            if error.code == "screen_recording_permission_required", !TestSimulation.missingGrants, ScreenAccessRestart.pending() {
                error = Failure(code: "screen_recording_restart_required", message: ScreenAccessRestart.restartMessage)
                ScreenAccessRestart.restartWhenIdle()
            }
            // The protected window is macOS's Automation prompt for the Scripts helper: name it and
            // the app it asks about (AutomationPrompt.swift); another refusal mentions it.
            if error.code == "security_dialog_protected", case let prompts = AutomationPrompt.onScreen(), let prompt = prompts.first {
                AutomationPrompt.note(prompts)
                var details = error.details ?? [:]
                details["automationPrompt"] = prompt.json
                let owner = (error.details?["owner"] as? [String: Any])?["pid"] as? Int
                error = owner == Int(prompt.ownerPid)
                    ? Failure(code: "automation_prompt_pending", message: "\(prompt.message) Nothing was sent.", details: details)
                    : Failure(code: error.code, message: "\(error.message) Also on screen: \(prompt.message)", details: details)
            }
            var failure: [String: Any] = ["code": error.code, "message": error.message]
            if let details = error.details, JSONSerialization.isValidJSONObject(details) { failure["details"] = details }
            result = ["id": id, "ok": false, "error": failure]
        } catch {
            result = ["id": id, "ok": false, "error": ["code": "native_error", "message": String(describing: error)]]
        }
        return SafeJSON.data(result) ?? Data("{}".utf8)
      }
    }
    static func main() {
        if CommandLine.arguments.contains("--version") { print(BuildInfo.json(buildID: buildID)); return }
        if CommandLine.arguments.contains(ScreenAccessRestart.probeArgument) { ScreenAccessRestart.runProbe(); return }
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        if CommandLine.arguments.contains("--clipboard-lease") { PasteboardOwner().run(); return }
        if CommandLine.arguments.contains("--substitution-guard") { SubstitutionGuard.run(); return }
        ScrollerStyle.prime()
        if CommandLine.arguments.contains("--clipboard-child") { ClipboardCore.serve(); return }
        if TestWorker.wantsSharedSocket {
            fputs("macos-computer-use: a test worker (--e2e-test-grants) never serves the user's shared control.sock; use a private socket.\n", stderr)
            exit(64)
        }
        TestWorker.guardForeground()
        Substitutions.recoverAbandoned()
        app.delegate = PermissionSetup.shared
        AgentDesk.recoverAtLaunch()
        AbortHotkey.shared.register()
        // The presence notice names the abort key once it is actually registered.
        Presence.stopShortcut = { AbortHotkey.shared.status == noErr ? AbortHotkey.shared.symbol : nil }
        if let index = CommandLine.arguments.firstIndex(of: "--daemon"), CommandLine.arguments.count > index + 1 {
            let daemon = NativeDaemon(path: CommandLine.arguments[index + 1])
            do { try daemon.start() } catch { fputs("\(error)\n", stderr); return }
            // Reopened by setup to apply Screen Recording (ScreenAccessRestart.swift).
            if CommandLine.arguments.contains(ScreenAccessRestart.showSetupArgument) { PermissionSetup.shared.show() }
            withExtendedLifetime(daemon) { app.run() }
            return
        }
        if !CommandLine.arguments.contains("--stdio") {
            let directory = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Caches/macos-computer-use")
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
        let writer = ReplyWriter { data in FileHandle.standardOutput.write(data); return true }
        // As in the daemon: waits run on their own threads; end of stdin ends them (no reply).
        let waits = DispatchGroup()
        worker.progress.write = { data in _ = writer.write(Data(data.dropLast())) }
        DispatchQueue.global(qos: .userInitiated).async {
            while let received = readLine() {
                let (refused, line) = Consent.gate(received, worker: worker, client: nil)
                if refused == nil, Waits.isWait(line) {
                    waits.enter()
                    DispatchQueue.global(qos: .userInitiated).async {
                        defer { waits.leave() }
                        if let output = Waits.response(line, worker: worker) { _ = writer.write(output) }
                    }
                    continue
                }
                _ = writer.write(refused ?? Waits.response(line, worker: worker) ?? StructuredActions.response(line, worker: worker, client: nil)
                    ?? DispatchQueue.main.sync { response(line, worker: worker) })
            }
            Waits.endConnection(worker, waits)
            DispatchQueue.main.async { ConsentKeepAlive.exitWhenSettled() }
        }
        app.run()
    }
}
