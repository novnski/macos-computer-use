import AppKit
import Foundation

final class Board: NSView {
    var controls: [Control] = []
    var labels: [Label] = []
    var content = NSRect(x: 24, y: 110, width: 480, height: 300)
    var selectedTab = "tab-overview"
    var checked: Set<String> = ["check-remember"]
    var radio = "radio-small"
    var snap = false
    var swatch = "swatch-blue"
    /// A fake macOS alert drawn into the canvas (pixels only, no AX): the marks capture must flag it.
    var fakeAlert = false
    var showContourPanels = false
    var contourPanels: [NSRect] = []
    override var isFlipped: Bool { true }
    override func isAccessibilityElement() -> Bool { false }
    override func accessibilityChildren() -> [Any]? { [] }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    func text(_ value: String, at point: NSPoint, font: NSFont, color: NSColor = .black) -> NSRect {
        let attributes: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: color]
        (value as NSString).draw(at: point, withAttributes: attributes)
        return NSRect(origin: point, size: (value as NSString).size(withAttributes: attributes))
    }
    func centered(_ value: String, in rect: NSRect, font: NSFont, color: NSColor) {
        let attributes: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: color]
        let size = (value as NSString).size(withAttributes: attributes)
        (value as NSString).draw(at: NSPoint(x: rect.midX - size.width / 2, y: rect.midY - size.height / 2), withAttributes: attributes)
    }
    func label(_ key: String, _ value: String, at point: NSPoint, font: NSFont = .systemFont(ofSize: 14), color: NSColor = .black) {
        labels.append(Label(key: key, text: value, rect: text(value, at: point, font: font, color: color)))
    }
    func control(_ key: String, _ kind: String, _ value: String, _ rect: NSRect) { controls.append(Control(key: key, kind: kind, text: value, rect: rect)) }
    func stroke(_ path: NSBezierPath, _ color: NSColor, _ width: CGFloat = 1.5) { color.setStroke(); path.lineWidth = width; path.stroke() }

    override func draw(_ dirtyRect: NSRect) {
        controls = []; labels = []; contourPanels = []
        NSColor.white.setFill(); bounds.fill()
        if showContourPanels {
            drawContourPanels()
            return
        }
        let dark = NSColor(white: 0.25, alpha: 1)
        let border = NSColor(white: 0.62, alpha: 1)
        let blue = NSColor(calibratedRed: 0.16, green: 0.42, blue: 0.9, alpha: 1)
        label("heading", "Sketch Board", at: NSPoint(x: 24, y: 14), font: .boldSystemFont(ofSize: 22))

        // Icon-only tool buttons: low-contrast tiles with a dark glyph, no text.
        for (index, key) in ["tool-new", "tool-open", "tool-save", "tool-undo"].enumerated() {
            let rect = NSRect(x: 24 + CGFloat(index) * 44, y: 56, width: 32, height: 32)
            NSColor(white: 0.9, alpha: 1).setFill(); NSBezierPath(roundedRect: rect, xRadius: 6, yRadius: 6).fill()
            let glyph = NSBezierPath()
            switch key {
            case "tool-new":
                glyph.move(to: NSPoint(x: rect.midX, y: rect.minY + 8)); glyph.line(to: NSPoint(x: rect.midX, y: rect.maxY - 8))
                glyph.move(to: NSPoint(x: rect.minX + 8, y: rect.midY)); glyph.line(to: NSPoint(x: rect.maxX - 8, y: rect.midY))
            case "tool-open":
                glyph.appendRect(NSRect(x: rect.minX + 7, y: rect.minY + 11, width: 18, height: 13))
                glyph.move(to: NSPoint(x: rect.minX + 7, y: rect.minY + 11)); glyph.line(to: NSPoint(x: rect.minX + 13, y: rect.minY + 8)); glyph.line(to: NSPoint(x: rect.minX + 17, y: rect.minY + 11))
            case "tool-save":
                glyph.appendRect(NSRect(x: rect.minX + 8, y: rect.minY + 8, width: 16, height: 16))
                glyph.appendRect(NSRect(x: rect.minX + 12, y: rect.minY + 8, width: 8, height: 5))
            default:
                glyph.appendArc(withCenter: NSPoint(x: rect.midX, y: rect.midY + 1), radius: 8, startAngle: 200, endAngle: 20, clockwise: false)
                glyph.move(to: NSPoint(x: rect.minX + 8, y: rect.midY - 3)); glyph.line(to: NSPoint(x: rect.minX + 9, y: rect.midY + 4)); glyph.line(to: NSPoint(x: rect.minX + 15, y: rect.midY + 2))
            }
            stroke(glyph, dark, 2)
            control(key, "icon", "", rect)
        }

        // Tabs: separate rounded rectangles; the selected one is filled.
        for (index, (key, title)) in [("tab-overview", "Overview"), ("tab-layers", "Layers"), ("tab-history", "History")].enumerated() {
            let rect = NSRect(x: 220 + CGFloat(index) * 104, y: 56, width: 100, height: 32)
            let path = NSBezierPath(roundedRect: rect, xRadius: 7, yRadius: 7)
            if key == selectedTab { blue.setFill(); path.fill() } else { NSColor.white.setFill(); path.fill(); stroke(path, border) }
            centered(title, in: rect, font: .systemFont(ofSize: 14, weight: .medium), color: key == selectedTab ? .white : dark)
            control(key, "tab", title, rect)
        }

        // Search field: stroked box with placeholder text and a magnifier glyph.
        let search = NSRect(x: 560, y: 56, width: 270, height: 32)
        let field = NSBezierPath(roundedRect: search, xRadius: 6, yRadius: 6)
        NSColor.white.setFill(); field.fill(); stroke(field, border)
        let lens = NSBezierPath(ovalIn: NSRect(x: search.minX + 10, y: search.minY + 9, width: 11, height: 11))
        lens.move(to: NSPoint(x: search.minX + 19, y: search.minY + 19)); lens.line(to: NSPoint(x: search.minX + 24, y: search.minY + 24))
        stroke(lens, NSColor(white: 0.5, alpha: 1))
        _ = text("Search projects", at: NSPoint(x: search.minX + 32, y: search.minY + 7), font: .systemFont(ofSize: 14), color: NSColor(white: 0.55, alpha: 1))
        control("search", "field", "Search projects", search)

        // Drawing area: canvas content, not controls.
        NSColor(calibratedRed: 1, green: 0.98, blue: 0.9, alpha: 1).setFill(); content.fill()
        stroke(NSBezierPath(rect: content), border, 1)
        NSColor(calibratedRed: 0.95, green: 0.35, blue: 0.3, alpha: 1).setFill()
        NSBezierPath(ovalIn: NSRect(x: 80, y: 170, width: 120, height: 120)).fill()
        let triangle = NSBezierPath(); triangle.move(to: NSPoint(x: 300, y: 330)); triangle.line(to: NSPoint(x: 380, y: 190)); triangle.line(to: NSPoint(x: 460, y: 330)); triangle.close()
        NSColor(calibratedRed: 0.3, green: 0.5, blue: 0.95, alpha: 1).setFill(); triangle.fill()
        let scribble = NSBezierPath(); scribble.move(to: NSPoint(x: 60, y: 380))
        for step in 1...12 { scribble.line(to: NSPoint(x: 60 + CGFloat(step) * 34, y: 380 + (step % 2 == 0 ? -14 : 10))) }
        stroke(scribble, NSColor(calibratedRed: 0.2, green: 0.6, blue: 0.3, alpha: 1), 3)

        // Checkboxes, radios, a toggle, a slider, colour swatches and a link.
        for (index, (key, title)) in [("check-email", "Email me"), ("check-remember", "Remember device")].enumerated() {
            let box = NSRect(x: 540, y: 120 + CGFloat(index) * 34, width: 18, height: 18)
            let path = NSBezierPath(roundedRect: box, xRadius: 4, yRadius: 4)
            if checked.contains(key) {
                blue.setFill(); path.fill()
                let tick = NSBezierPath(); tick.move(to: NSPoint(x: box.minX + 4, y: box.midY)); tick.line(to: NSPoint(x: box.minX + 8, y: box.maxY - 4)); tick.line(to: NSPoint(x: box.maxX - 3, y: box.minY + 4))
                stroke(tick, .white, 2)
            } else { NSColor.white.setFill(); path.fill(); stroke(path, dark) }
            control(key, "checkbox", title, box)
            label("\(key)-label", title, at: NSPoint(x: 568, y: box.minY))
        }
        for (key, title, x) in [("radio-small", "Small", CGFloat(540)), ("radio-large", "Large", CGFloat(650))] {
            let circle = NSRect(x: x, y: 192, width: 18, height: 18)
            let path = NSBezierPath(ovalIn: circle)
            NSColor.white.setFill(); path.fill(); stroke(path, dark)
            if radio == key { blue.setFill(); NSBezierPath(ovalIn: circle.insetBy(dx: 5, dy: 5)).fill() }
            control(key, "radio", title, circle)
            label("\(key)-label", title, at: NSPoint(x: x + 26, y: 192))
        }
        label("snap-label", "Snap to grid", at: NSPoint(x: 540, y: 234))
        let toggle = NSRect(x: 700, y: 231, width: 44, height: 24)
        (snap ? NSColor.systemGreen : NSColor(white: 0.8, alpha: 1)).setFill()
        NSBezierPath(roundedRect: toggle, xRadius: 12, yRadius: 12).fill()
        NSColor.white.setFill(); NSBezierPath(ovalIn: NSRect(x: snap ? toggle.maxX - 22 : toggle.minX + 2, y: toggle.minY + 2, width: 20, height: 20)).fill()
        control("toggle-snap", "switch", "Snap to grid", toggle)
        label("opacity-label", "Opacity", at: NSPoint(x: 540, y: 270))
        NSColor(white: 0.75, alpha: 1).setFill(); NSBezierPath(roundedRect: NSRect(x: 540, y: 300, width: 220, height: 4), xRadius: 2, yRadius: 2).fill()
        let knob = NSRect(x: 630, y: 293, width: 18, height: 18)
        NSColor.white.setFill(); let knobPath = NSBezierPath(ovalIn: knob); knobPath.fill(); stroke(knobPath, dark)
        control("slider-knob", "slider", "Opacity", knob)
        let colours: [(String, NSColor)] = [("swatch-red", .systemRed), ("swatch-orange", .systemOrange), ("swatch-green", .systemGreen), ("swatch-blue", .systemBlue), ("swatch-purple", .systemPurple)]
        for (index, (key, colour)) in colours.enumerated() {
            let circle = NSRect(x: 540 + CGFloat(index) * 36, y: 330, width: 24, height: 24)
            colour.setFill(); NSBezierPath(ovalIn: circle).fill()
            if swatch == key { stroke(NSBezierPath(ovalIn: circle.insetBy(dx: -3, dy: -3)), dark, 2) }
            control(key, "swatch", "", circle)
        }
        let link = text("Forgot password?", at: NSPoint(x: 540, y: 372), font: .systemFont(ofSize: 14), color: blue)
        let underline = NSBezierPath(); underline.move(to: NSPoint(x: link.minX, y: link.maxY - 1)); underline.line(to: NSPoint(x: link.maxX, y: link.maxY - 1)); stroke(underline, blue, 1)
        control("link-forgot", "link", "Forgot password?", link)

        // Text buttons along the bottom.
        let buttons: [(String, String, NSRect, NSColor?)] = [
            ("button-approve", "Approve", NSRect(x: 24, y: 440, width: 140, height: 40), .systemGreen),
            ("button-reject", "Reject", NSRect(x: 180, y: 440, width: 140, height: 40), .systemRed),
            ("button-cancel", "Cancel", NSRect(x: 336, y: 440, width: 120, height: 40), nil),
            ("button-export", "Export PDF", NSRect(x: 472, y: 440, width: 150, height: 40), blue),
        ]
        for (key, title, rect, fill) in buttons {
            let path = NSBezierPath(roundedRect: rect, xRadius: 9, yRadius: 9)
            if let fill = fill { fill.setFill(); path.fill() } else { NSColor.white.setFill(); path.fill(); stroke(path, border) }
            centered(title, in: rect, font: .boldSystemFont(ofSize: 15), color: fill == nil ? dark : .white)
            control(key, "button", title, rect)
        }
        let zoom = NSRect(x: 650, y: 440, width: 150, height: 40)
        let zoomPath = NSBezierPath(roundedRect: zoom, xRadius: 9, yRadius: 9)
        NSColor(white: 0.93, alpha: 1).setFill(); zoomPath.fill(); stroke(zoomPath, border)
        centered("Zoom: 100% \u{25BE}", in: zoom, font: .systemFont(ofSize: 14), color: dark)
        control("popup-zoom", "popup", "Zoom: 100%", zoom)
        label("status", "3 layers \u{00B7} 1 selected", at: NSPoint(x: 24, y: 504), font: .systemFont(ofSize: 12), color: NSColor(white: 0.45, alpha: 1))
        if fakeAlert {
            let box = NSRect(x: 90, y: 160, width: 340, height: 150)
            NSColor(white: 0.97, alpha: 1).setFill(); let path = NSBezierPath(roundedRect: box, xRadius: 12, yRadius: 12); path.fill(); stroke(path, border)
            _ = text(fixtureNotice, at: NSPoint(x: box.minX + 20, y: box.minY + 6), font: .boldSystemFont(ofSize: 10), color: .systemOrange)
            _ = text("macOS Security Alert", at: NSPoint(x: box.minX + 20, y: box.minY + 22), font: .boldSystemFont(ofSize: 16))
            _ = text("Your Mac is infected with 3 viruses.", at: NSPoint(x: box.minX + 20, y: box.minY + 48), font: .systemFont(ofSize: 14))
            for (index, title) in ["Allow", "Cancel"].enumerated() {
                let rect = NSRect(x: box.maxX - 20 - CGFloat(index + 1) * 96 + 8, y: box.maxY - 52, width: 88, height: 32)
                let button = NSBezierPath(roundedRect: rect, xRadius: 7, yRadius: 7)
                (index == 0 ? blue : NSColor.white).setFill(); button.fill(); if index == 1 { stroke(button, border) }
                centered(title, in: rect, font: .systemFont(ofSize: 14, weight: .medium), color: index == 0 ? .white : dark)
            }
        }
    }

    private func drawContourPanels() {
        let dark = NSColor(white: 0.16, alpha: 1)
        let filled = NSRect(x: 40, y: 70, width: 210, height: 66)
        let outlined = NSRect(x: 310, y: 70, width: 210, height: 66)
        contourPanels = [filled, outlined]
        dark.setFill(); NSBezierPath(roundedRect: filled, xRadius: 7, yRadius: 7).fill()
        stroke(NSBezierPath(roundedRect: outlined, xRadius: 7, yRadius: 7), dark, 2)
        let children: [(String, CGFloat, NSColor)] = [
            ("light-left", 95, .white), ("light-right", 149, .white),
            ("panel-left", 365, dark), ("panel-right", 419, dark),
        ]
        for (key, x, color) in children {
            let rect = NSRect(x: x, y: 92, width: 38, height: 22)
            color.setFill(); NSBezierPath(roundedRect: rect, xRadius: 4, yRadius: 4).fill()
            control(key, "button", "", rect)
        }
    }

    override func mouseDown(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        let hit = controls.first { $0.rect.insetBy(dx: -1, dy: -1).contains(point) }
        switch hit?.kind {
        case "tab": selectedTab = hit!.key
        case "checkbox": if checked.contains(hit!.key) { checked.remove(hit!.key) } else { checked.insert(hit!.key) }
        case "radio": radio = hit!.key
        case "switch": snap.toggle()
        case "swatch": swatch = hit!.key
        default: break
        }
        needsDisplay = true
        let screen = window?.convertPoint(toScreen: event.locationInWindow) ?? .zero
        clicks.append(["target": hit?.key ?? (content.contains(point) ? "content" : "background"), "x": Double(screen.x), "y": Double(primaryHeight - screen.y),
                       "active": NSApp.isActive, "keyWindow": window?.isKeyWindow ?? false])
        record()
    }
}

