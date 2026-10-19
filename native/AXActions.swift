import AppKit
import ApplicationServices
import Foundation

// Precise Accessibility scrolling and background menu commands. See docs/features/ax-actions.md
// for the failure modes and the measured strategy comparison behind these choices.

/// Accessibility names used here that are not in the public SDK headers. Provenance: listed by
/// AppKit's NSScrollView (AXScrollArea) on macOS 27.0.1 (Apple M3 Max) and exercised by
/// e2e/ax-actions.ts. Each is used only when the element itself lists it; otherwise the public
/// scroll-bar route below is used, or the request fails explicitly.
enum AXActionNames {
    /// AXValue CGSize: the document view's size.
    static let contentSize = "AXContentSize"
    /// Settable AXValue CGRect in screen coordinates: AppKit scrolls the minimum needed to show it.
    static let makeScreenRectVisible = "AXMakeScreenRectVisible"
    /// Public as NSAccessibilityScrollToVisibleAction only from the macOS 26 SDK; stock AppKit labels
    /// do not list it on macOS 27. Matched against the element's own action list.
    static let scrollToVisible = "AXScrollToVisible"
    /// AppKit's page actions on AXScrollArea. Measured on macOS 27.0.1: they return
    /// kAXErrorAttributeUnsupported (-25205) even when they scroll, and the vertical direction was
    /// inverted for a flipped document. They are a fallback only, verified by readback.
    static let page = ["up": "AXScrollUpByPage", "down": "AXScrollDownByPage", "left": "AXScrollLeftByPage", "right": "AXScrollRightByPage"]
}

enum AXActionSupport {
    static func element(_ value: CFTypeRef?) -> AXUIElement? {
        guard let value = value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return unsafeBitCast(value, to: AXUIElement.self)
    }
    static func children(_ element: AXUIElement) -> [AXUIElement] { attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] }
    static func attributeNames(_ element: AXUIElement) -> [String] {
        var names: CFArray?
        return AXUIElementCopyAttributeNames(element, &names) == .success ? names as? [String] ?? [] : []
    }
    static func settable(_ element: AXUIElement, _ name: String) -> Bool {
        var flag: DarwinBoolean = false
        return AXUIElementIsAttributeSettable(element, name as CFString, &flag) == .success && flag.boolValue
    }
    static func size(_ value: CFTypeRef?) -> CGSize? {
        guard let value = value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
        var size = CGSize.zero
        return AXValueGetValue(unsafeBitCast(value, to: AXValue.self), .cgSize, &size) ? size : nil
    }
    static func normalized(_ title: String) -> String {
        title.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "\u{2026}", with: "...")
    }
    static func round(_ value: Double) -> Double { (value * 10000).rounded() / 10000 }
}

/// One scroll axis as Accessibility reports it. `value` is the scroll bar's 0...1 position (0 is the
/// top/left edge for AppKit, flipped or not); lengths are points.
struct AXScrollAxis {
    let bar: AXUIElement?
    let value: Double?
    let settable: Bool
    let contentLength: Double?
    let visibleLength: Double
    var range: Double? { contentLength.map { max(0, $0 - visibleLength) } }
    var offset: Double? {
        guard let value = value, let range = range else { return nil }
        return value * range
    }
    var json: [String: Any] {
        var row: [String: Any] = ["available": bar != nil, "settable": settable, "visibleLength": visibleLength]
        if let value = value { row["value"] = AXActionSupport.round(value) }
        if let contentLength = contentLength { row["contentLength"] = contentLength }
        if let offset = offset { row["offset"] = AXActionSupport.round(offset) }
        if let range = range { row["maxOffset"] = range }
        return row
    }
}

/// The user's scroll-bar style. AppKit looks it up only when it is first read and answers overlay
/// until the lookup returns about a second later (macOS 26 and 27 VMs with a mouse: overlay, then
/// legacy). The worker reads it once at launch and trusts it only 1.5 s after that first read.
enum ScrollerStyle {
    private static var firstRead: Date?
    static func prime() {
        guard firstRead == nil else { return }
        _ = NSScroller.preferredScrollerStyle
        firstRead = Date()
    }
    static var preferred: NSScroller.Style {
        prime()
        let settled = (firstRead ?? Date()).addingTimeInterval(1.5)
        while Date() < settled { RunLoop.current.run(until: min(settled, Date().addingTimeInterval(0.05))) }
        return NSScroller.preferredScrollerStyle
    }
}

/// Document lengths measured from a scroll's own movement, for areas that expose neither
/// AXContentSize nor a single document element (before macOS 26 AppKit hoists a plain document
/// view's children into AXContents, so the document size is not readable).
enum AXScrollMeasurements {
    static var lengths: [CFHashCode: (vertical: Double?, horizontal: Double?)] = [:]
}

struct AXScrollGeometry {
    let frame: CGRect
    /// The frame minus always-visible scroll bars: what the scroll area actually shows.
    let visible: CGRect
    let vertical: AXScrollAxis
    let horizontal: AXScrollAxis
    let contentSource: String
    var signature: String { "\(vertical.value ?? -1)|\(horizontal.value ?? -1)|\(frame)" }
    var json: [String: Any] {
        var row: [String: Any] = ["frame": rectJSON(frame), "vertical": vertical.json, "horizontal": horizontal.json, "contentSizeSource": contentSource]
        // Document coordinates with the origin at the top-left, accurate to the scroll area's border.
        if let y = vertical.offset ?? (vertical.contentLength != nil ? 0 : nil), let x = horizontal.offset ?? (horizontal.contentLength != nil ? 0 : nil) {
            row["visibleRect"] = ["x": AXActionSupport.round(x), "y": AXActionSupport.round(y), "width": visible.width, "height": visible.height]
        }
        return row
    }
}

/// Last menu route used by press_key, per worker, so act() can report it.
var axMenuRoutes: [ObjectIdentifier: [String: Any]] = [:]

extension Worker {
    // MARK: Scrolling

