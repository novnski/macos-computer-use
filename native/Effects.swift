import AppKit
import ApplicationServices

// Effect reporting for native actions: a bounded accessibility/window/focus/value read before the
// action, a short settle paced by AX notifications, a second read and a diff. Contract and failure
// modes: docs/features/batch.md. An effect is an observed change, never proof of intent.

enum EffectNotifications {
    /// Announce a state change. If one arrives and the reads show no difference, the effect is unknown.
    static let substantive: Set<String> = ["AXValueChanged", "AXTitleChanged", "AXWindowCreated", "AXCreated",
        "AXUIElementDestroyed", "AXSelectedChildrenChanged", "AXSelectedTextChanged", "AXRowCountChanged",
        "AXMenuOpened", "AXMenuClosed", "AXSheetCreated", "AXSelectedRowsChanged"]
    /// Only pace the settle: the reads compare geometry and focus themselves. Background input's
    /// synthetic key-focus event makes AppKit post focus and main-window changes that revert.
    static let pacing: Set<String> = ["AXLayoutChanged", "AXWindowMoved", "AXWindowResized", "AXWindowMiniaturized",
        "AXWindowDeminiaturized", "AXFocusedUIElementChanged", "AXFocusedWindowChanged", "AXMainWindowChanged"]
    /// Roles that carry no state of their own: input on them can change content AX does not expose.
    static let opaqueRoles: Set<String> = ["", "AXWindow", "AXSheet", "AXGroup", "AXSplitGroup", "AXScrollArea",
        "AXLayoutArea", "AXUnknown", "AXImage", "AXApplication"]
    static let nodeLimit = 1200
    static let depthLimit = 30
    static let readBudget: TimeInterval = 0.25
    static let messagingTimeout: Float = 0.5
    /// Adaptive settle (failure mode 22a): done once no notification arrived for `quiet`.
    static let quiet: TimeInterval = 0.04
    static let minimumSettle: TimeInterval = 0.03
    /// Roles whose value is not state worth comparing; skipping their value read halves the IPC.
    static let valueless: Set<String> = ["AXWindow", "AXSheet", "AXDrawer", "AXGroup", "AXSplitGroup", "AXSplitter",
        "AXToolbar", "AXScrollArea", "AXLayoutArea", "AXList", "AXTable", "AXOutline", "AXBrowser", "AXImage",
        "AXMenuBar", "AXMenu", "AXApplication", "AXButton", "AXGrowArea", "AXRow", "AXColumn"]
    /// Default effects are compact (failure mode 15e).
    static let summaryLimit = 160
    /// The light default check (failure mode 15f) registers only these on the application element.
    static let light: Set<String> = ["AXValueChanged", "AXTitleChanged", "AXUIElementDestroyed", "AXCreated",
        "AXWindowCreated", "AXSelectedTextChanged", "AXSelectedChildrenChanged", "AXMenuOpened", "AXSheetCreated"]
    static let defaultSettleMs = 1000.0
}

/// One AX observer on the application element for the duration of an action: counts names, keeps
/// the elements of substantive notifications (bounded) and the last arrival. Removed on every exit
/// path (stop() and deinit).
final class EffectMonitor {
    private var observer: AXObserver?
    private(set) var counts: [String: Int] = [:]
    private(set) var notified: [(name: String, element: AXUIElement)] = []
    private(set) var lastAt: Date?
    private(set) var registrations = 0

    init?(pid: pid_t, names: Set<String> = EffectNotifications.substantive.union(EffectNotifications.pacing)) {
        var value: AXObserver?
        guard AXObserverCreate(pid, { _, element, name, context in
            guard let context = context else { return }
            Unmanaged<EffectMonitor>.fromOpaque(context).takeUnretainedValue().record(name as String, element)
        }, &value) == .success, let value = value else { return nil }
        observer = value
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, EffectNotifications.messagingTimeout)
        for name in names
        where AXObserverAddNotification(value, app, name as CFString, Unmanaged.passUnretained(self).toOpaque()) == .success {
            registrations += 1
        }
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(value), .commonModes)
    }
    private func record(_ name: String, _ element: AXUIElement) {
        counts[name, default: 0] += 1
        lastAt = Date()
        if EffectNotifications.substantive.contains(name), notified.count < 64 { notified.append((name, element)) }
    }
    func stop() {
        guard let observer = observer else { return }
        CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes)
        self.observer = nil
    }
    var isValid: Bool { observer != nil }
    /// Forget what arrived so far: a kept observer (LightMonitors) counts per action.
    func reset() { counts.removeAll(); notified.removeAll(); lastAt = nil }
    deinit { stop() }
}

/// The light check's observers: one per app per session, kept across actions (failure mode 15h).
/// Main thread only, like every action. Released at turn end, dispose and Stop (Worker.swift).
enum LightMonitors {
    private static var monitors: [String: EffectMonitor] = [:]
    static func monitor(session: String, pid: pid_t, bundle: String) -> EffectMonitor? {
        let key = "\(session)\u{1F}\(pid)\u{1F}\(bundle)"
        if let kept = monitors[key], kept.isValid { return kept }
        // A different process (or bundle) at this pid: drop the old observer first.
        release(session: session, pid: pid)
        guard let monitor = EffectMonitor(pid: pid, names: EffectNotifications.light) else { return nil }
        monitors[key] = monitor
        return monitor
    }
    static func release(session: String, pid: pid_t? = nil) {
        let prefix = pid.map { "\(session)\u{1F}\($0)\u{1F}" } ?? "\(session)\u{1F}"
        for key in monitors.keys where key.hasPrefix(prefix) { monitors.removeValue(forKey: key)?.stop() }
    }
}

