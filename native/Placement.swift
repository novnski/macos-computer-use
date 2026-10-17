import AppKit
import ApplicationServices

/// Smart placement on a multi-display desk: the user works on the focus display; windows the
/// agent opens go to another display (the agent display). Failure modes and contract:
/// docs/features/topology.md ("Smart placement").
enum Placement {
    /// A display the agent prefers when it is active and not the focus display: the Agent Desk's
    /// private virtual display while it is enabled (AgentDesk.swift). nil means no preference.
    static var preferredAgentDisplay: (() -> CGDirectDisplayID?)? = {
        guard (try? AgentDesk.shared.requireEnabled()) != nil, AgentDesk.shared.displayID != 0 else { return nil }
        return AgentDesk.shared.displayID
    }
    /// Watchers started by `start_app`, by session and PID. All access is on the main thread.
    static var watches: [String: [pid_t: PlacementWatch]] = [:]
    static var agentPids: Set<pid_t> { Set(watches.values.flatMap { $0.keys }) }
    static func add(_ watch: PlacementWatch) {
        watches[watch.session]?[watch.pid]?.stop()
        watches[watch.session, default: [:]][watch.pid] = watch
        watch.start()
    }
    static func stop(session: String, pid: pid_t? = nil) {
        for (key, watch) in watches[session] ?? [:] where pid == nil || pid == key { watch.stop() }
    }
    static func remove(_ watch: PlacementWatch) {
        if watches[watch.session]?[watch.pid] === watch { watches[watch.session]?.removeValue(forKey: watch.pid) }
        if watches[watch.session]?.isEmpty == true { watches.removeValue(forKey: watch.session) }
    }
}

struct PlacementDecision {
    let focusDisplay: CGDirectDisplayID?
    let focusSource: String
    let agentDisplay: CGDirectDisplayID?
    let reason: String
    let candidates: [[String: Any]]
    /// The agent display currently shows a full-screen Space, so windows placed there land on its
    /// desktop Space, which the user cannot see (still captured and reachable by the agent).
    var hiddenSpace: Bool {
        candidates.first { ($0["displayId"] as? Int) == agentDisplay.map { Int($0) } }?["showsFullScreenSpace"] as? Bool == true
    }
    var json: [String: Any] {
        ["userFocusDisplay": focusDisplay.map { Int($0) as Any } ?? NSNull(), "userFocusSource": focusSource,
         "agentDisplay": agentDisplay.map { Int($0) as Any } ?? NSNull(), "reason": reason, "candidates": candidates,
         "hiddenSpace": hiddenSpace]
    }
}

/// Moves each new window of one launched app to the agent display as it appears.
final class PlacementWatch {
    let pid: pid_t
    let bundleId: String
    let session: String
    let fresh: Bool
    let started = Date()
    let preexisting: Set<Int>
    var handled = Set<Int>()
    var pending: [Int: Date] = [:]
    var events: [[String: Any]] = []
    var agentDisplay: CGDirectDisplayID?
    var becameFrontmost = false
    var observer: AXObserver?
    var timer: Timer?
    var scanning = false
    var ticks = 0
    var stopped = false
    weak var worker: Worker?
    /// A separate intervention owner: placement needs the app quiet, not the session's observation.
    var owner: String { "\(session).placement" }

