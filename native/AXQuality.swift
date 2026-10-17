import ApplicationServices
import Foundation

/// How much of an app's window the accessibility tree describes, from one observation's rows
/// (docs/features/marks.md, "Accessibility quality"). Cheap: one pass over rows already read.
///
/// Metrics, for the observation's first window (the requested `windowId`, else the main window):
/// - nodes: content elements (window chrome excluded: title-bar buttons ≤ 24 pt and title text in
///   the top 32 pt);
/// - interactive: controls by role or press-like action; labeled: those with a title, description,
///   value or a text child;
/// - text: static text and headings with content;
/// - coverage: share of the content area (below the title bar) covered by frames of controls, text
///   and images, on a 24 × 24 grid; containers count only through their children;
/// - opaque: the largest content element without readable descendants and with no readable element
///   inside its frame (a canvas, a GL view, an empty group) as a share of the window.
///
/// Levels: empty — no interactive and no text elements; sparse — fewer than 3 labeled controls plus
/// text elements, an opaque element of 40 % or more, or coverage under 5 %; rich — otherwise.
/// A truncated tree is never empty. Routes: rich → ax, otherwise marks (a marks capture refines it).
enum AXQuality {
    static let interactiveRoles: Set<String> = [kAXButtonRole, kAXCheckBoxRole, kAXRadioButtonRole, kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole,
        kAXPopUpButtonRole, kAXMenuButtonRole, kAXSliderRole, "AXLink", kAXIncrementorRole, kAXDisclosureTriangleRole, kAXMenuItemRole, "AXSearchField",
        kAXColorWellRole, "AXSegmentedControl", "AXSwitch", "AXToggle", "AXTab", "AXDateField", "AXStepper"]
    static let pressActions: Set<String> = [kAXPressAction, kAXConfirmAction, kAXIncrementAction, kAXPickAction]
    static let textRoles: Set<String> = [kAXStaticTextRole, "AXHeading"]
    static let containerRoles: Set<String> = [kAXGroupRole, kAXScrollAreaRole, "AXWebArea", kAXSplitGroupRole, "AXLayoutArea", "AXLayoutItem", kAXUnknownRole,
        kAXListRole, kAXOutlineRole, kAXTableRole, kAXBrowserRole, kAXTabGroupRole, kAXToolbarRole, kAXSplitterRole, kAXRowRole, kAXColumnRole,
        kAXCellRole, "AXCollection", "AXGenericElement", "AXLandmarkMain", "AXDocument", kAXRadioGroupRole, kAXMatteRole]