struct EffectNode {
    let element: AXUIElement
    let role: String
    let subrole: String
    let title: String
    let identifier: String
    let description: String
    let value: String?
    let enabled: Bool?
    let selected: Bool?
    /// Selected text range as "location:length" for text elements.
    let selection: String?
    /// Frame relative to the node's window, so moving a window does not move every element.
    let frame: CGRect?
    let root: Int
    /// A layout container with no content of its own (views apps create and recycle while
    /// drawing); its contentful descendants are compared individually.
    var anonymous: Bool {
        ["AXGroup", "AXUnknown", "AXLayoutArea", "AXSplitGroup"].contains(role) && title.isEmpty && description.isEmpty &&
            identifier.isEmpty && (value ?? "").isEmpty
    }
    var label: String {
        let name = !title.isEmpty ? title : !description.isEmpty ? description : identifier
        return name.isEmpty ? role : "\(role) \"\(EffectText.preview(name, 60))\""
    }
}

struct EffectState {
    var nodes: [EffectNode] = []
    var complete = true
    var truncated = false
    var problem: String?
    var alive = true
    var windows: [Int: (title: String, bounds: CGRect)] = [:]
    var rootFrames: [CGRect?] = []
    var rootElements: [AXUIElement] = []
    var focused: AXUIElement?
    var focusedRole = ""
    var focusedLabel = ""
    var frontmost: pid_t = 0
    var durationMs = 0
    var usable: Bool { complete && !truncated }
}

enum EffectText {
    static func preview(_ text: String, _ length: Int = 120) -> String {
        let flat = text.replacingOccurrences(of: "\n", with: "⏎")
        return flat.count > length ? String(flat.prefix(length)) + "…" : flat
    }
}

/// AX reads for effects use raw calls with a short messaging timeout: they must not count as read
/// failures of a concurrent paired capture (UIChanges) and must stay bounded on a hung app.
enum EffectRead {
    static let names = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXIdentifierAttribute,
        kAXDescriptionAttribute, kAXEnabledAttribute, kAXSelectedAttribute, kAXPositionAttribute,
        kAXSizeAttribute, kAXChildrenAttribute, kAXSelectedTextRangeAttribute] as CFArray
    static func isError(_ value: AnyObject) -> Bool {
        CFGetTypeID(value) == AXValueGetTypeID() && AXValueGetType(unsafeBitCast(value, to: AXValue.self)) == .axError
    }
    static func string(_ value: AnyObject?) -> String? {
        guard let value = value, !isError(value) else { return nil }
        if let text = value as? String { return text }
        if let number = value as? NSNumber { return number.stringValue }
        return nil
    }
    static func bool(_ value: AnyObject?) -> Bool? {
        guard let value = value, !isError(value), CFGetTypeID(value) == CFBooleanGetTypeID() || value is NSNumber else { return nil }
        return (value as? NSNumber)?.boolValue
    }
    static func point(_ value: AnyObject?) -> CGPoint? {
        guard let value = value, CFGetTypeID(value) == AXValueGetTypeID(), AXValueGetType(unsafeBitCast(value, to: AXValue.self)) == .cgPoint else { return nil }
        var point = CGPoint.zero
        return AXValueGetValue(unsafeBitCast(value, to: AXValue.self), .cgPoint, &point) ? point : nil
    }
    static func size(_ value: AnyObject?) -> CGSize? {
        guard let value = value, CFGetTypeID(value) == AXValueGetTypeID(), AXValueGetType(unsafeBitCast(value, to: AXValue.self)) == .cgSize else { return nil }
        var size = CGSize.zero
        return AXValueGetValue(unsafeBitCast(value, to: AXValue.self), .cgSize, &size) ? size : nil
    }
    static func element(_ value: CFTypeRef?) -> AXUIElement? {
        guard let value = value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return unsafeBitCast(value, to: AXUIElement.self)
    }
    static func copy(_ element: AXUIElement, _ name: String) -> (AXError, CFTypeRef?) {
        AXUIElementSetMessagingTimeout(element, EffectNotifications.messagingTimeout)
        var value: CFTypeRef?
        let code = AXUIElementCopyAttributeValue(element, name as CFString, &value)
        return (code, value)
    }
    static func text(_ element: AXUIElement, _ name: String) -> String { string(copy(element, name).1 as AnyObject?) ?? "" }
    /// One IPC round trip for identity, state and geometry; the value separately and never for secure fields.
    static func node(_ element: AXUIElement, root: Int, origin: CGPoint?) -> (EffectNode?, [AXUIElement], AXError) {
        AXUIElementSetMessagingTimeout(element, EffectNotifications.messagingTimeout)
        var raw: CFArray?
        let code = AXUIElementCopyMultipleAttributeValues(element, names, [], &raw)
        guard code == .success, let values = raw as? [AnyObject], values.count == 11 else { return (nil, [], code) }
        if isError(values[0]) {
            var decoded: Int32 = 0
            let ok = AXValueGetValue(unsafeBitCast(values[0], to: AXValue.self), .axError, &decoded)
            return (nil, [], ok ? AXError(rawValue: decoded) ?? .failure : .failure)
        }
        let subrole = string(values[1]) ?? ""
        let secure = subrole == kAXSecureTextFieldSubrole
        var value: String?
        if secure { value = "[REDACTED]" }
        else if !EffectNotifications.valueless.contains(string(values[0]) ?? "") {
            let (valueCode, rawValue) = copy(element, kAXValueAttribute)
            if valueCode == .success { value = string(rawValue as AnyObject?).map { String($0.prefix(100_000)) } }
        }
        var rect: CGRect?
        if let position = point(values[7]), let size = size(values[8]) {
            let base = origin ?? .zero
            rect = CGRect(x: (position.x - base.x).rounded(), y: (position.y - base.y).rounded(), width: size.width.rounded(), height: size.height.rounded())
        }
        var selection: String?
        if !secure, CFGetTypeID(values[10]) == AXValueGetTypeID(), AXValueGetType(unsafeBitCast(values[10], to: AXValue.self)) == .cfRange {
            var range = CFRange()
            if AXValueGetValue(unsafeBitCast(values[10], to: AXValue.self), .cfRange, &range) { selection = "\(range.location):\(range.length)" }
        }
        let children = isError(values[9]) ? [] : (values[9] as? [AnyObject] ?? []).compactMap { EffectRead.element($0) }
        let node = EffectNode(element: element, role: string(values[0]) ?? "", subrole: subrole, title: string(values[2]) ?? "",
            identifier: string(values[3]) ?? "", description: string(values[4]) ?? "", value: value,
            enabled: bool(values[5]), selected: bool(values[6]), selection: selection, frame: rect, root: root)
        return (node, secure ? [] : children, .success)
    }
}

