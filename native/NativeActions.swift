import AppKit
import ApplicationServices
import Darwin

/// Typing safeguards (`disableSubstitutions`, `mode: "replace"` with an overwrite guard),
/// `target: "focused"`, hover, drag paths, quitting apps and background context menus.
/// See docs/features/native-actions.md for the failure modes and the measurements.
extension Worker {
    // MARK: Focused target

    /// The app's own AXFocusedUIElement, never a search of its windows (`target: "focused"`).
    func strictFocusedElement(_ pid: pid_t) throws -> AXUIElement {
        let root = AXUIElementCreateApplication(pid)
        guard let element = AXActionSupport.element(attribute(root, kAXFocusedUIElementAttribute)),
              ![kAXWindowRole, kAXApplicationRole].contains(textAttribute(element, kAXRoleAttribute)) else {
            try refuse("no_focused_element", "The app reports no focused element (AXFocusedUIElement), so there is nothing to target. Nothing was sent; focus a control first or target an element or point.")
        }
        return element
    }
    func describeElement(_ element: AXUIElement, _ state: Snapshot?) -> [String: Any] {
        var info: [String: Any] = ["role": textAttribute(element, kAXRoleAttribute), "subrole": textAttribute(element, kAXSubroleAttribute),
                                   "title": String(textAttribute(element, kAXTitleAttribute).prefix(200)),
                                   "description": String(textAttribute(element, kAXDescriptionAttribute).prefix(200))]
        if let rect = frame(element) { info["bounds"] = rectJSON(rect) }
        if let state = state, let id = state.targets.first(where: { CFEqual($0.value.element, element) })?.key { info["elementId"] = id }
        if secure(element) { info["secure"] = true }
        return info
    }
    /// Pre-act checks for these actions, before any input, feedback or observation use.
    func prepareNativeAction(_ input: [String: Any]) throws -> [String: Any] {
        if input["operation"] as? String == "move", input["foreground"] as? String != "lease", (input["pointerRoute"] as? String ?? "auto") == "auto" {
            let state = try validSnapshot(input)
            if PointerPolicy.kind(runningApplication(state.pid)) == .appkit, NSWorkspace.shared.frontmostApplication?.processIdentifier != state.pid {
                // Invalid targets keep their own errors.
                var point = CGPoint.zero
                if input["elementId"] != nil { if let rect = frame(try target(input, state)) { point = CGPoint(x: rect.midX, y: rect.midY) } }
                else { point = try self.point(input, state) }
                let help = hoverHelp(input, state, point)
                throw Failure(code: "hover_requires_foreground", message: "AppKit apps show hover effects and tool tips only for the real pointer, which background input never moves; nothing was sent.\(help.isEmpty ? "" : " The element's tool tip is in details.help.") Use foreground: \"lease\" if the user's policy allows it, or the browser tools for a web page.",
                              details: help.isEmpty ? ["appKind": "appkit"] : ["appKind": "appkit", "help": help])
            }
        }
        return try resolveFocusedTarget(input)
    }
    /// `target: "focused"` on a click becomes an element click on whatever is focused now (AXPress
    /// when it has one, else its centre). The element joins the observation under its own ID, or
    /// "focused" when the observation did not include it, so act() validates it like any element.
    func resolveFocusedTarget(_ input: [String: Any]) throws -> [String: Any] {
        guard let target = input["target"], !(target is NSNull) else { return input }
        guard target as? String == "focused" else { try fail("invalid_input", "target accepts only \"focused\"") }
        let operation = input["operation"] as? String ?? ""
        guard ["click", "type_text", "press_key"].contains(operation) else { try fail("invalid_input", "target \"focused\" applies to click, type_text and press_key") }
        guard input["elementId"] == nil, input["x"] == nil, input["y"] == nil, input["textId"] == nil else {
            try fail("invalid_input", "Supply target \"focused\" or an element, text or point, not both")
        }
        let state = try validSnapshot(input)
        let element = try strictFocusedElement(state.pid)
        // type_text and press_key resolve the focus again when they run; nothing focused is refused
        // here, before the action starts.
        guard operation == "click" else { return input }
        var output = input
        output["resolvedFocus"] = describeElement(element, state)
        if let id = state.targets.first(where: { CFEqual($0.value.element, element) })?.key { output["elementId"] = id; return output }
        guard frame(element).map({ $0.width > 0 && $0.height > 0 }) == true || actions(element).contains(kAXPressAction) else {
            try refuse("focused_frame_unavailable", "The focused element has no frame and no AXPress action, so it cannot be clicked. Nothing was sent.")
        }
        var targets = state.targets
        targets["focused"] = Target(element: element, role: textAttribute(element, kAXRoleAttribute), title: textAttribute(element, kAXTitleAttribute),
                                    value: secure(element) ? "[REDACTED]" : textAttribute(element, kAXValueAttribute))
        snapshots[state.id] = Snapshot(id: state.id, pid: state.pid, bundle: state.bundle, created: state.created, targets: targets,
                                       windows: state.windows, interventionToken: state.interventionToken, carried: state.carried, image: state.image)
        output["elementId"] = "focused"
        return output
    }

    // MARK: Typing

