import AppKit
import ApplicationServices

/// Semantic descriptions and fresh target resolution for compiled workflows and teach anchors
/// (docs/features/workflows.md). Read-only: nothing here sends input. Every element is described
/// by what a person would recognize (window title, role, accessible name, identifier, ancestor
/// path), never by the worker's element ids, which mean nothing in another session.
enum WorkflowAX {
    static let maxDepth = 40
    static let nameLimit = 200

    static func children(_ element: AXUIElement) -> [AXUIElement] { attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] }
    static func role(_ element: AXUIElement) -> String { textAttribute(element, kAXRoleAttribute) }
    static func identifier(_ element: AXUIElement) -> String { textAttribute(element, kAXIdentifierAttribute) }

    /// The name a person reads for the element: its title, then its AX description, the title of
    /// the element that labels it, its placeholder, and for static text its value.
    static func name(_ element: AXUIElement, role: String) -> (name: String, source: String) {
        func clip(_ value: String) -> String { String(value.trimmingCharacters(in: .whitespacesAndNewlines).prefix(nameLimit)) }
        let title = clip(textAttribute(element, kAXTitleAttribute))
        if !title.isEmpty { return (title, "title") }
        let description = clip(textAttribute(element, kAXDescriptionAttribute))
        if !description.isEmpty { return (description, "description") }
        if let label = AXActionSupport.element(attribute(element, kAXTitleUIElementAttribute)) {
            let text = clip(textAttribute(label, kAXValueAttribute).isEmpty ? textAttribute(label, kAXTitleAttribute) : textAttribute(label, kAXValueAttribute))
            if !text.isEmpty { return (text, "label") }
        }
        let placeholder = clip(textAttribute(element, "AXPlaceholderValue"))
        if !placeholder.isEmpty { return (placeholder, "placeholder") }
        if role == kAXStaticTextRole, !secure(element) {
            let value = clip(textAttribute(element, kAXValueAttribute))
            if !value.isEmpty { return (value, "value") }
        }
        return ("", "none")
    }

    static func isWindow(_ element: AXUIElement) -> Bool { role(element) == kAXWindowRole }

    /// The window that contains the element (the element itself for a window).
    static func window(of element: AXUIElement) -> AXUIElement? {
        if isWindow(element) { return element }
        if let window = AXActionSupport.element(attribute(element, kAXWindowAttribute)), isWindow(window) { return window }
        var current = element
        for _ in 0..<maxDepth {
            guard let parent = AXActionSupport.element(attribute(current, kAXParentAttribute)) else { return nil }
            if isWindow(parent) { return parent }
            current = parent
        }
        return nil
    }

    /// Ancestors from the window's child down to the element's parent (window excluded).
    static func ancestors(of element: AXUIElement, in window: AXUIElement) -> [AXUIElement]? {
        if CFEqual(element, window) { return [] }
        var chain: [AXUIElement] = []
        var current = element
        for _ in 0..<maxDepth {
            guard let parent = AXActionSupport.element(attribute(current, kAXParentAttribute)) else { return nil }
            if CFEqual(parent, window) { return chain.reversed() }
            chain.append(parent)
            current = parent
        }
        return nil
    }

    /// One path level: role, names, and the ordinal among same-role siblings.
    static func level(_ element: AXUIElement, parent: AXUIElement?) -> [String: Any] {
        let role = role(element)
        let (name, source) = name(element, role: role)
        var row: [String: Any] = ["role": role]
        let subrole = textAttribute(element, kAXSubroleAttribute)
        if !subrole.isEmpty { row["subrole"] = subrole }
        let identifier = identifier(element)
        if !identifier.isEmpty { row["identifier"] = identifier }
        if !name.isEmpty { row["name"] = name; row["nameSource"] = source }
        if let parent = parent {
            let siblings = children(parent)
            row["index"] = siblings.filter { self.role($0) == role }.firstIndex { CFEqual($0, element) } ?? -1
            row["childIndex"] = siblings.firstIndex { CFEqual($0, element) } ?? -1
        }
        return row
    }

    static func windowJSON(_ window: AXUIElement) -> [String: Any] {
        var row: [String: Any] = ["title": textAttribute(window, kAXTitleAttribute), "role": role(window)]
        let subrole = textAttribute(window, kAXSubroleAttribute)
        if !subrole.isEmpty { row["subrole"] = subrole }
        if let id = TopologyPrivate.windowID(window) { row["windowId"] = id }
        if let bounds = frame(window) { row["frame"] = rectJSON(bounds) }
        return row
    }

    /// The full semantic description of one element. Secure values are never read.
    static func describe(_ element: AXUIElement) -> [String: Any] {
        let role = role(element)
        let isSecure = secure(element)
        var item = level(element, parent: nil)
        item["title"] = String(textAttribute(element, kAXTitleAttribute).prefix(nameLimit))
        item["description"] = String(textAttribute(element, kAXDescriptionAttribute).prefix(nameLimit))
        item["secure"] = isSecure
        if !isSecure, role != kAXStaticTextRole || item["nameSource"] as? String != "value" {
            let value = textAttribute(element, kAXValueAttribute)
            if !value.isEmpty { item["value"] = String(value.prefix(500)) }
        }
        if let bounds = frame(element) { item["frame"] = rectJSON(bounds) }
        if let enabled = attribute(element, kAXEnabledAttribute) as? Bool { item["enabled"] = enabled }
        if let focused = attribute(element, kAXFocusedAttribute) as? Bool { item["focused"] = focused }
        item["actions"] = actions(element)
        var result: [String: Any] = ["element": item]
        guard let window = window(of: element) else { result["path"] = []; return result }
        result["window"] = windowJSON(window)
        if let bounds = frame(element), let windowFrame = frame(window) {
            item["relativeFrame"] = rectJSON(CGRect(x: bounds.minX - windowFrame.minX, y: bounds.minY - windowFrame.minY, width: bounds.width, height: bounds.height))
            result["element"] = item
        }
        guard let chain = ancestors(of: element, in: window) else { result["path"] = []; return result }
        var path: [[String: Any]] = []
        var parent: AXUIElement = window
        var indexPath: [Int] = []
        for ancestor in chain {
            let row = level(ancestor, parent: parent)
            path.append(row)
            indexPath.append(row["childIndex"] as? Int ?? -1)
            parent = ancestor
        }
        if !CFEqual(element, window) {
            let own = level(element, parent: parent)
            item["index"] = own["index"]
            indexPath.append(own["childIndex"] as? Int ?? -1)
            result["element"] = item
        }
        result["path"] = path
        result["indexPath"] = indexPath
        return result
    }

    static func element(atIndexPath path: [Int], from window: AXUIElement) -> AXUIElement? {
        var current = window
        for index in path {
            let kids = children(current)
            guard index >= 0, index < kids.count else { return nil }
            current = kids[index]
        }
        return current
    }

    /// Follows a recorded ancestor path: at each level one same-role child chosen by a unique
    /// identifier, else a unique name, else the recorded ordinal.
    static func follow(_ levels: [[String: Any]], from window: AXUIElement) -> AXUIElement? {
        var current = window
        for level in levels {
            guard let wanted = level["role"] as? String, !wanted.isEmpty else { return nil }
            let kids = children(current).filter { role($0) == wanted }
            var picked: AXUIElement?
            if let id = level["identifier"] as? String, !id.isEmpty {
                let matches = kids.filter { identifier($0) == id }
                if matches.count == 1 { picked = matches[0] }
            }
            if picked == nil, let label = level["name"] as? String, !label.isEmpty {
                let matches = kids.filter { name($0, role: wanted).name == label }
                if matches.count == 1 { picked = matches[0] }
            }
            if picked == nil, let index = level["index"] as? Int, index >= 0, index < kids.count { picked = kids[index] }
            guard let next = picked else { return nil }
            current = next
        }
        return current
    }
}