    func enclosingScrollArea(_ element: AXUIElement) -> AXUIElement? {
        var current: AXUIElement? = element
        for _ in 0..<40 {
            guard let item = current else { return nil }
            if textAttribute(item, kAXRoleAttribute) == kAXScrollAreaRole { return item }
            current = AXActionSupport.element(attribute(item, kAXParentAttribute))
        }
        return nil
    }
    func scrollGeometry(_ area: AXUIElement) -> AXScrollGeometry? {
        guard let bounds = frame(area) else { return nil }
        var content: CGSize?
        var source = "unavailable"
        if AXActionSupport.attributeNames(area).contains(AXActionNames.contentSize), let size = AXActionSupport.size(attribute(area, AXActionNames.contentSize)) {
            content = size; source = AXActionNames.contentSize
        } else if let contents = attribute(area, kAXContentsAttribute) as? [AXUIElement], contents.count == 1, let document = frame(contents[0]),
                  document.width > bounds.width || document.height > bounds.height {
            // A single exposed document element (text view, table) spans the whole document.
            content = document.size; source = kAXContentsAttribute
        }
        let verticalBar = AXActionSupport.element(attribute(area, kAXVerticalScrollBarAttribute))
        let horizontalBar = AXActionSupport.element(attribute(area, kAXHorizontalScrollBarAttribute))
        // Always-visible (legacy) scroll bars take their thickness from the visible area; overlay bars
        // float above the content. Legacy bars appear with a mouse attached or "Show scroll bars: Always".
        var visible = bounds
        if ScrollerStyle.preferred == .legacy {
            if let bar = verticalBar.flatMap({ frame($0) }), bar.width > 0, bar.width < 40 {
                visible.size.width -= bar.width
                if bar.midX < bounds.midX { visible.origin.x += bar.width }
            }
            if let bar = horizontalBar.flatMap({ frame($0) }), bar.height > 0, bar.height < 40 { visible.size.height -= bar.height }
        }
        let measured = content == nil ? AXScrollMeasurements.lengths[CFHash(area)] : nil
        if let measured = measured, measured.vertical != nil || measured.horizontal != nil { source = "measured_from_scroll" }
        func axis(_ bar: AXUIElement?, vertical: Bool) -> AXScrollAxis {
            AXScrollAxis(bar: bar, value: bar.flatMap { (attribute($0, kAXValueAttribute) as? NSNumber)?.doubleValue },
                         settable: bar.map { AXActionSupport.settable($0, kAXValueAttribute) } ?? false,
                         contentLength: content.map { Double(vertical ? $0.height : $0.width) } ?? (vertical ? measured?.vertical : measured?.horizontal),
                         visibleLength: Double(vertical ? visible.height : visible.width))
        }
        return AXScrollGeometry(frame: bounds, visible: visible, vertical: axis(verticalBar, vertical: true),
                                horizontal: axis(horizontalBar, vertical: false), contentSource: source)
    }
    /// Reads until the position stops changing: AppKit applies a scroll-bar value at once but can
    /// animate page scrolling. Returns early once a changed position has been quiet for 90 ms.
    func settledScroll(_ area: AXUIElement, from before: AXScrollGeometry, watch element: AXUIElement? = nil, timeout: TimeInterval = 0.9) -> AXScrollGeometry {
        let deadline = Date().addingTimeInterval(timeout)
        func signature(_ geometry: AXScrollGeometry?) -> String { (geometry?.signature ?? "") + (element.flatMap(frame).map { "\($0)" } ?? "") }
        let initial = signature(before)
        var last = scrollGeometry(area) ?? before
        var lastSignature = signature(last)
        var quietSince = Date()
        while Date() < deadline {
            RunLoop.current.run(until: Date().addingTimeInterval(0.03))
            let next = scrollGeometry(area) ?? last
            let nextSignature = signature(next)
            if nextSignature != lastSignature { last = next; lastSignature = nextSignature; quietSince = Date(); continue }
            let quiet = Date().timeIntervalSince(quietSince)
            if lastSignature != initial ? quiet >= 0.09 : quiet >= 0.3 { break }
        }
        return last
    }
    func visibleInScrollArea(_ rect: CGRect, _ area: CGRect) -> Bool {
        area.insetBy(dx: -1, dy: -1).contains(rect) || (rect.height > area.height && rect.minY <= area.minY + 1 && rect.maxY >= area.maxY - 1 && rect.minX >= area.minX - 1 && rect.maxX <= area.maxX + 1)
    }
    /// Which way one axis of a scroll area moved: `requested`, `opposite`, `none`, or `unverified`
    /// when that axis has no readable scroll-bar value or nothing to scroll (a Chromium web
    /// scroller inside the page's own area). Movement alone does not show that a wheel went the
    /// requested way (WheelDirection.swift).
    func scrollDirection(_ before: AXScrollGeometry, _ after: AXScrollGeometry, vertical: Bool, towardEnd: Bool) -> String {
        let from = vertical ? before.vertical : before.horizontal
        let to = vertical ? after.vertical : after.horizontal
        guard let start = from.value, let end = to.value, let range = from.range, range > 0 else { return "unverified" }
        if abs(end - start) * range < 0.5 { return "none" }
        return (end > start) == towardEnd ? "requested" : "opposite"
    }
    func setScrollValue(_ axis: AXScrollAxis, _ value: Double) throws -> AXError {
        guard let bar = axis.bar else { try fail("scroll_bar_unavailable", "The scroll area exposes no scroll bar for this axis") }
        guard axis.settable else { try fail("scroll_value_not_settable", "The app does not allow setting this scroll bar's value through Accessibility") }
        try checkAction()
        return AXUIElementSetAttributeValue(bar, kAXValueAttribute as CFString, NSNumber(value: min(1, max(0, value))))
    }
    /// Entry point for act()'s "scroll_to" operation. The element is passed as targetElementId so the
    /// visual cursor is not sent to an element that is still scrolled out of view.
    func axScrollTo(_ input: [String: Any], _ state: Snapshot) throws -> [String: Any] {
        let mode = try string(input, "mode")
        var lookup = input
        lookup["elementId"] = input["targetElementId"]
        let element = try target(lookup, state)
        let strategy = input["strategy"] as? String ?? "auto"
        let result: [String: Any]
        switch mode {
        case "reveal": result = try revealElement(element, strategy: strategy)
        case "position": result = try scrollToPosition(element, input)
        case "page": result = try scrollByPage(element, input, strategy: strategy)
        default: try fail("invalid_scroll_mode", "mode must be reveal, position or page")
        }
        return ["scroll": result.merging(["mode": mode]) { current, _ in current }]
    }
    func requireScrollArea(_ element: AXUIElement) throws -> (AXUIElement, AXScrollGeometry) {
        guard let area = enclosingScrollArea(element) else { try fail("not_scrollable", "The element is not a scroll area and is not inside one. Wheel scrolling (macos_scroll) remains available but is approximate.") }
        guard let geometry = scrollGeometry(area) else { try fail("scroll_geometry_unavailable", "The scroll area does not report its frame") }
        return (area, geometry)
    }
    func scrollToPosition(_ element: AXUIElement, _ input: [String: Any]) throws -> [String: Any] {
        let vertical = input["vertical"] as? Double
        let horizontal = input["horizontal"] as? Double
        guard vertical != nil || horizontal != nil else { try fail("invalid_scroll_position", "Supply vertical and/or horizontal as a fraction from 0 (top/left) to 1 (bottom/right)") }
        for value in [vertical, horizontal].compactMap({ $0 }) where !value.isFinite || value < 0 || value > 1 {
            try fail("invalid_scroll_position", "Scroll positions are fractions from 0 to 1")
        }
        let (area, before) = try requireScrollArea(element)
        var requests: [(String, AXScrollAxis, Double)] = []
        if let vertical = vertical { requests.append(("vertical", before.vertical, vertical)) }
        if let horizontal = horizontal { requests.append(("horizontal", before.horizontal, horizontal)) }
        for (name, axis, _) in requests {
            guard axis.bar != nil else { try fail("scroll_bar_unavailable", "The scroll area exposes no \(name) scroll bar; nothing was scrolled") }
            guard axis.settable else { try fail("scroll_value_not_settable", "The \(name) scroll bar value is not settable; nothing was scrolled") }
            if let range = axis.range, range <= 0 { try fail("not_scrollable", "The content fits on the \(name) axis; nothing was scrolled") }
        }
        let contentFramesBefore = contentFrames(area)
        var codes: [String: Int] = [:]
        for (name, axis, value) in requests {
            let code = try setScrollValue(axis, value)
            codes[name] = Int(code.rawValue)
            if code != .success { try fail("accessibility_error", "Setting the \(name) scroll bar failed (AX error \(code.rawValue)); the position may have changed. Observe again before another action.") }
        }
        var after = settledScroll(area, from: before)
        if before.vertical.contentLength == nil || before.horizontal.contentLength == nil {
            measureDocument(area, before: before, framesBefore: contentFramesBefore, after: after)
            after = scrollGeometry(area) ?? after
        }
        var achieved: [String: Any] = [:]
        var matched = true
        for (name, _, requested) in requests {
            let axis = name == "vertical" ? after.vertical : after.horizontal
            achieved[name] = axis.value.map(AXActionSupport.round) ?? NSNull()
            if let value = axis.value { matched = matched && abs(value - requested) <= 0.002 } else { matched = false }
        }
        return ["strategy": "scroll_bar", "requested": ["vertical": vertical.map { $0 as Any } ?? NSNull(), "horizontal": horizontal.map { $0 as Any } ?? NSNull()], "achieved": achieved, "withinTolerance": matched, "tolerance": 0.002, "axErrors": codes, "before": before.json, "after": after.json]
    }
    func contentFrames(_ area: AXUIElement) -> [(AXUIElement, CGRect)] {
        (attribute(area, kAXContentsAttribute) as? [AXUIElement] ?? []).prefix(200).compactMap { element in frame(element).map { (element, $0) } }
    }
    /// Range = distance the content moved / change in scroll-bar value. Rows a table recycles can
    /// move by unrelated amounts, so at least two children must agree to within half a point.
    func measureDocument(_ area: AXUIElement, before: AXScrollGeometry, framesBefore: [(AXUIElement, CGRect)], after: AXScrollGeometry) {
        let now = contentFrames(area)
        var entry = AXScrollMeasurements.lengths[CFHash(area)] ?? (vertical: nil, horizontal: nil)
        func agreed(_ distances: [Double]) -> Double? {
            for candidate in distances where distances.filter({ abs($0 - candidate) <= 0.5 }).count >= 2 { return candidate }
            return nil
        }
        let pairs = framesBefore.compactMap { old in now.first(where: { CFEqual($0.0, old.0) }).map { (old.1, $0.1) } }
        if before.vertical.contentLength == nil, let v0 = before.vertical.value, let v1 = after.vertical.value, abs(v1 - v0) >= 0.02,
           let moved = agreed(pairs.map { Double($0.0.minY - $0.1.minY) }) {
            let range = moved / (v1 - v0)
            if range > 0 { entry.vertical = range + before.vertical.visibleLength }
        }
        if before.horizontal.contentLength == nil, let h0 = before.horizontal.value, let h1 = after.horizontal.value, abs(h1 - h0) >= 0.02,
           let moved = agreed(pairs.map { Double($0.0.minX - $0.1.minX) }) {
            let range = moved / (h1 - h0)
            if range > 0 { entry.horizontal = range + before.horizontal.visibleLength }
        }
        AXScrollMeasurements.lengths[CFHash(area)] = entry
    }
    func scrollByPage(_ element: AXUIElement, _ input: [String: Any], strategy: String) throws -> [String: Any] {
        let direction = try string(input, "direction")
        guard let action = AXActionNames.page[direction] else { try fail("invalid_direction", "direction must be up, down, left or right") }
        let pages = min(max(input["pages"] as? Int ?? 1, 1), 50)
        let (area, before) = try requireScrollArea(element)
        let vertical = direction == "up" || direction == "down"
        let axis = vertical ? before.vertical : before.horizontal
        let towardEnd = direction == "down" || direction == "right"
        let barUsable = axis.bar != nil && axis.settable && axis.range != nil
        let pageAction = actions(area).contains(action)
        let chosen = strategy == "auto" ? (barUsable ? "scroll_bar" : pageAction ? "page_action" : "none") : strategy
        var current = before
        var codes: [Int] = []
        switch chosen {
        case "scroll_bar":
            guard barUsable, let range = axis.range, let value = axis.value else { try fail("scroll_bar_unavailable", "Paging through the scroll bar needs a settable \(vertical ? "vertical" : "horizontal") scroll bar and the document size") }
            guard range > 0 else { try fail("not_scrollable", "The content fits on this axis; nothing was scrolled") }
            // AppKit's page scroll keeps 10 points of the previous page visible.
            let page = max(axis.visibleLength - 10, axis.visibleLength / 2)
            let code = try setScrollValue(axis, value + (towardEnd ? 1 : -1) * Double(pages) * page / range)
            codes.append(Int(code.rawValue))
            if code != .success { try fail("accessibility_error", "Setting the scroll bar failed (AX error \(code.rawValue)); observe again before another action.") }
            current = settledScroll(area, from: before)
        case "page_action":
            guard pageAction else { try fail("page_action_unavailable", "The scroll area does not list \(action)") }
            for page in 1...pages {
                try checkAction()
                let code = AXUIElementPerformAction(area, action as CFString)
                codes.append(Int(code.rawValue))
                // AppKit returns -25205 even when the page action scrolled; only a timeout is uncertain.
                if code == .cannotComplete { try fail("accessibility_error", "\(action) timed out; the position may have changed. Observe again.") }
                let previous = current
                current = settledScroll(area, from: current)
                // Measured: AppKit pages a flipped document the opposite way. Stop after the first wrong page.
                let step = ((vertical ? current.vertical.value : current.horizontal.value) ?? 0) - ((vertical ? previous.vertical.value : previous.horizontal.value) ?? 0)
                if abs(step) > 0.00001, (step > 0) != towardEnd {
                    try fail("page_direction_inverted", "\(action) moved the view \(towardEnd ? "toward the start" : "toward the end") instead (page \(page) of \(pages), scroll bar \(AXActionSupport.round(step)) of its range). The position changed; observe again, and prefer strategy scroll_bar.")
                }
            }
        default: try fail("scroll_bar_unavailable", "The scroll area exposes neither a settable scroll bar with document size nor \(action). Wheel scrolling (macos_scroll) remains available but is approximate.")
        }
        let movedBy = ((vertical ? current.vertical.value : current.horizontal.value) ?? 0) - (axis.value ?? 0)
        let delta = vertical ? (current.vertical.offset ?? 0) - (before.vertical.offset ?? 0) : (current.horizontal.offset ?? 0) - (before.horizontal.offset ?? 0)
        let moved = abs(movedBy) > 0.00001
        return ["strategy": chosen, "direction": direction, "pages": pages, "moved": moved, "directionMatched": !moved || (movedBy > 0) == towardEnd,
                "deltaValue": AXActionSupport.round(movedBy), "deltaPoints": AXActionSupport.round(delta), "axErrors": codes, "before": before.json, "after": current.json]
    }
    func revealElement(_ element: AXUIElement, strategy: String) throws -> [String: Any] {
        guard let parent = AXActionSupport.element(attribute(element, kAXParentAttribute)), let area = enclosingScrollArea(parent) else {
            try fail("not_in_scroll_area", "The element is not inside a scroll area")
        }
        guard let start = frame(element) else { try fail("element_frame_unavailable", "The element does not report its frame") }
        guard let before = scrollGeometry(area) else { try fail("scroll_geometry_unavailable", "The scroll area does not report its frame") }
        if visibleInScrollArea(start, before.visible) {
            return ["strategy": "none", "alreadyVisible": true, "revealed": true, "attempts": [], "before": before.json, "after": before.json, "elementFrame": rectJSON(start)]
        }
        let order = strategy == "auto" ? ["scroll_to_visible", "make_rect_visible", "scroll_bar"] : [strategy]
        var attempts: [[String: Any]] = []
        var current = before
        for name in order {
            guard let rect = frame(element) else { try fail("element_frame_unavailable", "The element stopped reporting its frame") }
            var code: AXError
            switch name {
            case "scroll_to_visible":
                guard actions(element).contains(AXActionNames.scrollToVisible) else { attempts.append(["strategy": name, "available": false]); continue }
                try checkAction()
                code = AXUIElementPerformAction(element, AXActionNames.scrollToVisible as CFString)
            case "make_rect_visible":
                guard AXActionSupport.attributeNames(area).contains(AXActionNames.makeScreenRectVisible), AXActionSupport.settable(area, AXActionNames.makeScreenRectVisible) else {
                    attempts.append(["strategy": name, "available": false]); continue
                }
                var target = rect
                guard let value = AXValueCreate(.cgRect, &target) else { try fail("range_failed", "Cannot construct the target rectangle") }
                try checkAction()
                code = AXUIElementSetAttributeValue(area, AXActionNames.makeScreenRectVisible as CFString, value)
            case "scroll_bar":
                // Scroll the minimum distance on each axis, aligning the nearer edge like AppKit does.
                func delta(_ low: CGFloat, _ high: CGFloat, _ viewLow: CGFloat, _ viewHigh: CGFloat) -> Double {
                    if low < viewLow || high - low > viewHigh - viewLow { return Double(low - viewLow) }
                    if high > viewHigh { return Double(high - viewHigh) }
                    return 0
                }
                let dy = delta(rect.minY, rect.maxY, current.visible.minY, current.visible.maxY)
                let dx = delta(rect.minX, rect.maxX, current.visible.minX, current.visible.maxX)
                var plan: [(AXScrollAxis, Double)] = []
                for (axis, distance) in [(current.vertical, dy), (current.horizontal, dx)] where abs(distance) > 0.5 {
                    guard axis.bar != nil, axis.settable, let range = axis.range, range > 0, let value = axis.value else { plan = []; break }
                    plan.append((axis, value + distance / range))
                }
                guard !plan.isEmpty else { attempts.append(["strategy": name, "available": false]); continue }
                code = .success
                for (axis, value) in plan {
                    let result = try setScrollValue(axis, value)
                    if result != .success { code = result; break }
                }
            default: try fail("invalid_scroll_strategy", "strategy must be auto, scroll_to_visible, make_rect_visible or scroll_bar")
            }
            // A timeout leaves the outcome unknown: stop instead of trying another route.
            if code == .cannotComplete { try fail("accessibility_error", "\(name) timed out; the position may have changed. Observe again before another action.") }
            let after = settledScroll(area, from: current, watch: element)
            let now = frame(element)
            let revealed = now.map { visibleInScrollArea($0, after.visible) } ?? false
            attempts.append(["strategy": name, "available": true, "axError": Int(code.rawValue), "moved": after.signature != current.signature, "revealed": revealed])
            current = after
            if revealed {
                return ["strategy": name, "alreadyVisible": false, "revealed": true, "attempts": attempts, "before": before.json, "after": after.json, "elementFrame": now.map(rectJSON) ?? NSNull()]
            }
        }
        let moved = current.signature != before.signature
        try fail(moved ? "reveal_incomplete" : "reveal_unavailable", "The element is still outside the scroll area's visible frame after \(attempts.map { "\($0["strategy"] ?? "")\(($0["available"] as? Bool) == false ? " (unavailable)" : "")" }.joined(separator: ", ")). \(moved ? "The position changed; observe again before another action." : "Nothing moved.")")
    }