/// What the action aimed at, read before dispatch, to tell "nothing visible changed" from "the
/// target exposes nothing to compare".
struct EffectTarget {
    var opaque = false
    var reason: String?
}

struct EffectSettle {
    var milliseconds = 0
    var settled = true
    var interrupted: Failure?
}

extension Worker {
    func effectProcessAlive(_ pid: pid_t) -> Bool {
        if kill(pid, 0) != 0 && errno == ESRCH { return false }
        return runningApplication(pid).map { !$0.isTerminated } ?? true
    }

    func effectRead(_ pid: pid_t) -> EffectState {
        let started = Date()
        var state = effectReadBody(pid, started: started)
        state.durationMs = Int(Date().timeIntervalSince(started) * 1000)
        return state
    }

    private func effectReadBody(_ pid: pid_t, started: Date) -> EffectState {
        var state = EffectState()
        state.frontmost = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
        guard effectProcessAlive(pid) else { state.alive = false; return state }
        let app = AXUIElementCreateApplication(pid)
        let (focusCode, focusValue) = EffectRead.copy(app, kAXFocusedUIElementAttribute)
        if focusCode == .cannotComplete { state.complete = false; state.problem = "app_unresponsive"; return state }
        if focusCode == .apiDisabled { state.complete = false; state.problem = "accessibility_disabled"; return state }
        state.focused = EffectRead.element(focusValue)
        for row in windowInfo(pid) {
            guard let id = row["windowId"] as? Int, let bounds = (row["bounds"] as? [String: Any]).flatMap({ CGRect(dictionaryRepresentation: $0 as CFDictionary) }) else { continue }
            state.windows[id] = (row["title"] as? String ?? "", bounds)
        }
        state.rootElements = axWindows(pid)
        state.rootFrames = state.rootElements.map { frame($0) }
        var queue: [(AXUIElement, Int, Int)] = state.rootElements.enumerated().map { ($0.element, 0, $0.offset) }
        var index = 0
        var seen = Set<CFHashCode>()
        while index < queue.count {
            guard state.nodes.count < EffectNotifications.nodeLimit, Date().timeIntervalSince(started) < EffectNotifications.readBudget else { state.truncated = true; break }
            let (element, depth, root) = queue[index]; index += 1
            guard depth <= EffectNotifications.depthLimit else { state.truncated = true; continue }
            guard seen.insert(CFHash(element)).inserted else { continue }
            let (node, children, code) = EffectRead.node(element, root: root, origin: state.rootFrames[root]?.origin)
            if code == .cannotComplete { state.complete = false; state.problem = "app_unresponsive"; break }
            guard let node = node else { continue }
            state.nodes.append(node)
            for child in children { queue.append((child, depth + 1, root)) }
        }
        if let focused = state.focused {
            if let node = state.nodes.first(where: { CFEqual($0.element, focused) }) {
                state.focusedRole = node.role; state.focusedLabel = node.label
            } else {
                state.focusedRole = EffectRead.text(focused, kAXRoleAttribute)
                let title = EffectRead.text(focused, kAXTitleAttribute)
                state.focusedLabel = title.isEmpty ? state.focusedRole : "\(state.focusedRole) \"\(EffectText.preview(title, 60))\""
            }
        }
        return state
    }

    func effectTarget(_ input: [String: Any], _ state: Snapshot, before: EffectState) -> EffectTarget {
        let operation = input["operation"] as? String ?? ""
        switch operation {
        case "click", "scroll", "drag":
            if let id = input["elementId"] as? String, let item = state.targets[id] {
                return EffectNotifications.opaqueRoles.contains(item.role) ? EffectTarget(opaque: true, reason: "the target \(item.role) exposes no accessible state") : EffectTarget()
            }
            guard let x = input["x"] as? Double, let y = input["y"] as? Double else { return EffectTarget() }
            let app = AXUIElementCreateApplication(state.pid)
            AXUIElementSetMessagingTimeout(app, EffectNotifications.messagingTimeout)
            var hit: AXUIElement?
            guard AXUIElementCopyElementAtPosition(app, Float(x), Float(y), &hit) == .success, let element = hit else {
                return EffectTarget(opaque: true, reason: "no accessible element at the point")
            }
            let role = EffectRead.text(element, kAXRoleAttribute)
            return EffectNotifications.opaqueRoles.contains(role) ? EffectTarget(opaque: true, reason: "the point is on content that exposes no accessible element (\(role.isEmpty ? "none" : role))") : EffectTarget()
        case "type_text", "press_key", "paste":
            if before.focused == nil { return EffectTarget(opaque: true, reason: "the app reports no focused element") }
            return EffectNotifications.opaqueRoles.contains(before.focusedRole) ? EffectTarget(opaque: true, reason: "keyboard focus is on \(before.focusedRole), which exposes no accessible text") : EffectTarget()
        default: return EffectTarget()
        }
    }