    static func report(_ rows: [[String: Any]], truncated: Bool) -> [String: Any] {
        func rect(_ row: [String: Any]) -> CGRect? {
            guard let bounds = row["bounds"] as? [String: Double], let x = bounds["x"], let y = bounds["y"], let width = bounds["width"], let height = bounds["height"], width > 0, height > 0 else { return nil }
            return CGRect(x: x, y: y, width: width, height: height)
        }
        var byId: [String: [String: Any]] = [:]
        var children: [String: [String]] = [:]
        for row in rows {
            guard let id = row["elementId"] as? String else { continue }
            byId[id] = row
            if let parent = row["parent"] as? String { children[parent, default: []].append(id) }
        }
        guard let windowRow = rows.first(where: { ($0["role"] as? String) == kAXWindowRole }), let windowId = windowRow["elementId"] as? String,
              let window = rect(windowRow) else {
            return ["level": truncated ? "sparse" : "empty", "route": "marks", "nodes": 0, "interactive": 0, "labeled": 0, "text": 0, "coverage": 0, "opaque": 0,
                    "reason": "The app exposes no window in its accessibility tree."].merging(truncated ? ["truncated": true] : [:]) { a, _ in a }
        }
        // The window's subtree, depth first.
        var content: [[String: Any]] = []
        var stack = children[windowId] ?? []
        while let id = stack.popLast(), content.count < 5000 {
            guard let row = byId[id] else { continue }
            if (row["role"] as? String) == kAXSheetRole { continue } // a sheet is its own surface
            content.append(row)
            stack += children[id] ?? []
        }
        // Title-bar buttons and the title text (macOS 26+ exposes it as static text) are chrome.
        func isChrome(_ row: [String: Any]) -> Bool {
            guard let frame = rect(row), frame.minY >= window.minY - 1, frame.maxY <= window.minY + 32 else { return false }
            let role = row["role"] as? String ?? ""
            return (role == kAXButtonRole && frame.width <= 24 && frame.height <= 24) || (textRoles.contains(role) && frame.height <= 24)
        }
        content.removeAll(where: isChrome)
        func text(_ row: [String: Any]) -> String {
            [row["title"], row["description"], row["value"]].compactMap { $0 as? String }.first { !$0.isEmpty && $0 != "[REDACTED]" } ?? ""
        }
        func interactive(_ row: [String: Any]) -> Bool {
            let role = row["role"] as? String ?? ""
            return interactiveRoles.contains(role) || ((row["actions"] as? [String]) ?? []).contains { pressActions.contains($0) }
        }
        func isText(_ row: [String: Any]) -> Bool { textRoles.contains(row["role"] as? String ?? "") && !text(row).isEmpty }
        var interactiveCount = 0, labeled = 0, textCount = 0
        // Readable descendants per element, bottom-up over the depth-first list.
        var readable: [String: Bool] = [:]
        for row in content.reversed() {
            guard let id = row["elementId"] as? String else { continue }
            let own = interactive(row) || isText(row) || ((row["role"] as? String) == kAXImageRole && !text(row).isEmpty)
            readable[id] = own || (children[id] ?? []).contains { readable[$0] == true }
        }
        // Centres of readable elements anywhere in the window: an empty container drawn over or beside
        // them (Chromium adds full-size empty groups) hides nothing.
        let readableCentres: [CGPoint] = content.compactMap { row in
            guard interactive(row) || isText(row), let frame = rect(row) else { return nil }
            return CGPoint(x: frame.midX, y: frame.midY)
        }
        let contentArea = CGRect(x: window.minX, y: window.minY + 28, width: window.width, height: max(1, window.height - 28))
        let columns = 24, gridRows = 24
        var covered = Array(repeating: false, count: columns * gridRows)
        var opaque = 0.0
        var opaqueFrame: CGRect?
        let windowArea = Double(window.width * window.height)
        for row in content {
            let role = row["role"] as? String ?? ""
            let id = row["elementId"] as? String ?? ""
            if interactive(row) {
                interactiveCount += 1
                if !text(row).isEmpty || (children[id] ?? []).contains(where: { child in byId[child].map { isText($0) || (($0["role"] as? String) == kAXImageRole && !text($0).isEmpty) } ?? false }) { labeled += 1 }
            }
            if isText(row) { textCount += 1 }
            guard let frame = rect(row)?.intersection(window), !frame.isNull else { continue }
            if containerRoles.contains(role) {
                if readable[id] != true, !readableCentres.contains(where: { frame.contains($0) }) {
                    let share = Double(frame.width * frame.height) / windowArea
                    if share > opaque { opaque = share; opaqueFrame = frame }
                }
                continue
            }
            guard interactive(row) || isText(row) || role == kAXImageRole else { continue }
            let area = frame.intersection(contentArea)
            guard !area.isNull, area.width > 0, area.height > 0 else { continue }
            let cellWidth = contentArea.width / CGFloat(columns), cellHeight = contentArea.height / CGFloat(gridRows)
            let firstColumn = max(0, Int(((area.minX - contentArea.minX) / cellWidth - 0.5).rounded(.up)))
            let lastColumn = min(columns - 1, Int(((area.maxX - contentArea.minX) / cellWidth - 0.5).rounded(.down)))
            let firstRow = max(0, Int(((area.minY - contentArea.minY) / cellHeight - 0.5).rounded(.up)))
            let lastRow = min(gridRows - 1, Int(((area.maxY - contentArea.minY) / cellHeight - 0.5).rounded(.down)))
            guard firstColumn <= lastColumn, firstRow <= lastRow else { continue }
            for gridRow in firstRow...lastRow { for column in firstColumn...lastColumn { covered[gridRow * columns + column] = true } }
        }
        let coverage = Double(covered.filter { $0 }.count) / Double(covered.count)
        var level: String
        var reason: String
        if interactiveCount == 0 && textCount == 0 {
            level = "empty"; reason = "No controls or text below the window chrome."
        } else if labeled + textCount < 3 {
            level = "sparse"; reason = "Fewer than 3 labeled controls and text elements."
        } else if opaque >= 0.4 {
            level = "sparse"; reason = "An element covering \(Int((opaque * 100).rounded())) % of the window exposes nothing readable (canvas, GL or custom view)."
        } else if coverage < 0.05 {
            level = "sparse"; reason = "Accessibility frames cover under 5 % of the window's content area."
        } else {
            level = "rich"; reason = "Labeled controls and text describe the window."
        }
        if truncated, level == "empty" { level = "sparse"; reason = "The tree was truncated, so it may be richer than it looks." }
        func round2(_ value: Double) -> Double { (value * 100).rounded() / 100 }
        var result: [String: Any] = ["level": level, "route": level == "rich" ? "ax" : "marks", "nodes": content.count, "interactive": interactiveCount,
                                     "labeled": labeled, "text": textCount, "coverage": round2(coverage), "opaque": round2(opaque)]
        // Every observation carries this report; a rich tree needs no explanation (~55 bytes).
        if level != "rich" { result["reason"] = reason }
        if let frame = opaqueFrame, opaque >= 0.2 { result["opaqueBounds"] = roundedRect(frame) }
        if truncated { result["truncated"] = true }
        return result
    }
}
