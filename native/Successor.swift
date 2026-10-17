import AppKit
import ApplicationServices

// The observation a single action returns for the next step (docs/features/tool-loop.md, section
// 1). It authorizes one action like any observation. Elements from the observation the action
// used are carried over and checked with fresh reads when used, frame included; elements the
// action brought up (a window or sheet it opened, a menu, the newly focused element) are read now
// and returned with their IDs. Windows are read after the action.

extension Worker {
    static let successorElementLimit = 60
    static let successorDepthLimit = 12
    static let successorBudget: TimeInterval = 0.12

    /// - refreshed: elements the action may have changed (its target, the focused element); read
    ///   again so the next action compares with their state now.
    /// - opened: roots of new UI (windows, sheets, menus) whose subtrees are read, bounded.
    /// - windowsAfter: the app's AX windows after the action, when the caller already read them.
    func successor(after state: Snapshot, refreshed: [AXUIElement], opened: [AXUIElement], focus: AXUIElement?,
                   windowsAfter: [AXUIElement]? = nil) -> [String: Any]? {
        guard kill(state.pid, 0) == 0 || errno != ESRCH else { return nil }
        let pid = state.pid
        let root = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(root, EffectNotifications.messagingTimeout)
        // Coordinates are allowed in windows still where the observation saw them, and in windows the
        // action opened (their elements are in this result). A window that moved or resized is left
        // out, as a batch leaves it out: coordinates taken before the change would miss.
        let listed = windowsAfter ?? (attribute(root, kAXWindowsAttribute) as? [AXUIElement] ?? [])
        let openedFrames = opened.filter { textAttribute($0, kAXRoleAttribute) == kAXWindowRole }.compactMap(frame)
        var windows: [CGRect] = []
        for window in listed {
            guard let rect = frame(window) else { continue }
            if state.windows.contains(where: { Worker.sameFrame($0, rect) }) || openedFrames.contains(where: { Worker.sameFrame($0, rect) }) { windows.append(rect) }
        }
        var targets = state.targets
        var carried = state.carried.union(state.targets.keys)
        for element in refreshed {
            guard let key = targets.first(where: { CFEqual($0.value.element, element) })?.key else { continue }
            let role = textAttribute(element, kAXRoleAttribute)
            guard !role.isEmpty else { targets.removeValue(forKey: key); carried.remove(key); continue }
            targets[key] = Target(element: element, role: role, title: textAttribute(element, kAXTitleAttribute),
                                  value: secure(element) ? "[REDACTED]" : textAttribute(element, kAXValueAttribute), frame: frame(element))
            carried.remove(key)
        }
        var rows: [[String: Any]] = []
        let deadline = Date().addingTimeInterval(Self.successorBudget)
        var truncated = false
        var seen = Set<CFHashCode>()
        func key(for element: AXUIElement) -> String {
            if let existing = stableIDs[pid]?.first(where: { CFEqual($0.0, element) }) { return existing.1 }
            let key = String(nextElementID)
            nextElementID += 1
            stableIDs[pid, default: []].append((element, key))
            return key
        }
        func visit(_ element: AXUIElement, _ depth: Int, _ parent: String?, maxDepth: Int = Self.successorDepthLimit) {
            guard rows.count < Self.successorElementLimit, depth <= maxDepth, Date() < deadline else { if depth <= maxDepth { truncated = true }; return }
            guard seen.insert(CFHash(element)).inserted else { return }
            let role = textAttribute(element, kAXRoleAttribute)
            guard !role.isEmpty else { return }
            let id = key(for: element)
            let title = textAttribute(element, kAXTitleAttribute)
            let isSecure = secure(element)
            let value = isSecure ? "[REDACTED]" : textAttribute(element, kAXValueAttribute)
            let bounds = frame(element)
            targets[id] = Target(element: element, role: role, title: title, value: value, frame: bounds)
            carried.remove(id)
            var row: [String: Any] = ["elementId": id, "role": role, "title": String(title.prefix(1000)), "value": String(value.prefix(4000)),
                                      "description": String(textAttribute(element, kAXDescriptionAttribute).prefix(1000)), "actions": actions(element),
                                      "depth": depth, "secure": isSecure]
            if let parent = parent { row["parent"] = parent }
            if let bounds = bounds { row["bounds"] = rectJSON(bounds) }
            if let enabled = attribute(element, kAXEnabledAttribute) as? Bool, !enabled { row["enabled"] = false }
            if attribute(element, kAXFocusedAttribute) as? Bool == true { row["focused"] = true }
            rows.append(row)
            guard !isSecure else { return }
            guard depth < maxDepth else { return }
            for child in attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] { visit(child, depth + 1, id, maxDepth: maxDepth) }
        }
        for element in opened where !state.targets.values.contains(where: { CFEqual($0.element, element) }) { visit(element, 0, nil) }
        // The focused element itself (a field the action focused), not its subtree (a web area's).
        if let focus = focus, !targets.values.contains(where: { CFEqual($0.element, focus) }) { visit(focus, 0, nil, maxDepth: 0) }
        let id = UUID().uuidString
        // At most one live observation per app: this one.
        snapshots = snapshots.filter { $0.value.pid != pid && Date().timeIntervalSince($0.value.created) < maxAge }
        snapshots[id] = Snapshot(id: id, pid: pid, bundle: state.bundle, created: Date(), targets: targets, windows: windows,
                                 interventionToken: state.interventionToken, carried: carried)
        var result: [String: Any] = ["observationId": id]
        if !rows.isEmpty { result["elements"] = rows }
        if truncated { result["elementsTruncated"] = true }
        return result
    }

    /// Whether this action should return a successor: single tools only (not batch steps, not
    /// `cua`, which observes before each action itself).
    /// An action authorized by a screenshot (CaptureObservation.swift) returns none either: the
    /// next action's coordinates would no longer be that image's pixels.
    func wantsSuccessor(_ input: [String: Any], reference: Snapshot?) -> Bool {
        reference == nil && input["successor"] as? Bool != false && input["coordinateSpace"] as? String != "screenshot"
    }
}
