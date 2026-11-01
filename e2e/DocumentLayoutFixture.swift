import AppKit
import Foundation

// Every transcript is drawn. Table/list/paragraph receipts are independent AppKit geometry;
// no AX labels or product IDs supply recognition or layout answers.
let statePath = CommandLine.arguments.dropFirst().first!
var window: NSWindow!
var secondary: NSWindow!
var regions: [[String: Any]] = []
func screenRect(_ rect: NSRect) -> [String: Double] {
    let top = NSScreen.screens.first?.frame.height ?? 0
    return ["x": Double(rect.minX), "y": Double(top - rect.maxY), "width": Double(rect.width), "height": Double(rect.height)]
}
final class Page: NSView {
    override var isFlipped: Bool { true }
    override func isAccessibilityElement() -> Bool { false }
    override func draw(_ dirtyRect: NSRect) {
        guard let fixtureWindow = self.window else { regions = []; return }
        NSColor.white.setFill(); bounds.fill(); regions = []
        func text(_ value: String, _ rect: NSRect, size: CGFloat = 16, bold: Bool = false) {
            let font = bold ? NSFont.monospacedSystemFont(ofSize: size, weight: .bold) : NSFont.monospacedSystemFont(ofSize: size, weight: .regular)
            (value as NSString).draw(in: rect, withAttributes: [.font: font, .foregroundColor: NSColor.black])
        }
        text("Quarterly Dispatch", NSRect(x: 24, y: 20, width: 700, height: 40), size: 27, bold: true)
        let paragraph = "Regional teams compare stock before dispatch. Every shipment needs an independent count and a confirmed destination. The final receipt preserves the original order."
        let paragraphRect = NSRect(x: 24, y: 78, width: 460, height: 110)
        (paragraph as NSString).draw(with: paragraphRect, options: [.usesLineFragmentOrigin], attributes: [.font: NSFont.monospacedSystemFont(ofSize: 16, weight: .regular), .foregroundColor: NSColor.black])
        regions.append(["kind": "paragraph", "text": paragraph, "rect": screenRect(fixtureWindow.convertToScreen(convert(paragraphRect, to: nil)))])
        func numberedItem(_ value: String, _ rect: NSRect) {
            // Use a visibly distinct numeral face; the expected marker is still checked exactly.
            (value as NSString).draw(in: rect, withAttributes: [.font: NSFont.systemFont(ofSize: 20, weight: .bold), .foregroundColor: NSColor.black])
            regions.append(["kind": "numberedItem", "text": value, "rect": screenRect(fixtureWindow.convertToScreen(convert(rect, to: nil)))])
        }
        numberedItem("1. Inspect regional stock", NSRect(x: 520, y: 82, width: 360, height: 28))
        numberedItem("2. Confirm dispatch totals", NSRect(x: 520, y: 120, width: 360, height: 28))
        let sideRect = NSRect(x: 790, y: 100, width: 105, height: 28)
        text("SIDE NOTE", sideRect, bold: true)
        regions.append(["kind": "sideLabel", "text": "SIDE NOTE", "rect": screenRect(fixtureWindow.convertToScreen(convert(sideRect, to: nil)))])
        func table(_ key: String, x: CGFloat, y: CGFloat, widths: [CGFloat], heights: [CGFloat], values: [[String]], mergedHeader: Bool = false, brokenRight: Bool = false) {
            let width = widths.reduce(0, +), height = heights.reduce(0, +)
            NSColor(white: 0.35, alpha: 1).setStroke()
            func line(_ a: NSPoint, _ b: NSPoint) { let path = NSBezierPath(); path.lineWidth = 1; path.move(to: a); path.line(to: b); path.stroke() }
            var vertical = x
            for column in 0...widths.count {
                if brokenRight && column == widths.count {
                    line(NSPoint(x: vertical, y: y), NSPoint(x: vertical, y: y + 70))
                    line(NSPoint(x: vertical, y: y + 110), NSPoint(x: vertical, y: y + height))
                } else { line(NSPoint(x: vertical, y: y + (mergedHeader && column > 0 && column < widths.count ? heights[0] : 0)), NSPoint(x: vertical, y: y + height)) }
                if column < widths.count { vertical += widths[column] }
            }
            var horizontal = y
            for row in 0...heights.count { line(NSPoint(x: x, y: horizontal), NSPoint(x: x + width, y: horizontal)); if row < heights.count { horizontal += heights[row] } }
            var cellY = y
            for row in 0..<heights.count {
                var cellX = x
                for column in 0..<widths.count {
                    if !(mergedHeader && row == 0 && column > 0) {
                        let cellWidth = mergedHeader && row == 0 ? width : widths[column]
                        let value = values[row][column]
                        text(value, NSRect(x: cellX + 10, y: cellY + 8, width: cellWidth - 16, height: heights[row] - 8), bold: row == 0)
                        let rect = NSRect(x: cellX, y: cellY, width: cellWidth, height: heights[row])
                        regions.append(["kind": "cell", "table": key, "row": row, "column": column, "text": value, "columnSpan": mergedHeader && row == 0 ? widths.count : 1, "rect": screenRect(fixtureWindow.convertToScreen(convert(rect, to: nil)))])
                    }
                    cellX += widths[column]
                }
                cellY += heights[row]
            }
            regions.append(["kind": brokenRight ? "ambiguous-grid" : "table", "table": key, "rowCount": heights.count, "columnCount": widths.count, "rect": screenRect(fixtureWindow.convertToScreen(convert(NSRect(x: x, y: y, width: width, height: height), to: nil)))])
        }
        table("regional", x: 24, y: 250, widths: [145, 110, 125], heights: [42, 36, 50, 38], values: [["Region", "Units", "Price"], ["North", "1204", "18.50"], ["South", "", "21.25"], ["East", "3310", "9.75"]])
        table("shipment", x: 500, y: 250, widths: [145, 220], heights: [44, 42, 54], values: [["Shipment Summary", ""], ["Batch", "S-204"], ["Priority", "High"]], mergedHeader: true)
        text("Incomplete grid below", NSRect(x: 500, y: 455, width: 370, height: 28))
        table("broken", x: 500, y: 500, widths: [175, 190], heights: [60, 60, 60], values: [["Code", "Count"], ["A-17", "42"], ["B-28", "75"]], brokenRight: true)
    }
}
func record() {
    guard window != nil else { return }
    let state: [String: Any] = ["pid": Int(getpid()), "windowNumber": window.windowNumber, "windowIds": [window.windowNumber, secondary?.windowNumber ?? 0], "window": screenRect(window.frame), "regions": regions, "source": "appkit_view_to_screen"]
    if let data = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]) { try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic) }
}
final class Delegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        let visible = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1920, height: 1080)
        window = NSWindow(contentRect: NSRect(x: visible.minX + 30, y: visible.maxY - 790, width: 900, height: 730), styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Document Layout Native Fixture"; window.contentView = Page(frame: NSRect(x: 0, y: 0, width: 900, height: 730)); window.orderFront(nil)
        secondary = NSWindow(contentRect: NSRect(x: visible.minX + 960, y: visible.maxY - 340, width: 380, height: 200), styleMask: [.titled, .closable], backing: .buffered, defer: false)
        secondary.title = "Secondary Layout Notes"; secondary.contentView?.addSubview(NSTextField(labelWithString: "SECOND WINDOW ONLY")); secondary.orderFront(nil)
        Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { _ in record() }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { record() }
    }
}
let app = NSApplication.shared
let delegate = Delegate(); app.delegate = delegate; app.setActivationPolicy(.regular); app.run()