extension Worker {
    /// Describes an element of an observation, the element under a point, or the focused element.
    func workflowDescribe(_ input: [String: Any]) throws -> [String: Any] {
        let state = try validSnapshot(input)
        guard let app = runningApplication(state.pid) else { try fail("app_terminated", "Observed process no longer exists") }
        var element: AXUIElement?
        var extra: [String: Any] = [:]
        if let id = input["elementId"] as? String {
            guard let item = state.targets[id] else { try fail("unknown_element", "Element is not in this observation") }
            element = item.element
        } else if let x = input["x"] as? Double, let y = input["y"] as? Double, x.isFinite, y.isFinite {
            var found: AXUIElement?
            if AXUIElementCopyElementAtPosition(AXUIElementCreateApplication(state.pid), Float(x), Float(y), &found) == .success, let hit = found {
                var pid: pid_t = 0
                if AXUIElementGetPid(hit, &pid) == .success, pid == state.pid { element = hit }
            }
            extra["point"] = ["x": x, "y": y]
        } else if input["focused"] as? Bool == true {
            element = focusedElement(state.pid)
        } else { try fail("invalid_input", "Supply elementId, x and y, or focused") }
        var result: [String: Any] = ["app": appJSON(app)]
        result.merge(extra) { current, _ in current }
        guard let element = element else { result["found"] = false; return result }
        result["found"] = true
        result.merge(WorkflowAX.describe(element)) { current, _ in current }
        if let key = state.targets.first(where: { CFEqual($0.value.element, element) })?.key { result["elementId"] = key }
        if let window = WorkflowAX.window(of: element), let windowFrame = frame(window), let point = extra["point"] as? [String: Double] {
            result["relativePoint"] = ["x": (point["x"] ?? 0) - windowFrame.minX, "y": (point["y"] ?? 0) - windowFrame.minY]
        }
        return result
    }