    init(worker: Worker, app: NSRunningApplication, fresh: Bool, preexisting: Set<Int>, agentDisplay: CGDirectDisplayID?) {
        self.worker = worker; pid = app.processIdentifier; bundleId = app.bundleIdentifier ?? ""
        session = worker.sessionID; self.fresh = fresh; self.preexisting = preexisting; self.agentDisplay = agentDisplay
    }
    func record(_ event: [String: Any]) {
        events.append(event.merging(["at": ISO8601DateFormatter().string(from: Date())]) { old, _ in old })
        if events.count > 50 { events.removeFirst(events.count - 50) }
    }
    var json: [String: Any] {
        ["pid": Int(pid), "bundleId": bundleId, "fresh": fresh, "agentDisplay": agentDisplay.map { Int($0) as Any } ?? NSNull(),
         "observing": observer != nil, "pending": pending.keys.sorted(), "events": events, "becameFrontmost": becameFrontmost,
         "startedAt": ISO8601DateFormatter().string(from: started)]
    }
    func start() {
        attach()
        // Backs up the AX notification: the app's AX may not be ready right after launch, and a
        // window can appear before the observer is registered.
        let timer = Timer(timeInterval: 0.25, repeats: true) { [weak self] _ in self?.tick() }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
        tick()
    }
    func attach() {
        guard observer == nil, !stopped else { return }
        var created: AXObserver?
        let callback: AXObserverCallback = { _, _, _, refcon in
            guard let refcon = refcon else { return }
            Unmanaged<PlacementWatch>.fromOpaque(refcon).takeUnretainedValue().scan()
        }
        guard AXObserverCreate(pid, callback, &created) == .success, let candidate = created else { return }
        let code = AXObserverAddNotification(candidate, AXUIElementCreateApplication(pid), kAXWindowCreatedNotification as CFString,
                                             Unmanaged.passUnretained(self).toOpaque())
        guard code == .success || code == .notificationAlreadyRegistered else { return }
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(candidate), .commonModes)
        observer = candidate
    }
    func tick() {
        guard !stopped else { return }
        ticks += 1
        if observer == nil { attach() }
        // Fast scanning while the app opens its first windows, then once a second.
        if Date().timeIntervalSince(started) < 20 || ticks % 4 == 0 { scan() }
    }
    func scan() {
        guard !stopped, !scanning else { return }
        guard let worker = worker, let app = worker.runningApplication(pid), !app.isTerminated else { stop(); return }
        scanning = true
        defer { scanning = false }
        if NSWorkspace.shared.frontmostApplication?.processIdentifier == pid, !becameFrontmost {
            becameFrontmost = true
            record(["event": "became_frontmost", "note": "The app is frontmost (it activated itself or the user chose it); placement never activates it."])
        }
        if let stoppedTargets = worker.feedback.state()["stoppedTargets"] as? [[String: Any]],
           stoppedTargets.contains(where: { ($0["bundleId"] as? String) == bundleId && (($0["sessions"] as? [String]) ?? []).contains(session) }) {
            record(["event": "stopped", "reason": "app_stopped_by_user"]); stop(); return
        }
        for id in worker.topologyAppRows(pid).compactMap({ $0[kCGWindowNumber as String] as? Int })
        where !preexisting.contains(id) && !handled.contains(id) && pending[id] == nil { pending[id] = Date() }
        for (id, first) in pending.sorted(by: { $0.key < $1.key }) {
            let outcome = worker.placementMove(self, windowId: id)
            switch outcome {
            case .done(let event), .skipped(let event):
                record(event); handled.insert(id); pending.removeValue(forKey: id)
            case .retry(let reason):
                if Date().timeIntervalSince(first) > 10 {
                    record(["windowId": id, "event": "skipped", "reason": reason, "note": "Not placed within 10 s; left where it is."])
                    handled.insert(id); pending.removeValue(forKey: id)
                }
            }
            if stopped { return }
        }
    }
    func stop() {
        guard !stopped else { return }
        stopped = true
        timer?.invalidate(); timer = nil
        if let observer = observer {
            AXObserverRemoveNotification(observer, AXUIElementCreateApplication(pid), kAXWindowCreatedNotification as CFString)
            CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes)
        }
        observer = nil
        worker?.interventions.release(owner: owner, pid: pid)
        Placement.remove(self)
    }
}

enum PlacementStep {
    case done([String: Any])
    case skipped([String: Any])
    case retry(String)
}