    /// Text value of an element when it is a string (numbers and other values do not count).
    func stringValue(_ element: AXUIElement) -> String? { attribute(element, kAXValueAttribute) as? String }
    func selectedRange(_ element: AXUIElement) -> CFRange? {
        guard let value = attribute(element, kAXSelectedTextRangeAttribute), CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
        var range = CFRange()
        return AXValueGetValue(unsafeBitCast(value, to: AXValue.self), .cfRange, &range) ? range : nil
    }
    static func preview(_ text: String, limit: Int = 500) -> (text: String, truncated: Bool) {
        (String(text.prefix(limit)), text.count > limit)
    }
    /// The differing middle of two strings, bounded, for error details.
    static func difference(expected: String, actual: String) -> [String: Any] {
        let e = Array(expected), a = Array(actual)
        var prefix = 0
        while prefix < min(e.count, a.count), e[prefix] == a[prefix] { prefix += 1 }
        var suffix = 0
        while suffix < min(e.count, a.count) - prefix, e[e.count - 1 - suffix] == a[a.count - 1 - suffix] { suffix += 1 }
        return ["offset": prefix, "expected": String(String(e[prefix..<(e.count - suffix)]).prefix(200)),
                "actual": String(String(a[prefix..<(a.count - suffix)]).prefix(200)), "expectedLength": e.count, "actualLength": a.count]
    }
    /// The overwrite guard: refuses a non-empty field unless `overwrite`, then selects all of it.
    func prepareReplace(_ element: AXUIElement, overwrite: Bool) throws -> [String: Any] {
        guard let value = stringValue(element), AXActionSupport.settable(element, kAXSelectedTextRangeAttribute) else {
            try refuse("replace_unsupported", "The focused element exposes no readable text value or settable selection, so its content can neither be checked nor selected. Nothing was typed; use insert mode or another element.")
        }
        let shown = Worker.preview(value)
        let info: [String: Any] = ["previousText": shown.text, "previousLength": value.count, "previousTruncated": shown.truncated]
        if !value.isEmpty, !overwrite {
            throw Failure(code: "would_replace_content", message: "The field already contains \(value.count) characters. Nothing was typed. details.previousText has up to 500 of them; pass overwrite: true to replace the content, or use insert mode.", details: info, sentNothing: true)
        }
        var all = CFRange(location: 0, length: (value as NSString).length)
        guard let selection = AXValueCreate(.cfRange, &all) else { try fail("range_failed", "Cannot construct the selection") }
        try checkAction()
        guard stringValue(element) == value else { try refuse("content_changed", "The field changed while the replacement was prepared. Nothing was typed; observe again.") }
        try axCheck(AXUIElementSetAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, selection), "select field content")
        guard let now = selectedRange(element), now.location == 0, now.length == all.length else {
            try fail("replace_selection_failed", "The field did not select its whole content. Nothing was typed; observe again.")
        }
        return info
    }
    /// macos_type_text / cua typeText with the new options. Returns nil when none is used, so the
    /// existing route runs unchanged.
    func typeTextAction(_ input: [String: Any], _ state: Snapshot, foreground: Bool) throws -> [String: Any]? {
        let text = try string(input, "text")
        // A trailing newline into a one-line field means Return, as on a keyboard; inserted through
        // Accessibility it became part of the value and nothing was submitted (MacArena run, Safari's
        // address field). The text goes first, then Return, posted to the app like the text.
        if text.hasSuffix("\n") || text.hasSuffix("\r"), let field = focusedElement(state.pid),
           [kAXTextFieldRole, kAXComboBoxRole].contains(textAttribute(field, kAXRoleAttribute)), !secure(field) {
            let body = String(text.dropLast(text.hasSuffix("\r\n") ? 2 : 1))
            var typed: [String: Any] = [:]
            if !body.isEmpty {
                var rest = input
                rest["text"] = body
                typed = try typeTextAction(rest, state, foreground: foreground) ?? [:]
            }
            try checkAction()
            try sendKey(["return"], state.pid)
            typed["submitted"] = "return"
            return typed
        }
        let mode = input["mode"] as? String ?? "insert"
        let route = input["textRoute"] as? String ?? "auto"
        guard ["insert", "replace"].contains(mode) else { try fail("invalid_input", "mode must be insert or replace") }
        guard ["auto", "accessibility", "keys", "value"].contains(route) else { try fail("invalid_input", "textRoute must be auto, accessibility, keys or value") }
        let protect = input["disableSubstitutions"] as? Bool == true
        let focusedOnly = input["target"] as? String == "focused"
        if mode == "insert", route == "auto", !protect, !focusedOnly {
            try typeText(text, pid: state.pid, foreground: foreground)
            return nil
        }
        let element: AXUIElement
        if focusedOnly { element = try strictFocusedElement(state.pid) }
        else {
            guard let found = focusedElement(state.pid) else { try refuse("no_text_focus", "Nothing in the app has keyboard focus, so typing would only play the alert sound. Nothing was typed; click or focus a text field first.") }
            element = found
        }
        // Secure fields: refused before anything is read.
        guard !secure(element) else { try fail("secure_field", "Text input into secure fields is not supported") }
        var result: [String: Any] = [:]
        if focusedOnly { result["focusedTarget"] = describeElement(element, state) }
        if mode == "replace" { result["replaced"] = try prepareReplace(element, overwrite: input["overwrite"] as? Bool == true) }
        let beforeValue = stringValue(element)
        let beforeRange = selectedRange(element)
        var substitutions: [String: Any] = [:]
        var owner: SubstitutionSuspension?
        if protect {
            let (suspension, report) = try SubstitutionSuspension.begin(runningApplication(state.pid), check: checkAction)
            owner = suspension
            substitutions = report
            if let pid = suspension?.pid { substitutions["ownerPid"] = Int(pid) }
        }
        // Every exit path restores (errors included); a crash is covered by the owner process.
        var restored = false
        func restore() {
            guard let owner = owner, !restored else { return }
            restored = true
            substitutions["restoration"] = owner.finish()
        }
        defer { restore() }
        let used: String
        var typing: [String: Any] = ["mode": mode]
        switch route {
        case "keys":
            if typesLines(text, into: element, pid: state.pid) { try typeLines(text, pid: state.pid); used = "keys_lines" }
            else if typesFields(text, into: element) { try typeFields(text, from: element, pid: state.pid); used = "keys_fields" }
            else { try sendText(text, pid: state.pid); used = "keys" }
        case "value":
            guard try setValueAtSelection(text, element) else {
                try refuse("value_route_unavailable", "The focused element has no settable string value. Nothing was typed; use textRoute auto.")
            }
            used = "value"
        case "accessibility":
            guard try confirmedInsert(text, element, typing: &typing) else {
                // The app may have accepted the insert and apply it late (Chromium in an inactive
                // window): then it may still appear, and the observation is used up (review of 56dc0c8).
                if typing["axInsert"] as? String == "accepted_without_change" {
                    try fail("ax_insert_unavailable", "The app accepted the Accessibility insert, but the text did not appear within 0.5 s, so it may still apply. Observe the field before typing again; use textRoute auto or keys if it did not.")
                }
                try refuse("ax_insert_unavailable", "The focused element does not accept Accessibility text insertion. Nothing was typed; use textRoute auto or keys.")
            }
            used = "accessibility"
        default:
            // Accessibility insertion is not subject to typing substitutions (measured), so it is
            // also preferred in front when substitutions must not apply or content is replaced.
            // Line breaks into an AppKit text area: typed lines and Return (typesLines), unless
            // substitutions must not apply.
            if !protect, typesLines(text, into: element, pid: state.pid) { try typeLines(text, pid: state.pid); used = "keys_lines" }
            else if !protect, mode == "insert", typesFields(text, into: element) { try typeFields(text, from: element, pid: state.pid); used = "keys_fields" }
            else if !foreground || protect || mode == "replace", try confirmedInsert(text, element, typing: &typing) { used = "accessibility" }
            else { try sendText(text, pid: state.pid); used = "keys" }
        }
        typing["route"] = used
        var mismatch: [String: Any]?
        if protect || mode == "replace" {
            var expected: String?
            if mode == "replace" { expected = text }
            else if let value = beforeValue, let range = beforeRange, range.location >= 0, range.length >= 0, range.location + range.length <= (value as NSString).length {
                expected = (value as NSString).replacingCharacters(in: NSRange(location: range.location, length: range.length), with: text)
            }
            // Keys are handled asynchronously and substitutions land while the app processes them:
            // wait until the field stops changing (300 ms after keys, 100 ms after AX; at most 3 s).
            let typed = used.hasPrefix("keys")
            try hold(typed ? 300 : 80)
            let quiet: TimeInterval = typed ? 0.3 : 0.1
            var last = stringValue(element)
            var stableSince = Date()
            let deadline = Date().addingTimeInterval(3)
            while Date().timeIntervalSince(stableSince) < quiet, Date() < deadline {
                try hold(50)
                let now = stringValue(element)
                if now != last { last = now; stableSince = Date() }
            }
            if let expected = expected, let actual = last {
                typing["verified"] = actual == expected
                if actual != expected { mismatch = Worker.difference(expected: expected, actual: actual) }
            } else {
                typing["verified"] = false
                typing["verification"] = "value_unreadable"
            }
        }
        restore()
        result["typing"] = typing
        if protect { result["substitutions"] = substitutions }
        if let mismatch = mismatch {
            var details = result
            details["difference"] = mismatch
            if protect {
                throw Failure(code: "substitutions_applied", message: "The text was typed, but the field now differs from the requested text (details.difference), so the app changed it while typing. Observe and correct it explicitly; do not replay.", details: details)
            }
            throw Failure(code: "replace_not_confirmed", message: "The field does not equal the requested text after the replacement (details.difference). Observe before deciding what to do; do not replay.", details: details)
        }
        return result
    }
    /// Accessibility insertion that never inserts twice. A request the app did not answer in time
    /// (`kAXErrorCannotComplete`) is still delivered and applied later, so it is waited for and,
    /// unconfirmed, reported as uncertain instead of falling back to another route (measured: a
    /// key fallback after a late AXSelectedText produced the text twice). Returns false only when
    /// nothing can have been applied.
    func confirmedInsert(_ text: String, _ element: AXUIElement, typing: inout [String: Any]) throws -> Bool {
        let before = stringValue(element)
        guard AXActionSupport.settable(element, kAXSelectedTextAttribute) else {
            typing["axInsert"] = "not_settable"
            return try setValueAtSelection(text, element)
        }
        try checkAction()
        let code = AXUIElementSetAttributeValue(element, kAXSelectedTextAttribute as CFString, text as CFString)
        typing["axError"] = Int(code.rawValue)
        guard code == .success || code == .cannotComplete else { return try setValueAtSelection(text, element) }
        if try awaitInsert(text, element, code: code, before: before, details: ["typing": typing]) { return true }
        // The app accepted the request and nothing changed (Chromium in an inactive window): the
        // whole-value route at the caret, which the page sees as input.
        typing["axInsert"] = "accepted_without_change"
        return try setValueAtSelection(text, element)
    }
    /// After an `AXSelectedText` set answered `code` (success or `kAXErrorCannotComplete`): true once
    /// the insert shows, false when the app accepted it and nothing changed within 0.5 s (another
    /// route may run), `insert_uncertain` when it did not answer and nothing changed within 3 s. A
    /// read that fails (the app still busy with the insert) is neither a change nor "unchanged". A
    /// field that cannot be read back counts an accepted insert as delivered.
    func awaitInsert(_ text: String, _ element: AXUIElement, code: AXError, before: String?, details: [String: Any] = [:]) throws -> Bool {
        let uncertain = Failure(code: "insert_uncertain", message: "The app did not answer the Accessibility insert in time, so it may still apply. Nothing else was sent. Observe the field before deciding what to do; do not replay.", details: details)
        if text.isEmpty { return true }
        guard let before = before else {
            if code == .success { return true }
            throw uncertain
        }
        // Short reads, so a still-busy app cannot stretch the deadline to the 6 s default per read.
        AXUIElementSetMessagingTimeout(element, 0.25)
        defer { AXUIElementSetMessagingTimeout(element, 0) }
        let deadline = Date().addingTimeInterval(code == .success ? 0.5 : 3)
        repeat {
            if let now = stringValue(element), now != before { return true }
            try hold(25)
        } while Date() < deadline
        guard code == .success else { throw uncertain }
        return false
    }
    /// The whole-value route: the field's value with the selection replaced, set through AXValue,
    /// then the caret after the inserted text. No typing, so no typing substitutions; rich
    /// editors lose formatting.
    func setValueAtSelection(_ text: String, _ element: AXUIElement) throws -> Bool {
        guard let value = stringValue(element), AXActionSupport.settable(element, kAXValueAttribute) else { return false }
        let range = selectedRange(element) ?? CFRange(location: (value as NSString).length, length: 0)
        guard range.location >= 0, range.length >= 0, range.location + range.length <= (value as NSString).length else { return false }
        let replacement = (value as NSString).replacingCharacters(in: NSRange(location: range.location, length: range.length), with: text)
        try checkAction()
        try axCheck(AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, replacement as CFString), "set field value")
        var cursor = CFRange(location: range.location + (text as NSString).length, length: 0)
        if let selection = AXValueCreate(.cfRange, &cursor) { _ = AXUIElementSetAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, selection) }
        return true
    }
    /// `target: "focused"` on press_key: keys still go to the app (which routes them to its focus);
    /// the target only requires and reports an app-level focused element.
    func pressKeyTarget(_ input: [String: Any], _ state: Snapshot) throws -> [String: Any]? {
        guard input["target"] as? String == "focused" else { return nil }
        return ["focusedTarget": describeElement(try strictFocusedElement(state.pid), state)]
    }

    // MARK: Drag paths

    /// Raw `points` ([[x, y], ...]) without validation, for the blocker checks.
    func rawDragPoints(_ input: [String: Any]) -> [CGPoint] {
        (input["points"] as? [Any] ?? []).compactMap { item in
            guard let pair = item as? [Any], pair.count == 2, let x = (pair[0] as? NSNumber)?.doubleValue, let y = (pair[1] as? NSNumber)?.doubleValue else { return nil }
            return CGPoint(x: x, y: y)
        }
    }
    /// The validated drag path: `points` (2-20) or x/y to to_x/to_y. Every point must lie inside an
    /// observed window.
    func dragPath(_ input: [String: Any], _ state: Snapshot) throws -> [CGPoint] {
        guard let raw = input["points"], !(raw is NSNull) else { return [try point(input, state), try point(input, state, prefix: "to_")] }
        guard input["x"] == nil, input["to_x"] == nil else { try fail("invalid_drag_path", "Supply points or x/y/to_x/to_y, not both") }
        guard let items = raw as? [Any], (2...20).contains(items.count) else { try fail("invalid_drag_path", "points needs 2 to 20 [x, y] pairs") }
        let path = rawDragPoints(input)
        guard path.count == items.count, path.allSatisfy({ $0.x.isFinite && $0.y.isFinite }) else { try fail("invalid_drag_path", "Every point must be a pair of finite numbers") }
        for (index, point) in path.enumerated() where !state.windows.contains(where: { $0.contains(point) }) {
            throw Failure(code: "outside_app_window", message: "Drag point \(index) (\(Int(point.x)), \(Int(point.y))) lies outside the observed app windows. Nothing was sent.", details: ["index": index], sentNothing: true)
        }
        return path
    }
    /// Intermediate positions: 20 steps for a straight drag (unchanged), 10 per segment for a path.
    func dragSteps(_ path: [CGPoint]) -> [CGPoint] {
        let per = path.count == 2 ? 20 : 10
        var steps: [CGPoint] = []
        for (a, b) in zip(path, path.dropFirst()) where a != b {
            for step in 1...per {
                let t = CGFloat(step) / CGFloat(per)
                steps.append(CGPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t))
            }
        }
        return steps
    }

    // MARK: Hover

    /// On-screen windows of the app at every layer (help tags and menus are not layer 0).
    func screenWindows(_ pid: pid_t) -> [[String: Any]] {
        (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []).filter {
            ($0[kCGWindowOwnerPID as String] as? Int) == Int(pid)
        }
    }
    func windowJSON(_ row: [String: Any]) -> [String: Any] {
        ["windowId": row[kCGWindowNumber as String] ?? 0, "layer": row[kCGWindowLayer as String] ?? 0, "bounds": row[kCGWindowBounds as String] ?? [:]]
    }
    /// Text of an app window that appeared during hover (a help tag), from AX of the app only.
    func appearedText(_ pid: pid_t, bounds: CGRect) -> [String: Any]? {
        let root = AXUIElementCreateApplication(pid)
        for element in AXActionSupport.children(root) {
            guard let rect = frame(element), abs(rect.minX - bounds.minX) < 3, abs(rect.minY - bounds.minY) < 3 else { continue }
            var texts: [String] = []
            var budget = 50
            func visit(_ item: AXUIElement, _ depth: Int) {
                budget -= 1
                guard budget > 0, depth < 6 else { return }
                for name in [kAXValueAttribute, kAXTitleAttribute, kAXDescriptionAttribute] {
                    let text = textAttribute(item, name)
                    if !text.isEmpty, !secure(item), texts.count < 10 { texts.append(String(text.prefix(500))) }
                }
                for child in AXActionSupport.children(item) { visit(child, depth + 1) }
            }
            visit(element, 0)
            return ["role": textAttribute(element, kAXRoleAttribute), "subrole": textAttribute(element, kAXSubroleAttribute), "text": texts]
        }
        return nil
    }
    func hoverAction(_ input: [String: Any], _ state: Snapshot) throws -> [String: Any] {
        let point: CGPoint
        if input["elementId"] != nil {
            guard let rect = frame(try target(input, state)), rect.width > 0, rect.height > 0 else { try refuse("element_frame_unavailable", "The element has no frame to hover. Nothing was sent.") }
            point = CGPoint(x: rect.midX, y: rect.midY)
            guard state.windows.contains(where: { $0.contains(point) }) else { try refuse("outside_app_window", "The element's centre lies outside the observed app windows. Nothing was sent.") }
        } else { point = try self.point(input, state) }
        let windows = windowInfo(state.pid)
        guard let window = modalAwareWindow(containing: point, in: windows), window["onScreen"] as? Bool == true else {
            try refuse("hover_window_not_visible", "The window at that point is not on screen (another Space, minimized or hidden), so nothing can be hovered there. Nothing was sent.")
        }
        let help = hoverHelp(input, state, point)
        // AppKit runs tracking areas (hover highlights, tool tips, WKWebView's :hover) from the
        // window server's real cursor: posted mouse-moved events reach the window but trigger none
        // of them, active-always areas included (measured). Refuse instead of a silent no-op;
        // an explicit pointerRoute still sends them, for views that handle mouseMoved: directly.
        let leased = actionGuard != nil && NSWorkspace.shared.frontmostApplication?.processIdentifier == state.pid
        if !leased, pointer.kind == .appkit, pointer.requestedRoute == "auto" {
            throw Failure(code: "hover_requires_foreground", message: "AppKit apps show hover effects and tool tips only for the real pointer, which background input never moves; nothing was sent.\(help.isEmpty ? "" : " The element's tool tip is in details.help.") Use foreground: \"lease\" if the user's policy allows it, or the browser tools for a web page.",
                          details: help.isEmpty ? ["appKind": "appkit"] : ["appKind": "appkit", "help": help], sentNothing: true)
        }
        let hold = min(max(input["durationMs"] as? Double ?? 1000, 0), 10000)
        let before = Set(screenWindows(state.pid).compactMap { $0[kCGWindowNumber as String] as? Int })
        // Inside a foreground lease the real cursor may move: the lease restores it afterwards.
        // Outside one, only per-process, window-routed events; the hardware pointer never moves.
        if leased {
            try checkAction()
            CGWarpMouseCursorPosition(point)
            CGAssociateMouseAndMouseCursorPosition(1)
        }
        // A short approach inside the window, so enter and move handlers both run.
        let approach = (0...4).map { CGPoint(x: point.x - 8 + CGFloat($0) * 2, y: point.y) }.filter { windowContains(window, $0) }
        for step in approach.isEmpty ? [point] : approach {
            try mouse(step, type: .mouseMoved, button: .left, count: 0, pid: state.pid)
            usleep(16_000)
        }
        try self.hold(hold)
        let appeared = screenWindows(state.pid).filter { !before.contains($0[kCGWindowNumber as String] as? Int ?? -1) }.map { row -> [String: Any] in
            var item = windowJSON(row)
            if let bounds = (row[kCGWindowBounds as String] as? [String: Any]).flatMap({ CGRect(dictionaryRepresentation: $0 as CFDictionary) }),
               let text = appearedText(state.pid, bounds: bounds) { item.merge(text) { a, _ in a } }
            return item
        }
        var report: [String: Any] = ["point": ["x": point.x, "y": point.y], "windowId": window["windowId"] ?? 0, "heldMs": Int(hold), "appeared": appeared,
                                     "route": leased ? "lease_pointer" : "per_process", "confirmation": leased ? "lease" : "unverified",
                                     "lingers": "The app keeps this hover state until another move; hover a neutral point to clear it."]
        if !help.isEmpty { report["help"] = help }
        return ["hover": report]
    }
    /// The tool tip (AXHelp) of the element at the hover point or its nearest ancestors, which a
    /// background app never displays.
    func hoverHelp(_ input: [String: Any], _ state: Snapshot, _ point: CGPoint) -> String {
        var hit: AXUIElement?
        if input["elementId"] != nil { hit = try? target(input, state) }
        else { _ = AXUIElementCopyElementAtPosition(AXUIElementCreateApplication(state.pid), Float(point.x), Float(point.y), &hit) }
        var help = ""
        var candidate = hit
        for _ in 0..<3 where help.isEmpty {
            guard let element = candidate, !secure(element) else { break }
            help = textAttribute(element, kAXHelpAttribute)
            candidate = AXActionSupport.element(attribute(element, kAXParentAttribute))
        }
        return String(help.prefix(500))
    }
    func windowContains(_ window: [String: Any], _ point: CGPoint) -> Bool {
        (window["bounds"] as? [String: Any]).flatMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) }?.contains(point) ?? false
    }

    // MARK: Quit

    static let unquittable: Set<String> = ["com.apple.finder", "com.apple.dock", "com.apple.systemuiserver", "com.apple.loginwindow",
        "com.apple.WindowManager", "com.apple.controlcenter", "com.apple.notificationcenterui", "com.apple.Spotlight", "com.apple.TextInputMenuAgent"]
    /// Native method `quit_app`: the app's own Quit command (⌘Q through its menu, in the background),
    /// else a quit request; waits for termination and reports save prompts as blockers. Never
    /// force-quits unless `force` is true.
    func quitApp(_ input: [String: Any]) throws -> [String: Any] {
        try requireAX()
        let app = try resolve(string(input, "app"))
        let pid = app.processIdentifier
        let bundle = app.bundleIdentifier ?? ""
        guard pid != getpid(), bundle != Bundle.main.bundleIdentifier else { try fail("cannot_quit_self", "macOS Computer Use cannot quit its own worker. Nothing was sent.") }
        if (input["protectedPids"] as? [Any] ?? []).compactMap({ ($0 as? NSNumber)?.intValue }).contains(Int(pid)) {
            try fail("cannot_quit_self", "\(app.localizedName ?? bundle) runs the agent that is calling this tool; quitting it would end the session. Nothing was sent.")
        }
        guard !Worker.unquittable.contains(bundle) else { try fail("app_protected", "\(app.localizedName ?? bundle) is part of the system UI and is not quit by computer use. Nothing was sent.") }
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier != pid else {
            try fail("app_is_frontmost", "\(app.localizedName ?? bundle) is the app in front, which the user may be working in. Nothing was sent; ask the user before quitting it.")
        }
        let force = input["force"] as? Bool == true
        let timeout = min(max((input["timeoutMs"] as? Double ?? 5000) / 1000, 0.5), 30)
        try feedback.begin(app: app.localizedName ?? bundle, operation: "quitting", session: sessionID, pid: pid)
        defer { feedback.finish() }
        let frontBefore = NSWorkspace.shared.frontmostApplication?.processIdentifier
        snapshots = snapshots.filter { $0.value.pid != pid }
        var report: [String: Any] = ["app": appJSON(app), "forced": force]
        func checkQuit() throws {
            try feedback.check()
            if isCancelled() { try fail("cancelled", "The client disconnected; nothing was sent") }
        }
        if force {
            try checkQuit()
            guard app.forceTerminate() else { try fail("quit_refused", "macOS refused to force-quit the app") }
            report["method"] = "force_terminate"
        } else {
            // The app's own Quit (⌘Q) menu item. An app that exits inside the AX request never
            // answers it, so no reply within the short timeout still counts as dispatched.
            if let (item, path) = findMenuItem(["cmd", "q"], pid: pid), attribute(item, kAXEnabledAttribute) as? Bool != false {
                AXUIElementSetMessagingTimeout(item, 0.5)
                try checkQuit()
                let code = AXUIElementPerformAction(item, kAXPressAction as CFString)
                if ![.success, .cannotComplete, .invalidUIElement].contains(code) { try axCheck(code, "Quit menu command") }
                report["method"] = "menu"; report["menuPath"] = path; report["axResult"] = Int(code.rawValue)
            } else {
                guard app.terminate() else { try fail("quit_refused", "The app has no enabled Quit command and macOS did not deliver a quit request. Nothing else was tried.") }
                report["method"] = "terminate_request"
            }
        }
        let started = Date()
        var blockedSince: Date?
        while !app.isTerminated, Date().timeIntervalSince(started) < timeout {
            try feedback.check()
            RunLoop.current.run(until: Date().addingTimeInterval(0.05))
            // A save prompt that stays up means the app waits for the user: stop waiting early.
            if !force, Date().timeIntervalSince(started) > 0.5, !app.isTerminated {
                if appModalBlockers(pid, detailed: false, deadline: Date().addingTimeInterval(0.5)).contains(where: { $0.scope != "none" }) {
                    blockedSince = blockedSince ?? Date()
                    if Date().timeIntervalSince(blockedSince!) > 0.4 { break }
                } else { blockedSince = nil }
            }
        }
        report["elapsedMs"] = Int(Date().timeIntervalSince(started) * 1000)
        report["frontmostChanged"] = NSWorkspace.shared.frontmostApplication?.processIdentifier != frontBefore
        if app.isTerminated {
            captures.stop(windowIds: Set(windowInfo(pid, cached: true).compactMap { $0["windowId"] as? Int }))
            interventions.release(owner: sessionID, pid: pid)
            // Only an instance launched after the quit request counts as a relaunch.
            let again = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).filter {
                !$0.isTerminated && $0.processIdentifier != pid && ($0.launchDate ?? .distantPast) >= started.addingTimeInterval(-0.05)
            }
            report["app"] = appJSON(app)
            report["status"] = "terminated"
            if !bundle.isEmpty, let relaunched = again.first { report["relaunched"] = appJSON(relaunched) }
            return report
        }
        let blockers = blockerList(target: app)
        report["blockers"] = blockers
        if !blockers.isEmpty {
            throw Failure(code: "quit_blocked", message: "\(app.localizedName ?? bundle) is still running and shows \(blockers.count) dialog(s), such as a save prompt (details.blockers). Nothing was answered or forced. Answer the dialog through macos_observe includeBlockers, or ask the user; force: true discards unsaved work.", details: report)
        }
        throw Failure(code: "quit_timeout", message: "\(app.localizedName ?? bundle) did not quit within \(Int(timeout * 1000)) ms and shows no dialog. Observe it before deciding; force: true discards unsaved work.", details: report)
    }

    // MARK: Context menus

    /// Failures that end a context-menu call early: the user's input, Stop, Pause, a disconnect.
    static let menuInterruptions: Set<String> = ["user_interaction_active", "user_intervention_requires_observation", "intervention_monitor_unavailable",
                                                 "operator_paused", "app_stopped_by_user", "cancelled"]

    /// An open context menu of the app: an AXMenu child of the application element.
    func openContextMenu(_ pid: pid_t) -> AXUIElement? {
        let root = AXUIElementCreateApplication(pid)
        // Bounded: an app busy in menu tracking must not stall the worker for the default 6 s.
        AXUIElementSetMessagingTimeout(root, 0.5)
        return AXActionSupport.children(root).first { textAttribute($0, kAXRoleAttribute) == kAXMenuRole }
    }
    /// The AXMenu inside an on-screen menu window of the app, found by hit-testing its frame
    /// (an open context menu need not be listed among the application's children).
    func menuAt(_ bounds: CGRect, pid: pid_t) -> (AXUIElement?, [String: Any]) {
        var probe: [String: Any] = ["bounds": rectJSON(bounds)]
        for (name, root) in [("app", AXUIElementCreateApplication(pid)), ("system", AXUIElementCreateSystemWide())] {
            // On the system-wide element this is the timeout of every request of the worker; 0 below
            // restores the default, so later requests (a stalled insert) keep their 6 s.
            AXUIElementSetMessagingTimeout(root, 0.5)
            defer { if name == "system" { AXUIElementSetMessagingTimeout(root, 0) } }
            var hit: AXUIElement?
            let point = CGPoint(x: bounds.midX, y: bounds.minY + min(12, bounds.height / 2))
            let code = AXUIElementCopyElementAtPosition(root, Float(point.x), Float(point.y), &hit)
            var roles: [String] = []
            var element = code == .success ? hit : nil
            for _ in 0..<8 {
                guard let current = element else { break }
                let role = textAttribute(current, kAXRoleAttribute)
                roles.append(role)
                if role == kAXMenuRole {
                    var owner: pid_t = 0
                    AXUIElementGetPid(current, &owner)
                    if owner == pid { probe[name] = ["axError": Int(code.rawValue), "roles": roles]; return (current, probe) }
                }
                element = AXActionSupport.element(attribute(current, kAXParentAttribute))
            }
            probe[name] = ["axError": Int(code.rawValue), "roles": roles]
        }
        return (nil, probe)
    }
    func menuItems(_ menu: AXUIElement, depth: Int = 0, budget: inout Int) -> [[String: Any]] {
        var rows: [[String: Any]] = []
        for item in AXActionSupport.children(menu) {
            budget -= 1
            guard budget > 0 else { break }
            let title = textAttribute(item, kAXTitleAttribute)
            var row: [String: Any] = ["title": String(title.prefix(300))]
            if title.isEmpty { row["separator"] = true }
            if let enabled = attribute(item, kAXEnabledAttribute) as? Bool { row["enabled"] = enabled }
            if let submenu = AXActionSupport.children(item).first(where: { textAttribute($0, kAXRoleAttribute) == kAXMenuRole }), depth < 3 {
                row["items"] = menuItems(submenu, depth: depth + 1, budget: &budget)
            }
            rows.append(row)
        }
        return rows
    }
    func contextMenuAction(_ input: [String: Any], _ state: Snapshot) throws -> [String: Any] {
        // "method" names the native request itself; the menu route arrives as menuMethod.
        let method = input["menuMethod"] as? String ?? "auto"
        guard ["auto", "show_menu", "right_click"].contains(method) else { try fail("invalid_input", "method must be auto, show_menu or right_click") }
        let path = (input["path"] as? [Any])?.compactMap { $0 as? String }
        let element = input["elementId"] != nil ? try target(input, state) : nil
        let showMenu = element.map { actions($0).contains("AXShowMenu") } ?? false
        let useShowMenu = method == "show_menu" || (method == "auto" && showMenu)
        if method == "show_menu", !showMenu { try refuse("unsupported_action", "The element does not list AXShowMenu. Nothing was sent; use method right_click with a point inside it.") }
        guard openContextMenu(state.pid) == nil else { try refuse("context_menu_already_open", "The app already shows a menu. Nothing was sent; close it first (press_key escape) and observe again.") }
        let frontBefore = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let pointerBefore = CGEvent(source: nil)?.location ?? .zero
        let before = Set(screenWindows(state.pid).compactMap { $0[kCGWindowNumber as String] as? Int })
        let opened = Date()
        // Menu windows this call created. An open context menu is not among the application
        // element's children (measured), so these and the found AXMenu decide whether it is open.
        func popups() -> [[String: Any]] {
            screenWindows(state.pid).filter { !before.contains($0[kCGWindowNumber as String] as? Int ?? -1) && ($0[kCGWindowLayer as String] as? Int ?? 0) > 0 }
        }
        func visible() -> Bool { openContextMenu(state.pid) != nil || !popups().isEmpty }
        func findMenu(_ probes: inout [[String: Any]]) -> AXUIElement? {
            if let menu = openContextMenu(state.pid) { return menu }
            for row in popups() {
                guard let bounds = (row[kCGWindowBounds as String] as? [String: Any]).flatMap({ CGRect(dictionaryRepresentation: $0 as CFDictionary) }) else { continue }
                let (found, probe) = menuAt(bounds, pid: state.pid)
                if probes.count < 6 { probes.append(probe) }
                if let found = found { return found }
            }
            return nil
        }
        /// Closes the menu: AXCancel on it (after `grace`, in which a chosen item closes it itself),
        /// then Escape to the app. Cleanup of this call's own menu, so it is sent after a Stop or
        /// the user's input too. Returns whether the menu is gone.
        func closeMenu(_ menu: AXUIElement?, grace: TimeInterval) -> (closed: Bool, error: String?) {
            var error: String?
            let start = Date()
            while visible(), Date().timeIntervalSince(start) < 1 {
                if Date().timeIntervalSince(start) >= grace, let menu = menu ?? openContextMenu(state.pid) {
                    let code = AXUIElementPerformAction(menu, kAXCancelAction as CFString)
                    if code != .success { error = "AXCancel error \(code.rawValue)" }
                }
                RunLoop.current.run(until: Date().addingTimeInterval(0.05))
            }
            if visible() {
                for down in [true, false] { CGEvent(keyboardEventSource: nil, virtualKey: 53, keyDown: down)?.postToPid(state.pid) }
                RunLoop.current.run(until: Date().addingTimeInterval(0.2))
            }
            return (!visible(), error)
        }
        /// The user's input, Stop or a disconnect during the call (docs section 9): nothing more is
        /// chosen; the menu is closed, also one that appears only now (the request was delivered).
        func interrupted(_ error: Error, menu: AXUIElement?, chosen: [String]?) -> Error {
            guard let failure = error as? Failure else { _ = closeMenu(menu, grace: 0); return error }
            var found = menu
            var probes: [[String: Any]] = []
            while found == nil, Date() < opened.addingTimeInterval(1.5) {
                found = findMenu(&probes)
                if found == nil, !popups().isEmpty { break }
                if found == nil { RunLoop.current.run(until: Date().addingTimeInterval(0.03)) }
            }
            let seen = found != nil || !popups().isEmpty
            let result = closeMenu(found, grace: 0)
            var details = failure.details ?? [:]
            var report: [String: Any] = ["menuSeen": seen, "closed": result.closed, "chosen": chosen ?? NSNull(), "closeError": result.error ?? NSNull(),
                                         "elapsedMs": Int(Date().timeIntervalSince(opened) * 1000),
                                         "frontmostChanged": NSWorkspace.shared.frontmostApplication?.processIdentifier != frontBefore]
            // What interrupted: hardware_or_system or external_process, and the event type (no content).
            if let monitor = interventions.status(owner: sessionID).first(where: { ($0["pid"] as? Int) == Int(state.pid) }) {
                report["inputSource"] = monitor["lastSource"] ?? NSNull()
                report["inputEventType"] = monitor["lastEventType"] ?? NSNull()
            }
            details["contextMenu"] = report
            guard Worker.menuInterruptions.contains(failure.code) else { return Failure(code: failure.code, message: failure.message, details: details) }
            let outcome = chosen.map { "\($0.joined(separator: " > ")) was chosen before the interruption" } ?? "nothing was chosen"
            return Failure(code: failure.code, message: "\(failure.message) The context menu \(result.closed ? "was closed" : "may still be open"); \(outcome).", details: details)
        }
        if useShowMenu, let element = element {
            // The app may run the menu inside its AX handler; do not wait for that to return.
            AXUIElementSetMessagingTimeout(element, 0.3)
            try checkAction()
            let code = AXUIElementPerformAction(element, "AXShowMenu" as CFString)
            AXUIElementSetMessagingTimeout(element, 0)
            if ![.success, .cannotComplete].contains(code) { try axCheck(code, "AXShowMenu") }
        } else {
            let point: CGPoint
            if let element = element, let rect = frame(element) { point = CGPoint(x: rect.midX, y: rect.midY) } else { point = try self.point(input, state) }
            try mouse(point, type: .rightMouseDown, button: .right, count: 1, pid: state.pid)
            try? mouse(point, type: .rightMouseUp, button: .right, count: 1, pid: state.pid)
        }
        var menu: AXUIElement?
        var probes: [[String: Any]] = []
        do {
            while menu == nil, Date().timeIntervalSince(opened) < 1.5 {
                RunLoop.current.run(until: Date().addingTimeInterval(0.03))
                // The user's input since the call began ends it, before the menu is used.
                try checkAction()
                menu = findMenu(&probes)
            }
        } catch { throw interrupted(error, menu: nil, chosen: nil) }
        guard let open = menu else {
            // A menu window without an AX menu would leave the app in tracking: end it with Escape.
            let shown = popups()
            let closing = closeMenu(nil, grace: 0)
            throw Failure(code: "context_menu_not_shown", message: "No accessible context menu appeared within 1.5 s; the app ignores this request in the background or has no menu there. Observe before another action.",
                          details: ["method": useShowMenu ? "show_menu" : "right_click", "frontmostChanged": NSWorkspace.shared.frontmostApplication?.processIdentifier != frontBefore,
                                    "popupWindows": shown.map(windowJSON), "escapeSent": !shown.isEmpty, "closed": closing.closed, "axProbes": probes])
        }
        let shownMs = Int(Date().timeIntervalSince(opened) * 1000)
        let foundBy = probes.isEmpty ? "application_children" : "hit_test"
        let menuWindows = screenWindows(state.pid).filter { !before.contains($0[kCGWindowNumber as String] as? Int ?? -1) }.map(windowJSON)
        var budget = 400
        let items = menuItems(open, budget: &budget)
        var chosen: [String]?
        do {
            // Input while the menu was open or its items were read: no items as a success.
            try checkAction()
            if let path = path, !path.isEmpty {
                var level = open
                var item: AXUIElement?
                for (index, title) in path.enumerated() {
                    let matches = AXActionSupport.children(level).filter { AXActionSupport.normalized(textAttribute($0, kAXTitleAttribute)) == AXActionSupport.normalized(title) }
                    guard matches.count == 1, let found = matches.first else {
                        throw Failure(code: matches.isEmpty ? "menu_item_not_found" : "ambiguous_menu_item", message: "Context menu item \"\(title)\" was \(matches.isEmpty ? "not found" : "ambiguous"); the menu was closed and nothing was chosen.", details: ["items": items])
                    }
                    if index < path.count - 1 {
                        guard let submenu = AXActionSupport.children(found).first(where: { textAttribute($0, kAXRoleAttribute) == kAXMenuRole }) else {
                            throw Failure(code: "menu_item_not_found", message: "\"\(title)\" has no submenu; the menu was closed and nothing was chosen.", details: ["items": items])
                        }
                        level = submenu
                    } else { item = found }
                }
                guard let target = item, attribute(target, kAXEnabledAttribute) as? Bool != false else {
                    throw Failure(code: "menu_item_disabled", message: "That context menu item is disabled; the menu was closed and nothing was chosen.", details: ["items": items])
                }
                try checkAction()
                try axCheck(AXUIElementPerformAction(target, kAXPressAction as CFString), "choose context menu item")
                chosen = path
            }
        } catch { throw interrupted(error, menu: open, chosen: nil) }
        // Close in every path: a chosen item closes the menu itself; otherwise cancel it.
        let closing = closeMenu(open, grace: chosen == nil ? 0 : 0.3)
        // Input that arrived while the menu was closing still makes the call an interruption.
        do { try checkAction() } catch { throw interrupted(error, menu: open, chosen: chosen) }
        let pointerAfter = CGEvent(source: nil)?.location ?? .zero
        let report: [String: Any] = ["method": useShowMenu ? "show_menu" : "right_click", "items": items, "chosen": chosen ?? NSNull(), "closed": closing.closed,
                                     "openMs": Int(Date().timeIntervalSince(opened) * 1000), "shownAfterMs": shownMs, "foundBy": foundBy, "menuWindows": menuWindows,
                                     "frontmostChanged": NSWorkspace.shared.frontmostApplication?.processIdentifier != frontBefore,
                                     "pointerMoved": pointerAfter != pointerBefore, "closeError": closing.error ?? NSNull()]
        guard closing.closed else {
            throw Failure(code: "context_menu_stuck", message: "The context menu did not close; the app may stay in menu tracking. Observe it; ask the user if it stays open.", details: report)
        }
        return ["contextMenu": report]
    }
}