    /// Waits until no AX notification arrived for `quiet` (at least `minimumSettle` after dispatch),
    /// capped by `cap`. Ends early on Stop, Pause or disconnect; never sends input.
    func effectSettle(_ monitor: EffectMonitor?, from dispatched: Date, cap: TimeInterval) -> EffectSettle {
        var result = effectSettleBody(monitor, from: dispatched, cap: cap)
        result.milliseconds = Int(Date().timeIntervalSince(dispatched) * 1000)
        return result
    }

    private func effectSettleBody(_ monitor: EffectMonitor?, from dispatched: Date, cap: TimeInterval) -> EffectSettle {
        var result = EffectSettle()
        while true {
            do {
                try feedback.check()
                if isCancelled() { try fail("cancelled", "The client disconnected while the action settled.") }
            } catch let failure as Failure { result.interrupted = failure; return result } catch { return result }
            let now = Date()
            let elapsed = now.timeIntervalSince(dispatched)
            if elapsed >= cap { result.settled = cap > 0 && (monitor?.lastAt.map { now.timeIntervalSince($0) >= EffectNotifications.quiet } ?? true); return result }
            let last = max(monitor?.lastAt ?? dispatched, dispatched)
            if elapsed >= EffectNotifications.minimumSettle, now.timeIntervalSince(last) >= EffectNotifications.quiet { return result }
            RunLoop.current.run(until: now.addingTimeInterval(0.01))
        }
    }

    /// The current input-monitor generation for the app, without joining or acknowledging anything.
    func effectInterventionToken(_ pid: pid_t) -> String? {
        interventions.status(owner: sessionID).first { $0["pid"] as? Int == Int(pid) }?["generation"] as? String
    }

    func effectElementID(_ element: AXUIElement, pid: pid_t) -> String? {
        stableIDs[pid]?.first { CFEqual($0.0, element) }?.1
    }