extension Worker {
    /// The user's focus display and the display agent windows should use.
    func placementDecision(agentPids extra: Set<pid_t> = [], previous: CGDirectDisplayID? = nil) -> PlacementDecision {
        let owners = topologyOwnerDisplays()
        let agentPids = Placement.agentPids.union(extra).union([getpid()])
        let all = topologyRows(.optionAll)
        let visible = topologyRows(.optionOnScreenOnly)
        var zIndex: [Int: Int] = [:]
        for (index, row) in visible.enumerated() { if let id = row[kCGWindowNumber as String] as? Int { zIndex[id] = index } }
        let user = topologyUser(all, owners: owners, zIndex: zIndex)
        let frontPid = ((user["frontmostApp"] as? [String: Any])?["pid"] as? Int).map { pid_t($0) }
        var focus: CGDirectDisplayID?
        var source = "main_display"
        // An agent app in front says nothing about where the user works.
        if let front = frontPid, !agentPids.contains(front), let window = user["focusedWindow"] as? [String: Any], let id = window["displayId"] as? Int {
            focus = CGDirectDisplayID(id); source = "focused_window"
        } else if let id = user["pointerDisplayId"] as? Int {
            focus = CGDirectDisplayID(id); source = "pointer"
        } else { focus = CGMainDisplayID() }
        let candidates = owners.filter { $0.id != focus }
        guard !candidates.isEmpty else {
            return PlacementDecision(focusDisplay: focus, focusSource: source, agentDisplay: nil,
                                     reason: owners.count <= 1 ? "single_display" : "no_other_display", candidates: [])
        }
        let pointer = CGEvent(source: nil)?.location ?? .zero
        let spaces = (topologySpaces(owners.map { $0.id })["displays"] as? [[String: Any]]) ?? []
        var scored: [(id: CGDirectDisplayID, score: Double, windows: Int, area: Double, json: [String: Any])] = []
        for candidate in candidates {
            let frame = topologyVisibleFrame(candidate.id) ?? candidate.bounds
            let area = Double(frame.width * frame.height)
            var covered = 0.0
            var windows = 0
            for row in visible {
                guard let pid = row[kCGWindowOwnerPID as String] as? Int, !agentPids.contains(pid_t(pid)),
                      let bounds = topologyBounds(row) else { continue }
                let overlap = bounds.intersection(frame)
                guard !overlap.isNull, overlap.width > 0, overlap.height > 0 else { continue }
                covered += Double(overlap.width * overlap.height); windows += 1
            }
            let coverage = area > 0 ? min(1, covered / area) : 1
            let pointerHere = candidate.bounds.contains(pointer)
            let entry = spaces.first { ($0["displayIds"] as? [Int])?.contains(Int(candidate.id)) == true }
            let current = (entry?["spaces"] as? [[String: Any]])?.first { ($0["spaceId"] as? Int) == (entry?["currentSpaceId"] as? Int) }
            let showsFullScreen = current?["fullScreen"] as? Bool == true
            let fullScreen = showsFullScreen && !agentPids.contains(pid_t(current?["ownerPid"] as? Int ?? 0))
            let score = coverage + (pointerHere ? 1 : 0) + (fullScreen ? 1 : 0)
            scored.append((candidate.id, score, windows, area, ["displayId": Int(candidate.id), "score": (score * 1000).rounded() / 1000,
                           "coverage": (coverage * 1000).rounded() / 1000, "userWindows": windows, "pointer": pointerHere, "fullScreenSpace": fullScreen,
                           "showsFullScreenSpace": showsFullScreen]))
        }
        scored.sort { a, b in a.score != b.score ? a.score < b.score : a.windows != b.windows ? a.windows < b.windows : a.area != b.area ? a.area > b.area : a.id < b.id }
        let ids = Set(candidates.map { $0.id })
        var agent = scored[0].id
        var reason = scored.count == 1 ? "only_other_display" : "least_user_activity"
        if let preferred = Placement.preferredAgentDisplay?(), ids.contains(preferred) { agent = preferred; reason = "preferred_agent_display" }
        else if let previous = previous, ids.contains(previous) { agent = previous; reason = "previous_agent_display" }
        return PlacementDecision(focusDisplay: focus, focusSource: source, agentDisplay: agent, reason: reason, candidates: scored.map { $0.json })
    }
    /// Starts placing the windows of an app that `start_app` just launched.
    func startPlacement(_ app: NSRunningApplication, fresh: Bool, input: [String: Any]) -> [String: Any] {
        let policy = input["placement"] as? String ?? "agent_display"
        guard policy == "agent_display" else { return ["policy": "none"] }
        guard AXIsProcessTrusted() else { return ["policy": policy, "active": false, "reason": "accessibility_permission_required"] }
        let decision = placementDecision(agentPids: [app.processIdentifier])
        guard decision.agentDisplay != nil else {
            return ["policy": policy, "active": false, "reason": decision.reason, "decision": decision.json,
                    "note": "Windows stay where they open; nothing is activated."]
        }
        // Never move a user window: an app that was already running keeps its existing windows.
        let preexisting = fresh ? Set<Int>() : Set(topologyAppRows(app.processIdentifier).compactMap { $0[kCGWindowNumber as String] as? Int })
        let watch = PlacementWatch(worker: self, app: app, fresh: fresh, preexisting: preexisting, agentDisplay: decision.agentDisplay)
        Placement.add(watch)
        var result: [String: Any] = ["policy": policy, "active": true, "fresh": fresh, "preexistingWindows": preexisting.count,
                                     "decision": decision.json, "hiddenSpace": decision.hiddenSpace]
        if decision.hiddenSpace {
            result["warning"] = "The agent display shows a full-screen Space: the app's windows go to its desktop Space, which the user cannot see. They stay capturable and reachable in this session."
        }
        return result
    }
    func placementStatus() -> [[String: Any]] {
        (Placement.watches[sessionID] ?? [:]).values.sorted { $0.pid < $1.pid }.map { $0.json }
    }
    /// One attempt to move one new window; `retry` leaves it pending.
    func placementMove(_ watch: PlacementWatch, windowId id: Int) -> PlacementStep {
        guard AXIsProcessTrusted() else { return .skipped(["windowId": id, "event": "skipped", "reason": "accessibility_permission_required"]) }
        guard let app = runningApplication(watch.pid), !app.isTerminated else { return .skipped(["windowId": id, "event": "skipped", "reason": "app_terminated"]) }
        guard let window = topologyWindows(watch.pid).first(where: { $0.windowId == id }) else { return .retry("not_in_accessibility_yet") }
        let element = window.element
        AXUIElementSetMessagingTimeout(element, 1)
        let subrole = textAttribute(element, kAXSubroleAttribute)
        guard [kAXStandardWindowSubrole, kAXDialogSubrole].contains(subrole) else {
            return .skipped(["windowId": id, "event": "skipped", "reason": "not_a_standard_window", "subrole": subrole])
        }
        if attribute(element, kAXMinimizedAttribute) as? Bool == true || attribute(element, "AXFullScreen") as? Bool == true {
            return .skipped(["windowId": id, "event": "skipped", "reason": "minimized_or_full_screen"])
        }
        guard let current = frame(element) else { return .retry("no_frame_yet") }
        let decision = placementDecision(agentPids: [watch.pid], previous: watch.agentDisplay)
        guard let agent = decision.agentDisplay else {
            return .skipped(["windowId": id, "event": "kept", "reason": decision.reason, "decision": decision.json])
        }
        let owners = topologyOwnerDisplays()
        if topologyDisplay(for: current, in: owners) == agent {
            watch.agentDisplay = agent
            return .done(["windowId": id, "event": "kept", "displayId": Int(agent), "reason": "already_on_agent_display"])
        }
        guard topologySettable(element, kAXPositionAttribute) else { return .skipped(["windowId": id, "event": "skipped", "reason": "window_not_movable"]) }
        let resizable = topologySettable(element, kAXSizeAttribute)
        do {
            return try withActionLock {
                try feedback.begin(app: app.localizedName ?? "App", operation: "arranging", session: sessionID, pid: watch.pid)
                defer { feedback.finish() }
                // Move only while the user is not touching the app (the last 750 ms were quiet).
                let read = interventions.begin(app, owner: watch.owner)
                _ = interventions.finish(read, owner: watch.owner, acknowledge: true)
                let check = {
                    try self.feedback.check()
                    try self.interventions.check(pid: watch.pid, owner: watch.owner, token: read.token, checkControl: self.feedback.check)
                }
                try check()
                let placed = topologyDisplayTarget(current, agent, resizable: resizable)
                let sizeChange = resizable && (abs(placed.frame.width - current.width) > 0.5 || abs(placed.frame.height - current.height) > 0.5)
                var wrote = false
                defer { if wrote { snapshots = snapshots.filter { $0.value.pid != watch.pid }; windowCache = nil } }
                try topologyApply(element, placed.frame, size: sizeChange, move: true, check: check, wrote: &wrote)
                var after = topologySettledFrame(element, timeout: 0.6).0
                var attempts = 1
                // Apps can restore a saved frame right after creating the window: verify, then
                // re-apply once with the state read back, never more.
                if let moved = after, topologyDisplay(for: moved, in: owners) != agent {
                    try topologyApply(element, placed.frame, size: sizeChange, move: true, check: check, wrote: &wrote)
                    after = topologySettledFrame(element, timeout: 0.6).0
                    attempts = 2
                }
                watch.agentDisplay = agent
                let onAgent = after.map { topologyDisplay(for: $0, in: owners) == agent } ?? false
                let onScreen = topologyAppRows(watch.pid).first { ($0[kCGWindowNumber as String] as? Int) == id }?[kCGWindowIsOnscreen as String] as? Bool ?? false
                return .done(["windowId": id, "event": "moved", "fromDisplay": Int(placed.source), "displayId": Int(agent),
                              "frame": after.map { rectJSON($0) as Any } ?? NSNull(), "onAgentDisplay": onAgent, "attempts": attempts,
                              "hiddenSpace": !onScreen, "reason": decision.reason, "userFocusDisplay": decision.focusDisplay.map { Int($0) as Any } ?? NSNull()])
            }
        } catch let failure as Failure {
            switch failure.code {
            case "action_busy", "user_interaction_active", "user_intervention_requires_observation", "operator_paused": return .retry(failure.code)
            case "app_stopped_by_user": watch.stop(); return .skipped(["windowId": id, "event": "stopped", "reason": failure.code])
            default: return .skipped(["windowId": id, "event": "failed", "reason": failure.code, "message": failure.message])
            }
        } catch {
            return .skipped(["windowId": id, "event": "failed", "reason": "native_error", "message": String(describing: error)])
        }
    }
}