    // MARK: Menus

    /// A regular app always has a menu bar, but it may not be readable yet: Preview opened in the
    /// background by macos_start_app answered without one, and the same call worked after
    /// activation (round 2, 6b2f9a53; docs/features/tool-loop.md, section 11w). Such an app gets
    /// 2 s, then a refusal that says so; agent and accessory apps have none.
    func menuBarElement(_ pid: pid_t, wait: Bool = true) throws -> AXUIElement {
        let root = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(root, 1)
        let app = runningApplication(pid)
        let regular = app?.activationPolicy == .regular
        let deadline = Date().addingTimeInterval(regular && wait ? 2 : 0)
        while true {
            if let bar = AXActionSupport.element(attribute(root, kAXMenuBarAttribute)) { return bar }
            guard Date() < deadline else { break }
            try checkAction()
            RunLoop.current.run(until: Date().addingTimeInterval(0.15))
        }
        guard regular else {
            try refuse("menu_bar_unavailable", "The app exposes no menu bar through Accessibility (agent and accessory apps have none). Nothing was pressed.")
        }
        let name = app?.localizedName ?? "The app"
        let launching = app?.isFinishedLaunching == false ? " (it is still launching)" : ""
        let front = ForegroundPolicy.shared.mode == .never ? "" : ", or bring it in front with macos_activate_app (the user's policy allows it), which makes its menus readable"
        try refuse("menu_bar_unavailable", "\(name)'s menu bar is not readable through Accessibility yet\(launching); a regular app has one. Nothing was done. Try again in a moment\(front). Its keyboard shortcuts work meanwhile.")
    }
    /// Top-level menus the agent may use. The Apple menu is system-owned (Recent Items, Force Quit,
    /// Log Out, Shut Down) and is never listed or pressed.
    func usableMenuBarItems(_ bar: AXUIElement) -> [AXUIElement] {
        let items = AXActionSupport.children(bar).filter { textAttribute($0, kAXRoleAttribute) == kAXMenuBarItemRole }
        guard let first = items.first, textAttribute(first, kAXTitleAttribute) == "Apple" else { return items }
        return Array(items.dropFirst())
    }
    func submenuOf(_ item: AXUIElement) -> AXUIElement? {
        AXActionSupport.children(item).first { textAttribute($0, kAXRoleAttribute) == kAXMenuRole }
    }
    /// Services runs other apps' commands with the current selection; it is never listed or pressed.
    func protectedMenuItem(_ path: [String], topIndex: Int) -> Bool {
        topIndex == 0 && path.count >= 2 && path[1] == "Services"
    }
    static let functionKeyNames: [UInt32: String] = [0xF700: "up", 0xF701: "down", 0xF702: "left", 0xF703: "right", 0xF728: "forwarddelete", 0xF729: "home", 0xF72B: "end", 0xF72C: "pageup", 0xF72D: "pagedown", 0x0D: "return", 0x03: "enter", 0x09: "tab", 0x1B: "escape", 0x08: "delete", 0x7F: "delete", 0x20: "space"]
    /// The shortcut as press_key syntax ("cmd+shift+y"), from AXMenuItemCmdChar/VirtualKey/Modifiers.
    func menuShortcutText(_ item: AXUIElement) -> String? {
        let char = textAttribute(item, kAXMenuItemCmdCharAttribute)
        let virtualKey = (attribute(item, kAXMenuItemCmdVirtualKeyAttribute) as? NSNumber)?.intValue
        guard !char.isEmpty || virtualKey != nil else { return nil }
        let mask = (attribute(item, kAXMenuItemCmdModifiersAttribute) as? NSNumber)?.intValue ?? 0
        var key: String
        if let virtualKey = virtualKey, let name = keyCodes.first(where: { Int($0.value) == virtualKey && $0.key.count > 1 && !["enter", "esc", "backspace"].contains($0.key) })?.key { key = name }
        else if let scalar = char.unicodeScalars.first, let name = Worker.functionKeyNames[scalar.value] { key = name }
        else { key = char.lowercased() }
        var parts: [String] = []
        if mask & 4 != 0 { parts.append("ctrl") }
        if mask & 2 != 0 { parts.append("alt") }
        if mask & 1 != 0 { parts.append("shift") }
        if mask & 8 == 0 { parts.append("cmd") }
        if key.isEmpty { return nil }
        return (parts + [key]).joined(separator: "+")
    }
    func menuRow(_ item: AXUIElement, path: [String], depth: Int) -> [String: Any] {
        var row: [String: Any] = ["path": path, "title": path.last ?? "", "depth": depth, "hasSubmenu": submenuOf(item) != nil]
        if let enabled = attribute(item, kAXEnabledAttribute) as? Bool { row["enabled"] = enabled }
        if let shortcut = menuShortcutText(item) { row["shortcut"] = shortcut }
        let mark = textAttribute(item, kAXMenuItemMarkCharAttribute)
        if !mark.isEmpty { row["checked"] = true }
        return row
    }
    /// Read-only, bounded menu tree. Reading a menu's items makes AppKit validate it (measured: at most
    /// about once per second per menu), so enabled states are as fresh as that validation.
    func axListMenus(_ input: [String: Any]) throws -> [String: Any] {
        try requireAX()
        let app = try resolve(string(input, "app"))
        try feedback.begin(app: app.localizedName ?? "App", operation: "reading menus", session: sessionID, pid: app.processIdentifier)
        defer { feedback.finish() }
        let bar = try menuBarElement(app.processIdentifier)
        let depthLimit = min(max(input["depth"] as? Int ?? 3, 1), 6)
        let limit = min(max(input["limit"] as? Int ?? 400, 1), 2000)
        let only = (input["menu"] as? String).map(AXActionSupport.normalized)
        let deadline = Date().addingTimeInterval(5)
        var rows: [[String: Any]] = []
        var truncated = false
        func visit(_ menu: AXUIElement, _ path: [String], _ depth: Int, _ top: Int) {
            for item in AXActionSupport.children(menu) {
                guard rows.count < limit, Date() < deadline else { truncated = true; return }
                let title = textAttribute(item, kAXTitleAttribute)
                let submenu = submenuOf(item)
                if title.isEmpty && submenu == nil { continue } // separator
                let itemPath = path + [title]
                if protectedMenuItem(itemPath, topIndex: top) { continue }
                rows.append(menuRow(item, path: itemPath, depth: depth))
                if let submenu = submenu {
                    if depth + 1 < depthLimit { visit(submenu, itemPath, depth + 1, top) } else { truncated = true }
                }
            }
        }
        for (index, item) in usableMenuBarItems(bar).enumerated() {
            guard rows.count < limit, Date() < deadline else { truncated = true; break }
            let title = textAttribute(item, kAXTitleAttribute)
            if let only = only, AXActionSupport.normalized(title) != only { continue }
            rows.append(["path": [title], "title": title, "depth": 0, "hasSubmenu": true, "enabled": attribute(item, kAXEnabledAttribute) as? Bool ?? true])
            if let submenu = submenuOf(item), depthLimit > 1 { visit(submenu, [title], 1, index) }
        }
        let frontmost = NSWorkspace.shared.frontmostApplication?.processIdentifier
        return ["app": appJSON(app), "items": rows, "truncated": truncated, "background": frontmost != app.processIdentifier,
                "omitted": ["Apple menu", "Services"],
                "validation": frontmost != app.processIdentifier
                    ? "Background app: AppKit validated these menus without a key window, so commands that act on a window's focused content report disabled until the app is in front."
                    : "AppKit validated these menus when they were read."]
    }
    /// Resolves an exact title path: one top-level menu, then items. Each segment must match exactly
    /// one sibling after trimming, with "..." equal to the ellipsis character.
    func resolveMenuPath(_ path: [String], pid: pid_t) throws -> (AXUIElement, [String]) {
        let bar = try menuBarElement(pid)
        // A segment that differs only by a trailing ellipsis names the same command ("Save…" for
        // Preview's "Save"); a refusal lists the level's items (round 2, 95575366;
        // docs/features/tool-loop.md, section 11z).
        func pick(_ candidates: [AXUIElement], _ segment: String, in level: String) throws -> AXUIElement {
            let wanted = AXActionSupport.normalized(segment)
            let bare = { (title: String) in title.hasSuffix("...") ? String(title.dropLast(3)).trimmingCharacters(in: .whitespaces) : title }
            var matches = candidates.filter { AXActionSupport.normalized(textAttribute($0, kAXTitleAttribute)) == wanted }
            if matches.isEmpty { matches = candidates.filter { bare(AXActionSupport.normalized(textAttribute($0, kAXTitleAttribute))) == bare(wanted) } }
            // A chord Electron wrote into the title is not part of the name (titleChord).
            if matches.isEmpty {
                matches = candidates.filter { Worker.titleChord(textAttribute($0, kAXTitleAttribute)).map { bare(AXActionSupport.normalized($0.bare)) == bare(wanted) } ?? false }
            }
            guard !matches.isEmpty else {
                let titles = candidates.map { textAttribute($0, kAXTitleAttribute).trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
                let shown = titles.prefix(40).joined(separator: " | ") + (titles.count > 40 ? " | …" : "")
                try refuse("menu_item_not_found", "No menu item titled \"\(segment)\" in \(level). Nothing was pressed. Its items: \(shown.isEmpty ? "none" : shown).")
            }
            guard matches.count > 1 else { return matches[0] }
            // Same titles: an item and its Option alternate (Keynote's two "New…"; round 2,
            // 3b6fddf4). The one without Option, else the only enabled one.
            let modifiers = { (item: AXUIElement) in (attribute(item, kAXMenuItemCmdModifiersAttribute) as? NSNumber)?.intValue ?? 0 }
            let primary = matches.filter { modifiers($0) & 2 == 0 }
            if primary.count == 1 { return primary[0] }
            let enabled = matches.filter { (attribute($0, kAXEnabledAttribute) as? Bool) != false }
            if enabled.count == 1 { return enabled[0] }
            try refuse("ambiguous_menu_item", "\(matches.count) menu items are titled \"\(segment)\" in \(level), and none is the only one without Option or the only enabled one. Press its keyboard shortcut instead, or list the menu with macos_menu.")
        }
        if let first = AXActionSupport.children(bar).first, textAttribute(first, kAXTitleAttribute) == "Apple", AXActionSupport.normalized(path[0]) == "Apple" {
            try refuse("menu_item_protected", "The Apple menu is system-owned and is never pressed")
        }
        let tops = usableMenuBarItems(bar)
        var item = try pick(tops, path[0], in: "the menu bar")
        let top = tops.firstIndex { CFEqual($0, item) } ?? -1
        var titles = [textAttribute(item, kAXTitleAttribute)]
        for segment in path.dropFirst() {
            guard let menu = submenuOf(item) else { try refuse("menu_item_not_found", "\"\(titles.last ?? "")\" has no submenu. Nothing was pressed.") }
            item = try pick(AXActionSupport.children(menu).filter { textAttribute($0, kAXRoleAttribute) == kAXMenuItemRole }, segment,
                            in: titles.map { "\"\($0)\"" }.joined(separator: " > "))
            titles.append(textAttribute(item, kAXTitleAttribute))
            if protectedMenuItem(titles, topIndex: top) { try refuse("menu_item_protected", "Services runs other apps' commands and is never pressed") }
        }
        return (item, titles)
    }
    /// act()'s "menu_invoke" operation: press one menu command in place, without opening menus or
    /// activating the app. The enabled state comes from AppKit's validation during the path read.
    func axInvokeMenu(_ input: [String: Any], _ state: Snapshot) throws -> [String: Any] {
        guard let path = input["path"] as? [String], (1...8).contains(path.count), path.allSatisfy({ !$0.isEmpty && $0.count <= 300 }) else {
            try refuse("invalid_menu_path", "path must list 1-8 exact menu titles, starting with the top-level menu")
        }
        // An observation-free shortcut presses the item its chord matched: an Option alternate
        // shares its primary's title (Keynote's two "New…"; review of e51d009).
        var itemPid: pid_t = 0
        let matched = input["shortcut"] != nil ? shortcutItem.flatMap { AXUIElementGetPid($0, &itemPid) == .success && itemPid == state.pid ? ($0, path) : nil } : nil
        shortcutItem = nil
        let (item, titles) = try matched ?? resolveMenuPath(path, pid: state.pid)
        let role = textAttribute(item, kAXRoleAttribute)
        // The kept item, read again just before the press: still that title and that chord, or the
        // menu changed in between and nothing is pressed (review of f801bc2). Never a title lookup.
        if let (kept, _) = matched, let key = input["shortcut"] as? String {
            guard role == kAXMenuItemRole, textAttribute(kept, kAXTitleAttribute) == path.last,
                  menuItemMatcher(forKey: key)?(kept, textAttribute(kept, kAXTitleAttribute)) == true else {
                try refuse("menu_changed", "\(titles.joined(separator: " > ")) is no longer the \(key) command of this menu: the menu changed since the shortcut was matched. Nothing was pressed. Observe the app, then try again.")
            }
        }
        // An item that no longer answers was removed or its menu rebuilt; it opens no submenu.
        guard !role.isEmpty else {
            try refuse("menu_changed", "\(titles.joined(separator: " > ")) is no longer in the menu (it was removed or the menu was rebuilt). Nothing was pressed. Read the menu again (macos_menu list) or observe the app.")
        }
        guard role == kAXMenuItemRole, submenuOf(item) == nil else {
            try refuse("menu_item_not_command", "\(titles.joined(separator: " > ")) opens a submenu; name one of its commands. Nothing was pressed.")
        }
        let frontBefore = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let background = frontBefore != state.pid
        let enabled = attribute(item, kAXEnabledAttribute) as? Bool
        guard enabled != false else {
            try refuse("menu_item_disabled", background
                ? "\(titles.joined(separator: " > ")) is disabled. Nothing was pressed. A background app validates menus without a key window, so commands that act on its focused content (Copy, Paste, Undo, Close...) stay disabled until the app is in front; activate it explicitly if needed."
                : "\(titles.joined(separator: " > ")) is disabled. Nothing was pressed.")
        }
        let checked = !textAttribute(item, kAXMenuItemMarkCharAttribute).isEmpty
        try checkAction()
        try axCheck(AXUIElementPerformAction(item, kAXPressAction as CFString), "menu press")
        // A command can open a panel that activates the app itself; report it, never hide it.
        RunLoop.current.run(until: Date().addingTimeInterval(0.15))
        let frontAfter = NSWorkspace.shared.frontmostApplication?.processIdentifier
        return ["menu": ["path": titles, "enabledBefore": enabled.map { $0 as Any } ?? NSNull(), "checkedBefore": checked, "background": background,
                         "frontmostChanged": frontBefore != frontAfter, "appActivated": background && frontAfter == state.pid]]
    }

    // MARK: Shortcuts through menus

    enum MenuShortcutMatch { case pressed([String]), disabled([String]), none }
    /// Whether a menu item's shortcut is the chord (cmd+shift+a syntax), or nil for a chord no menu
    /// item can have: findMenuItem's test, and the observation-free press's re-check.
    /// Electron writes a chord that an NSMenu key equivalent cannot hold (more than one keystroke)
    /// into the item's title, in brackets: "Color Theme [⌘K ⌘T]" in VS Code (BENCHMARK item 105).
    /// The title without it and the chord's keystrokes, or nil for a title without one.
    static func titleChord(_ title: String) -> (bare: String, strokes: [MenuKeystroke])? {
        let trimmed = title.trimmingCharacters(in: .whitespaces)
        guard trimmed.hasSuffix("]"), let open = trimmed.range(of: " [", options: .backwards) else { return nil }
        let symbols: [Character: String] = ["⌘": "cmd", "⇧": "shift", "⌥": "alt", "⌃": "ctrl"]
        var strokes: [MenuKeystroke] = []
        for part in trimmed[open.upperBound..<trimmed.index(before: trimmed.endIndex)].split(separator: " ") {
            var modifiers = Set<String>()
            var rest = part
            while let first = rest.first, let name = symbols[first] { modifiers.insert(name); rest = rest.dropFirst() }
            guard !rest.isEmpty else { return nil }
            strokes.append(MenuKeystroke(modifiers: modifiers, key: keyName(String(rest))))
        }
        guard let first = strokes.first, !first.modifiers.isEmpty else { return nil }
        return (String(trimmed[..<open.lowerBound]), strokes)
    }
    /// A key as a chord names it, also from the symbols menus draw.
    static func keyName(_ text: String) -> String {
        let aliases = ["↑": "up", "↓": "down", "←": "left", "→": "right", "↩": "return", "⏎": "return", "enter": "return",
                       "⌫": "delete", "backspace": "delete", "⌦": "forwarddelete", "⇥": "tab", "⎋": "escape", "esc": "escape", "␣": "space"]
        return aliases[text.lowercased()] ?? text.lowercased()
    }
    /// The keystrokes of a key such as "cmd+k cmd+t" (chords separated by spaces), or nil.
    static func keystrokes(_ key: String) -> [MenuKeystroke]? {
        let names = ["cmd": "cmd", "command": "cmd", "meta": "cmd", "super": "cmd", "shift": "shift", "alt": "alt", "option": "alt", "ctrl": "ctrl", "control": "ctrl"]
        var strokes: [MenuKeystroke] = []
        for chord in key.lowercased().split(whereSeparator: \.isWhitespace) {
            let parts = chord.split(separator: "+").map(String.init)
            guard let last = parts.last, !last.isEmpty else { return nil }
            var modifiers = Set<String>()
            for part in parts.dropLast() {
                guard let name = names[part] else { return nil }
                modifiers.insert(name)
            }
            strokes.append(MenuKeystroke(modifiers: modifiers, key: keyName(last)))
        }
        return strokes.isEmpty ? nil : strokes
    }
    /// Whether a menu item (and its title, already read) runs `key`: its key equivalent, for one
    /// keystroke, or a chord in its title (titleChord), which is the only place a sequence fits.
    func menuItemMatcher(forKey key: String) -> ((AXUIElement, String) -> Bool)? {
        // A key without a modifier is no menu shortcut; its menus are not read for it.
        guard let strokes = Self.keystrokes(key), let first = strokes.first, !first.modifiers.isEmpty else { return nil }
        let titled = { (_: AXUIElement, title: String) in Self.titleChord(title)?.strokes == strokes }
        guard strokes.count == 1, let native = menuChordMatcher(key.lowercased().split(separator: "+").map(String.init)) else { return titled }
        return { item, title in native(item) || titled(item, title) }
    }
    func menuChordMatcher(_ parts: [String]) -> ((AXUIElement) -> Bool)? {
        guard parts.count > 1, let key = parts.last else { return nil }
        for modifier in parts.dropLast() where !["cmd", "command", "meta", "super", "shift", "ctrl", "control", "alt", "option"].contains(modifier) { return nil }
        guard key.count == 1 || keyCodes[key] != nil else { return nil }
        let modifiers = Set(parts.dropLast())
        var mask = 0
        if modifiers.contains("shift") { mask |= 1 }
        if !modifiers.isDisjoint(with: ["alt", "option"]) { mask |= 2 }
        if !modifiers.isDisjoint(with: ["ctrl", "control"]) { mask |= 4 }
        if modifiers.isDisjoint(with: ["cmd", "command", "meta", "super"]) { mask |= 8 }
        let functionChars = Set(Worker.functionKeyNames.filter { $0.value == key || ($0.value == "return" && key == "enter") || ($0.value == "delete" && key == "backspace") || ($0.value == "escape" && key == "esc") }.keys)
        let virtualKey = key.count > 1 ? keyCodes[key].map(Int.init) : nil
        return { element in
            guard (attribute(element, kAXMenuItemCmdModifiersAttribute) as? NSNumber)?.intValue == mask else { return false }
            let char = textAttribute(element, kAXMenuItemCmdCharAttribute)
            if key.count == 1 { return !char.isEmpty && char.lowercased() == key }
            if let virtualKey = virtualKey, (attribute(element, kAXMenuItemCmdVirtualKeyAttribute) as? NSNumber)?.intValue == virtualKey { return true }
            return char.unicodeScalars.count == 1 && functionChars.contains(char.unicodeScalars.first!.value)
        }
    }
    /// The first menu item, in menu order as AppKit's key-equivalent search, whose shortcut equals the
    /// chord. Function keys match AXMenuItemCmdVirtualKey or their function-key character.
    func findMenuItem(_ parts: [String], pid: pid_t) -> (AXUIElement, [String])? {
        guard let native = menuChordMatcher(parts) else { return nil }
        return findMenuItem(matching: { item, _ in native(item) }, pid: pid)
    }
    /// The first menu item for `key`, also a chord written in its title (menuItemMatcher).
    func findMenuItem(forKey key: String, pid: pid_t) -> (AXUIElement, [String])? {
        guard let matches = menuItemMatcher(forKey: key) else { return nil }
        return findMenuItem(matching: matches, pid: pid)
    }
    func findMenuItem(matching matches: (AXUIElement, String) -> Bool, pid: pid_t) -> (AXUIElement, [String])? {
        guard let bar = try? menuBarElement(pid, wait: false) else { return nil }
        var budget = 3000
        let deadline = Date().addingTimeInterval(2)
        func find(_ menu: AXUIElement, _ path: [String], _ top: Int, _ depth: Int) -> (AXUIElement, [String])? {
            for item in AXActionSupport.children(menu) {
                budget -= 1
                guard budget >= 0, Date() < deadline else { return nil }
                let title = textAttribute(item, kAXTitleAttribute)
                let itemPath = path + [title]
                if protectedMenuItem(itemPath, topIndex: top) { continue }
                if let submenu = submenuOf(item) {
                    if depth < 5, let found = find(submenu, itemPath, top, depth + 1) { return found }
                } else if matches(item, title) { return (item, itemPath) }
            }
            return nil
        }
        for (index, top) in usableMenuBarItems(bar).enumerated() {
            guard let submenu = submenuOf(top) else { continue }
            if let found = find(submenu, [textAttribute(top, kAXTitleAttribute)], index, 1) { return found }
        }
        return nil
    }
    func menuShortcut(_ parts: [String], pid: pid_t) throws -> MenuShortcutMatch {
        guard let found = findMenuItem(parts, pid: pid) else { return .none }
        let (item, path) = found
        guard attribute(item, kAXEnabledAttribute) as? Bool != false else { return .disabled(path) }
        let frontBefore = NSWorkspace.shared.frontmostApplication?.processIdentifier
        try checkAction()
        try axCheck(AXUIElementPerformAction(item, kAXPressAction as CFString), "menu shortcut")
        RunLoop.current.run(until: Date().addingTimeInterval(0.1))
        let frontAfter = NSWorkspace.shared.frontmostApplication?.processIdentifier
        axMenuRoutes[ObjectIdentifier(self)] = ["route": "menu", "menuPath": path, "frontmostChanged": frontBefore != frontAfter]
        return .pressed(path)
    }
    /// The menu route press_key used for the last chord, consumed once by act().
    func takeMenuRoute() -> [String: Any]? { axMenuRoutes.removeValue(forKey: ObjectIdentifier(self)) }
}

/// One keystroke of a menu shortcut: its modifiers ("cmd", "shift", "alt", "ctrl") and its key.
struct MenuKeystroke: Equatable {
    var modifiers: Set<String>
    var key: String
}