    func effectReport(before: EffectState, after: EffectState?, pid: pid_t, target: EffectTarget, settle: EffectSettle,
                      monitor: EffectMonitor?, externalInput: Bool, result: [String: Any]) -> [String: Any] {
        var details: [String: Any] = ["settleMs": settle.milliseconds, "settled": settle.settled,
            "readMs": [before.durationMs, after?.durationMs ?? 0], "nodes": [before.nodes.count, after?.nodes.count ?? 0]]
        if let monitor = monitor { details["notifications"] = monitor.counts } else { details["notifications"] = NSNull(); details["monitor"] = "unavailable" }
        if externalInput { details["externalInput"] = true }
        func report(_ kind: String, _ summary: String) -> [String: Any] {
            let prefix = externalInput ? "External input reached the app during the action; changes may be the user's. " : ""
            return ["kind": kind, "summary": prefix + summary, "details": details]
        }
        guard let after = after else {
            details["interrupted"] = settle.interrupted?.code ?? "unknown"
            return report("unknown", "Stopped (\(settle.interrupted?.code ?? "interrupted")) before the effect was read.")
        }
        if !after.alive { return report("changed", "The app terminated.") }
        guard before.alive else { return report("unknown", "The app was not running before the action.") }
        let complete = before.usable && after.usable
        details["complete"] = complete
        if !before.complete || !after.complete { details["problem"] = after.problem ?? before.problem ?? "incomplete" }
        var facts: [String] = []
        var changes: [String: Any] = [:]

        // Windows, by window-server ID.
        let opened = after.windows.keys.filter { before.windows[$0] == nil }.sorted()
        let closed = before.windows.keys.filter { after.windows[$0] == nil }.sorted()
        var moved: [Int] = [], retitled: [Int] = []
        for (id, now) in after.windows {
            guard let old = before.windows[id] else { continue }
            if abs(old.bounds.minX - now.bounds.minX) >= 1 || abs(old.bounds.minY - now.bounds.minY) >= 1 ||
                abs(old.bounds.width - now.bounds.width) >= 1 || abs(old.bounds.height - now.bounds.height) >= 1 { moved.append(id) }
            if old.title != now.title { retitled.append(id) }
        }
        if !opened.isEmpty {
            let titles = opened.map { after.windows[$0]!.title }
            changes["windowsOpened"] = opened.map { ["windowId": $0, "title": after.windows[$0]!.title] }
            facts.append("window opened: \(titles.map { "\"\(EffectText.preview($0, 60))\"" }.joined(separator: ", "))")
        }
        if !closed.isEmpty {
            changes["windowsClosed"] = closed.map { ["windowId": $0, "title": before.windows[$0]!.title] }
            facts.append("window closed: \(closed.map { "\"\(EffectText.preview(before.windows[$0]!.title, 60))\"" }.joined(separator: ", "))")
        }
        if !retitled.isEmpty {
            changes["windowsRetitled"] = retitled.map { ["windowId": $0, "from": before.windows[$0]!.title, "to": after.windows[$0]!.title] }
            facts.append("window title changed to \"\(EffectText.preview(after.windows[retitled[0]]!.title, 60))\"")
        }
        if !moved.isEmpty { changes["windowsMoved"] = moved; facts.append("\(moved.count) window\(moved.count == 1 ? "" : "s") moved or resized") }

        // Keyboard focus and the frontmost app.
        let focusMoved: Bool = {
            switch (before.focused, after.focused) {
            case (nil, nil): return false
            case let (old?, now?): return !CFEqual(old, now)
            default: return true
            }
        }()
        if focusMoved {
            changes["focus"] = ["from": before.focusedLabel, "to": after.focusedLabel, "elementId": (after.focused.flatMap { effectElementID($0, pid: pid) } as Any?) ?? NSNull()]
            facts.append(after.focused == nil ? "keyboard focus cleared" : "focus moved to \(after.focusedLabel)")
        }
        // Only switches involving the target: the user may switch between their own apps meanwhile.
        if before.frontmost != after.frontmost, before.frontmost == pid || after.frontmost == pid {
            changes["frontmostChanged"] = ["from": Int(before.frontmost), "to": Int(after.frontmost)]
            facts.append(after.frontmost == pid ? "the app came to the front" : "the frontmost app changed")
        }

        // Elements matched by identity.
        var index: [CFHashCode: [Int]] = [:]
        for (offset, node) in before.nodes.enumerated() { index[CFHash(node.element), default: []].append(offset) }
        var matched = Set<Int>()
        var values: [[String: Any]] = [], titles: [[String: Any]] = [], states: [[String: Any]] = []
        var movedNodes = 0, added: [EffectNode] = []
        for node in after.nodes {
            guard let offset = index[CFHash(node.element)]?.first(where: { !matched.contains($0) && CFEqual(before.nodes[$0].element, node.element) }) else {
                added.append(node); continue
            }
            matched.insert(offset)
            let old = before.nodes[offset]
            func entry(_ from: Any, _ to: Any) -> [String: Any] {
                ["role": node.role, "label": node.label, "elementId": effectElementID(node.element, pid: pid) ?? NSNull(), "from": from, "to": to]
            }
            if old.value != node.value, node.subrole != kAXSecureTextFieldSubrole {
                values.append(entry(old.value.map { EffectText.preview($0) } ?? NSNull(), node.value.map { EffectText.preview($0) } ?? NSNull()))
            }
            if old.title != node.title { titles.append(entry(EffectText.preview(old.title), EffectText.preview(node.title))) }
            if old.enabled != node.enabled { states.append(entry(["enabled": old.enabled as Any? ?? NSNull()], ["enabled": node.enabled as Any? ?? NSNull()])) }
            if old.selection != node.selection { states.append(entry(["selection": old.selection as Any? ?? NSNull()], ["selection": node.selection as Any? ?? NSNull()])) }
            if old.selected != node.selected { states.append(entry(["selected": old.selected as Any? ?? NSNull()], ["selected": node.selected as Any? ?? NSNull()])) }
            if old.frame != node.frame { movedNodes += 1 }
        }
        let removed = before.nodes.enumerated().filter { !matched.contains($0.offset) && !$0.element.anonymous }.map(\.element)
        let churn = added.filter(\.anonymous).count + before.nodes.enumerated().filter { !matched.contains($0.offset) && $0.element.anonymous }.count
        added.removeAll(where: \.anonymous)
        if churn > 0 { details["anonymousContainerChurn"] = churn }
        for item in values.prefix(3) {
            facts.append("value of \(item["label"]!) changed: \(json(item["from"])) → \(json(item["to"]))")
        }
        if values.count > 3 { facts.append("\(values.count - 3) more value changes") }
        for item in titles.prefix(2) { facts.append("title changed: \(json(item["from"])) → \(json(item["to"]))") }
        for item in states.prefix(2) {
            guard let from = item["from"] as? [String: Any], let key = from.keys.first, let to = item["to"] as? [String: Any] else { continue }
            let name = key == "selection" ? "text selection" : key
            facts.append("\(name) of \(item["label"]!) changed: \(json(from[key])) → \(json(to[key]))")
        }
        if states.count > 2 { facts.append("\(states.count - 2) more state changes") }
        if !values.isEmpty { changes["values"] = Array(values.prefix(8)) }
        if !titles.isEmpty { changes["titles"] = Array(titles.prefix(8)) }
        if !states.isEmpty { changes["states"] = Array(states.prefix(8)) }
        // Truncated or failed reads stop at different elements: only identity-matched changes count then.
        if complete {
            if !added.isEmpty {
                changes["added"] = added.count
                changes["addedExamples"] = added.prefix(4).map(\.label)
                facts.append("\(added.count) element\(added.count == 1 ? "" : "s") appeared (\(added.prefix(2).map(\.label).joined(separator: ", ")))")
            }
            if !removed.isEmpty {
                changes["removed"] = removed.count
                changes["removedExamples"] = removed.prefix(4).map(\.label)
                facts.append("\(removed.count) element\(removed.count == 1 ? "" : "s") disappeared (\(removed.prefix(2).map(\.label).joined(separator: ", ")))")
            }
        }
        if movedNodes > 0 { changes["moved"] = movedNodes; facts.append("\(movedNodes) element\(movedNodes == 1 ? "" : "s") moved or resized") }
        details["changes"] = changes

        // The scroll route reports its own readback: direction requested | opposite | none | unverified.
        let scrollDirection = (result["scroll"] as? [String: Any])?["direction"] as? String
        if scrollDirection == "opposite" { facts.insert("the scroll area moved away from the requested direction", at: 0) }
        if !facts.isEmpty {
            if !complete { details["partial"] = true }
            let summary = String(facts.prefix(5).joined(separator: "; ").prefix(600))
            return report("changed", summary.prefix(1).uppercased() + summary.dropFirst() + ".")
        }
        if !complete {
            return report("unknown", "The accessibility read was \(before.truncated || after.truncated ? "truncated" : "incomplete (\(details["problem"] ?? "error"))"); no change was visible in what was read.")
        }
        // A notification about an element both complete reads contain is accounted for by the diff
        // (for example a scroll bar still settling from an earlier step). One about an element
        // neither read contains (created and destroyed during the settle, a menu) is not.
        let unaccounted = (monitor?.notified ?? []).filter { item in
            !before.nodes.contains { CFEqual($0.element, item.element) } && !after.nodes.contains { CFEqual($0.element, item.element) } &&
                !after.rootElements.contains { CFEqual($0, item.element) } && !CFEqual(item.element, AXUIElementCreateApplication(pid))
        }
        if !unaccounted.isEmpty {
            let names = Set(unaccounted.map(\.name)).sorted().joined(separator: ", ")
            details["unaccountedNotifications"] = unaccounted.count
            return report("unknown", "The app reported \(names) for elements outside both reads (shown and removed during the settle, or outside the windows), and the reads show no difference.")
        }
        if scrollDirection == "none" {
            return report("no_visible_change", "The scroll area did not move (already at its end, or the input was ignored).")
        }
        if target.opaque, result["route"] as? String != "menu" {
            return report("unknown", "No accessibility change, but \(target.reason ?? "the target exposes no accessible state"); a screenshot can show whether it changed.")
        }
        return report("no_visible_change", "No change in windows, focus, values, titles or elements (accessibility only; pixels are not compared).")
    }

    private func json(_ value: Any?) -> String {
        guard let value = value, !(value is NSNull) else { return "none" }
        if let text = value as? String { return "\"\(text)\"" }
        return "\(value)"
    }

    /// The single native action entry point (`act`) with an effect report and an optional expectation.
    /// `reference` resolves expectation element IDs (the batch's authorizing observation).
    func actWithEffect(_ input: [String: Any], reference: Snapshot? = nil) throws -> [String: Any] {
        try withActionLock {
            let state = try validSnapshot(input)
            let expectation = try Expectation.parse(input["expect"], reference: reference ?? state, worker: self)
            let settleMs = input["settleMs"] as? Double ?? EffectNotifications.defaultSettleMs
            guard settleMs.isFinite, settleMs >= 0, settleMs <= 5000 else { try fail("invalid_input", "settleMs must be between 0 and 5000") }
            PhaseTimings.mark("validate")
            let next = wantsSuccessor(input, reference: reference)
            var input = input
            // A press the app answers late is reported, also in a batch, which stops after it
            // (docs/features/tool-loop.md, section 12d).
            input["reportLateAction"] = true
            if input["effect"] as? String != "full", expectation == nil { return try lateActionReport(actWithLightEffect(input, state, successor: next)) }
            let operation = input["operation"] as? String ?? "act"
            try feedback.begin(app: runningApplication(state.pid)?.localizedName ?? state.bundle, operation: operation, session: sessionID, pid: state.pid)
            defer { feedback.finish() }
            let before = effectRead(state.pid)
            // A hung app would make each registration wait for the messaging timeout.
            let monitor = before.problem == "app_unresponsive" ? nil : EffectMonitor(pid: state.pid)
            defer { monitor?.stop() }
            let target = effectTarget(input, state, before: before)
            let tokenBefore = effectInterventionToken(state.pid)
            let appElement = AXUIElementCreateApplication(state.pid)
            let windowsBefore = next ? (EffectRead.copy(appElement, kAXWindowsAttribute).1 as? [AnyObject])?.compactMap { EffectRead.element($0) } : nil
            try expectation?.prepare(worker: self, pid: state.pid)
            defer { expectation?.cancel(worker: self) }
            PhaseTimings.mark("effectBefore")
            var result = try act(input)
            PhaseTimings.mark("dispatch")
            let settle = effectSettle(monitor, from: Date(), cap: settleMs / 1000)
            PhaseTimings.mark("settle")
            let after = settle.interrupted == nil ? effectRead(state.pid) : nil
            let tokenAfter = effectInterventionToken(state.pid)
            var effect = effectReport(before: before, after: after, pid: state.pid, target: target, settle: settle,
                monitor: monitor, externalInput: tokenBefore != nil && tokenBefore != tokenAfter, result: result)
            // Compact unless asked for: kind and a one-line summary (failure mode 15e).
            if input["effect"] as? String != "full", expectation == nil {
                let summary = effect["summary"] as? String ?? ""
                effect = ["kind": effect["kind"] ?? "unknown",
                          "summary": summary.count > EffectNotifications.summaryLimit ? String(summary.prefix(EffectNotifications.summaryLimit - 1)) + "…" : summary]
            }
            result["effect"] = effect
            if let expectation = expectation {
                if let interrupted = settle.interrupted { result["expectationSkipped"] = interrupted.code }
                else {
                    let outcome = expectation.finish(worker: self, pid: state.pid)
                    if let skipped = outcome["skipped"] as? String { result["expectationSkipped"] = skipped } else { result["expectation"] = outcome }
                }
            }
            if next, settle.interrupted == nil {
                let windowsAfter = (EffectRead.copy(appElement, kAXWindowsAttribute).1 as? [AnyObject])?.compactMap { EffectRead.element($0) }
                // After a late press, only an app that answers again gets a next observation (12d).
                if result["lateAction"] != nil, windowsAfter == nil { PhaseTimings.mark("effectAfter"); return lateActionReport(result) }
                let opened = (windowsAfter ?? []).filter { window in !(windowsBefore ?? []).contains { CFEqual($0, window) } && !isSharingIndicator(window) }
                let focus = EffectRead.element(EffectRead.copy(appElement, kAXFocusedUIElementAttribute).1)
                let refreshed = [(input["elementId"] as? String).flatMap { state.targets[$0]?.element }, focus].compactMap { $0 }
                if let fresh = successor(after: state, refreshed: refreshed, opened: opened + successorRoots(monitor?.notified ?? []), focus: focus, windowsAfter: windowsAfter) {
                    result.merge(fresh) { current, _ in current }
                }
            }
            PhaseTimings.mark("effectAfter")
            return lateActionReport(result)
        }
    }
    /// An AX action the app answered late (-25204, see act()): dispatched, outcome shown only by the
    /// effect. The next observation is a fresh read after it when the app answered that read (a
    /// dialog the press opened is listed in its elements), none while the app is still busy.
    func lateActionReport(_ result: [String: Any]) -> [String: Any] {
        guard let late = result["lateAction"] as? [String: Any] else { return result }
        var output = result
        let kind = (result["effect"] as? [String: Any])?["kind"] as? String
        let next = result["observationId"] != nil
            ? "The observationId is a fresh read after it: check it before pressing again; never replay blindly."
            : "The app is still busy: observe before pressing again; never replay blindly."
        output["message"] = "\(late["action"] ?? "The action") got no answer in time (-25204: the app was busy, often with a dialog the press opened), so it is dispatched but unconfirmed; the effect is what changed since.\(kind == "changed" ? " It changed, so it most likely happened." : "") \(next)"
        return output
    }
    /// Elements of notifications that announce new UI to read for the successor: sheets, windows, menus.
    func successorRoots(_ notified: [(name: String, element: AXUIElement)]) -> [AXUIElement] {
        var roots: [AXUIElement] = []
        for item in notified where ["AXSheetCreated", "AXWindowCreated", "AXMenuOpened"].contains(item.name) && !roots.contains(where: { CFEqual($0, item.element) }) {
            roots.append(item.element)
        }
        return roots
    }
}