    /// Resolves a recorded target in a fresh observation: cache, identifier, role with accessible
    /// name, ancestor path. Each strategy must yield exactly one element of the recorded role in
    /// the recorded window; ambiguity moves to the next strategy, never to a choice.
    func workflowResolve(_ input: [String: Any]) throws -> [String: Any] {
        let state = try validSnapshot(input)
        guard let target = input["target"] as? [String: Any], let role = target["role"] as? String, !role.isEmpty else {
            try fail("invalid_input", "target.role is required")
        }
        let wantedWindow = (target["window"] as? [String: Any])?["title"] as? String
        let windows = axWindows(state.pid)
        var chosen = windows.filter { wantedWindow == nil || textAttribute($0, kAXTitleAttribute) == wantedWindow }
        var windowFallback = false
        if chosen.isEmpty, windows.count == 1 { chosen = windows; windowFallback = true }
        var tried: [[String: Any]] = []
        func output(_ element: AXUIElement, _ strategy: String) -> [String: Any]? {
            guard let key = state.targets.first(where: { CFEqual($0.value.element, element) })?.key else { return nil }
            var described = WorkflowAX.describe(element)
            described["elementId"] = key
            described["strategy"] = strategy
            described["resolved"] = true
            described["windowFallback"] = windowFallback
            described["tried"] = tried
            return described
        }
        guard !chosen.isEmpty else {
            return ["resolved": false, "code": "window_not_found", "tried": tried,
                    "windows": windows.map { WorkflowAX.windowJSON($0) }]
        }
        let subrole = target["subrole"] as? String ?? ""
        func inWindow(_ element: AXUIElement) -> Bool {
            guard let window = WorkflowAX.window(of: element) else { return false }
            return chosen.contains { CFEqual($0, window) }
        }
        // Candidates of the recorded role from this observation only: anything acted on needs its id.
        let sameRole = state.targets.values.filter { $0.role == role }.map(\.element).filter { element in
            (subrole.isEmpty || textAttribute(element, kAXSubroleAttribute) == subrole) && inWindow(element)
        }
        // 1. The step's cache: the element at the cached index path, if it still looks the same.
        if let cache = input["cache"] as? [String: Any], let path = cache["indexPath"] as? [Int] {
            for window in chosen where (cache["windowTitle"] as? String).map({ $0 == textAttribute(window, kAXTitleAttribute) }) ?? true {
                guard let element = WorkflowAX.element(atIndexPath: path, from: window), WorkflowAX.role(element) == role else { continue }
                let same = (cache["identifier"] as? String ?? "") == WorkflowAX.identifier(element)
                    && (cache["name"] as? String ?? "") == WorkflowAX.name(element, role: role).name
                    && (cache["subrole"] as? String ?? "") == textAttribute(element, kAXSubroleAttribute)
                var sized = true
                if let size = cache["size"] as? [String: Double], let bounds = frame(element) {
                    sized = abs(bounds.width - (size["width"] ?? -100)) <= 2 && abs(bounds.height - (size["height"] ?? -100)) <= 2
                }
                if same, sized, let found = output(element, "cache") { return found }
            }
            tried.append(["strategy": "cache", "matches": 0, "verdict": "stale"])
        }
        // 2. Identifier, 3. role with accessible name.
        if let id = target["identifier"] as? String, !id.isEmpty {
            let matches = sameRole.filter { WorkflowAX.identifier($0) == id }
            tried.append(["strategy": "identifier", "matches": matches.count])
            if matches.count == 1, let found = output(matches[0], "identifier") { return found }
        }
        if let label = target["name"] as? String, !label.isEmpty {
            let matches = sameRole.filter { WorkflowAX.name($0, role: role).name == label }
            tried.append(["strategy": "role_name", "matches": matches.count])
            if matches.count == 1, let found = output(matches[0], "role_name") { return found }
        }
        // 4. Ancestor path from the window.
        if let path = target["path"] as? [[String: Any]] {
            var own: [String: Any] = ["role": role]
            for key in ["identifier", "name", "index"] { if let value = target[key] { own[key] = value } }
            let found = chosen.compactMap { WorkflowAX.follow(path + [own], from: $0) }
            let unique = found.reduce(into: [AXUIElement]()) { list, element in if !list.contains(where: { CFEqual($0, element) }) { list.append(element) } }
            tried.append(["strategy": "ancestor_path", "matches": unique.count])
            if unique.count == 1, let match = output(unique[0], "ancestor_path") { return match }
        }
        // Not resolved: report what is there, so the caller can explain the divergence.
        let candidates = sameRole.prefix(8).map { element -> [String: Any] in
            var row = WorkflowAX.level(element, parent: nil)
            if !secure(element) { let value = textAttribute(element, kAXValueAttribute); if !value.isEmpty { row["value"] = String(value.prefix(200)) } }
            return row
        }
        let ambiguous = tried.contains { ($0["matches"] as? Int ?? 0) > 1 }
        return ["resolved": false, "code": ambiguous ? "target_ambiguous" : "target_not_found", "tried": tried,
                "candidates": Array(candidates), "windowFallback": windowFallback]
    }
}