// MARK: - Light default check (failure mode 15f)

/// What the light check compares on one element: one multi-attribute read plus the value.
struct LightState: Equatable {
    var role = "", title = "", label = "", value = "", enabled = "", selected = "", selection = ""
}

extension Worker {
    func lightState(_ element: AXUIElement) -> LightState? {
        AXUIElementSetMessagingTimeout(element, EffectNotifications.messagingTimeout)
        let names = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
            kAXIdentifierAttribute, kAXEnabledAttribute, kAXSelectedAttribute, kAXSelectedTextRangeAttribute] as CFArray
        var raw: CFArray?
        guard AXUIElementCopyMultipleAttributeValues(element, names, [], &raw) == .success, let values = raw as? [AnyObject],
              values.count == 8, !EffectRead.isError(values[0]) else { return nil }
        var state = LightState()
        state.role = EffectRead.string(values[0]) ?? ""
        let secure = EffectRead.string(values[1]) == kAXSecureTextFieldSubrole
        state.title = EffectRead.string(values[2]) ?? ""
        state.enabled = EffectRead.bool(values[5]).map { "\($0)" } ?? ""
        state.selected = EffectRead.bool(values[6]).map { "\($0)" } ?? ""
        if !secure, CFGetTypeID(values[7]) == AXValueGetTypeID(), AXValueGetType(unsafeBitCast(values[7], to: AXValue.self)) == .cfRange {
            var range = CFRange()
            if AXValueGetValue(unsafeBitCast(values[7], to: AXValue.self), .cfRange, &range) { state.selection = "\(range.location):\(range.length)" }
        }
        if secure { state.value = "[REDACTED]" }
        else if !EffectNotifications.valueless.contains(state.role) {
            state.value = String((EffectRead.string(EffectRead.copy(element, kAXValueAttribute).1 as AnyObject?) ?? "").prefix(100_000))
        }
        let name = [state.title, EffectRead.string(values[3]) ?? "", state.role == "AXStaticText" ? state.value : "", EffectRead.string(values[4]) ?? ""]
            .first { !$0.isEmpty } ?? ""
        state.label = name.isEmpty ? state.role : "\(state.role) \"\(EffectText.preview(name, 60))\""
        return state
    }

    /// The default effect: targeted reads around the action and the notifications already delivered
    /// when it returns. No settle, no window traversal (failure mode 15f).
    func actWithLightEffect(_ input: [String: Any], _ state: Snapshot, successor next: Bool) throws -> [String: Any] {
        let pid = state.pid
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, EffectNotifications.messagingTimeout)
        func focused() -> AXUIElement? { EffectRead.element(EffectRead.copy(app, kAXFocusedUIElementAttribute).1) }
        // One IPC for the window list; only a window that appeared is checked for the screen-sharing
        // indicator a capture attaches to the app (axWindows skips it too).
        func windowList() -> [AXUIElement]? { (EffectRead.copy(app, kAXWindowsAttribute).1 as? [AnyObject])?.compactMap { EffectRead.element($0) } }
        let operation = input["operation"] as? String ?? ""
        var target: AXUIElement?
        var opaque: String?
        if let id = (input["elementId"] ?? input["targetElementId"]) as? String { target = state.targets[id]?.element }
        else if ["click", "scroll", "drag"].contains(operation), let x = input["x"] as? Double, let y = input["y"] as? Double {
            var hit: AXUIElement?
            if AXUIElementCopyElementAtPosition(app, Float(x), Float(y), &hit) == .success { target = hit }
        }
        let focusBefore = focused()
        if ["type_text", "press_key", "paste"].contains(operation) { target = focusBefore }
        let beforeTarget = target.flatMap(lightState)
        // Kept so a notification about the focused element counts only if it really changed
        // (failure mode 15i): a late notification from an earlier step about an unchanged field.
        let sameFocus = focusBefore.flatMap { focus in target.map { CFEqual($0, focus) } } ?? false
        let beforeFocusState = sameFocus ? beforeTarget : focusBefore.flatMap(lightState)
        if let role = beforeTarget?.role, EffectNotifications.opaqueRoles.contains(role) { opaque = role }
        if target == nil, ["click", "scroll", "drag", "type_text", "press_key", "paste"].contains(operation) { opaque = "none" }
        let windowsBefore = windowList()
        // The kept observer: drop what arrived before this action, then count what arrives during it.
        let monitor = LightMonitors.monitor(session: sessionID, pid: pid, bundle: state.bundle)
        for _ in 0..<32 where CFRunLoopRunInMode(.defaultMode, 0, true) == .handledSource {}
        monitor?.reset()
        PhaseTimings.mark("effectBefore")
        var result = try act(input)
        PhaseTimings.mark("dispatch")
        // Deliver notifications that already arrived; never wait for more.
        for _ in 0..<32 where CFRunLoopRunInMode(.defaultMode, 0, true) == .handledSource {}
        var facts: [String] = []
        var kind = "no_visible_change"
        // kill(pid, 0) instead of a Launch Services lookup on every action.
        if kill(pid, 0) != 0 && errno == ESRCH {
            LightMonitors.release(session: sessionID, pid: pid)
            result["effect"] = ["kind": "changed", "summary": "The app terminated."]
            return result
        }
        let afterTarget = target.flatMap(lightState)
        if let old = beforeTarget {
            if let now = afterTarget {
                if old.value != now.value { facts.append("value of \(now.label) changed: \"\(EffectText.preview(old.value, 40))\" → \"\(EffectText.preview(now.value, 40))\"") }
                else if old.title != now.title { facts.append("title changed: \"\(EffectText.preview(old.title, 40))\" → \"\(EffectText.preview(now.title, 40))\"") }
                else if old.selection != now.selection { facts.append("text selection of \(now.label) changed") }
                else if old.enabled != now.enabled || old.selected != now.selected { facts.append("\(now.label) changed state") }
            } else { facts.append("\(old.label) disappeared") }
        }
        let focusAfter = focused()
        switch (focusBefore, focusAfter) {
        case let (old?, now?) where !CFEqual(old, now): facts.append("focus moved to \(lightState(now)?.label ?? "another element")")
        case (nil, _?), (_?, nil): facts.append("keyboard focus changed")
        default:
            // The same focused element (not the target, compared above): did its text change?
            if !sameFocus, let focus = focusAfter, let old = beforeFocusState, let now = lightState(focus) {
                if old.value != now.value { facts.append("value of \(now.label) changed: \"\(EffectText.preview(old.value, 40))\" → \"\(EffectText.preview(now.value, 40))\"") }
                else if old.title != now.title || old.selection != now.selection { facts.append("\(now.label) changed") }
            }
        }
        let windowsAfter = windowList()
        var opened: [AXUIElement] = []
        if let old = windowsBefore, let now = windowsAfter {
            opened = now.filter { window in !old.contains { CFEqual($0, window) } && !isSharingIndicator(window) }
            if !opened.isEmpty { facts.append("a window opened (\(lightState(opened[0])?.label ?? "untitled"))") }
            else if old.contains(where: { window in !now.contains { CFEqual($0, window) } }) { facts.append("a window closed") }
        }
        if let scroll = result["scroll"] as? [String: Any], let direction = scroll["direction"] as? String {
            if direction == "requested" { facts.append("the scroll area moved") }
            else if direction == "opposite" { facts.append("the scroll area moved away from the requested direction") }
        }
        // Notifications about other elements: the app reported a change elsewhere (a label the
        // pressed button updates). Named from a fresh read of the element they concern.
        // The target's and the focused element's states were compared directly; a notification about
        // either only counts through that comparison, so a late one about an unchanged element is ignored.
        let compared = [target, focusBefore].compactMap { $0 }
        let reported = (monitor?.notified ?? []).filter { item in !compared.contains { CFEqual($0, item.element) } }
        if facts.isEmpty, !reported.isEmpty {
            let first = reported.first { $0.name != "AXUIElementDestroyed" }
            let name = first.flatMap { lightState($0.element) }?.label
            let names = Set(reported.map(\.name)).sorted().joined(separator: ", ")
            facts.append(name.map { "\($0) changed (\(names))" } ?? "the app reported \(names)")
        }
        if !facts.isEmpty { kind = "changed" }
        let summary: String
        if kind == "changed" {
            let text = String(facts.prefix(3).joined(separator: "; "))
            summary = text.prefix(1).uppercased() + text.dropFirst() + "."
        } else if (result["scroll"] as? [String: Any])?["direction"] as? String == "none" {
            summary = "The scroll area did not move (already at its end, or the input was ignored)."
        } else if let opaque = opaque, result["route"] as? String != "menu" {
            kind = "unknown"
            summary = "No change reported, but the target (\(opaque)) exposes no accessible state; a screenshot or effect: \"full\" can show more."
        } else {
            summary = "No change to the target, focus or windows (light check; effect: \"full\" compares the whole window)."
        }
        result["effect"] = ["kind": kind, "summary": summary.count > EffectNotifications.summaryLimit ? String(summary.prefix(EffectNotifications.summaryLimit - 1)) + "…" : summary]
        // A late AX action (the app was busy) gets a next observation only when the app answered the
        // window read after it (docs/features/tool-loop.md, section 12d).
        if next, result["lateAction"] == nil || windowsAfter != nil {
            // Focus did not move: the element that had it may still have changed (typed text).
            let refreshed = [target, focusAfter].compactMap { $0 }
            var newFocus: AXUIElement?
            if let now = focusAfter, focusBefore.map({ !CFEqual($0, now) }) ?? true { newFocus = now }
            if let fresh = successor(after: state, refreshed: refreshed, opened: opened + successorRoots(monitor?.notified ?? []), focus: newFocus, windowsAfter: windowsAfter) {
                result.merge(fresh) { current, _ in current }
            }
        }
        PhaseTimings.mark("effectAfter")
        return result
    }
}
