import AppKit
import Foundation

// OCR fixture: every string is drawn into a custom view or an image, so Accessibility exposes no
// text for it. Usage: ocr-fixture <state.json> | ocr-fixture --blocker <state.json> x y w h
// (blocker window rectangle in global top-left screen points). Neither mode ever activates itself;
// both are launched in the background. State is written as JSON with
// every drawn item's frame in global top-left screen points and every mouse click.

let arguments = Array(CommandLine.arguments.dropFirst())
let blockerMode = arguments.first == "--blocker"
let statePath = blockerMode ? arguments.dropFirst().first : arguments.first
var clicks: [[String: Any]] = []
var primaryHeight: CGFloat { NSScreen.screens.first?.frame.height ?? 0 }
func topLeft(_ rect: NSRect) -> [String: Double] {
    ["x": Double(rect.minX), "y": Double(primaryHeight - rect.maxY), "width": Double(rect.width), "height": Double(rect.height)]
}

struct Drawn { let key: String; let text: String; let rect: NSRect }

final class SecretField: NSView {
    // A secure text field as far as Accessibility is concerned, but it draws its value in plain text,
    // like a canvas app's "show password". OCR must not read it.
    override var isFlipped: Bool { true }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .textField }
    override func accessibilitySubrole() -> NSAccessibility.Subrole? { .secureTextField }
    override func accessibilityLabel() -> String? { "Fixture secret" }
    override func accessibilityValue() -> Any? { "Secret 7731 visible" }
    override func draw(_ dirtyRect: NSRect) {
        NSColor(white: 0.92, alpha: 1).setFill(); bounds.fill()
        ("Secret 7731 visible" as NSString).draw(at: NSPoint(x: 8, y: 6), withAttributes: [.font: NSFont.systemFont(ofSize: 16), .foregroundColor: NSColor.black])
    }
}

final class Canvas: NSView {
    var items: [Drawn] = []
    let approve = NSRect(x: 24, y: 560, width: 190, height: 46)
    let reject = NSRect(x: 240, y: 560, width: 190, height: 46)
    let paragraph = "Remote desktops and canvas apps draw their own pixels, so accessibility clients see no text at all."
    override var isFlipped: Bool { true }
    override func isAccessibilityElement() -> Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    func font(_ name: String, _ size: CGFloat, fallback: NSFont) -> NSFont { NSFont(name: name, size: size) ?? fallback }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.white.setFill(); bounds.fill()
        items = []
        func text(_ key: String, _ value: String, _ point: NSPoint, _ font: NSFont, color: NSColor = .black) {
            let attributes: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: color]
            let size = (value as NSString).size(withAttributes: attributes)
            (value as NSString).draw(at: point, withAttributes: attributes)
            items.append(Drawn(key: key, text: value, rect: NSRect(origin: point, size: size)))
        }
        text("title", "Quarterly Canvas Report", NSPoint(x: 24, y: 18), .boldSystemFont(ofSize: 26))
        text("invoice", "Invoice 4471-B due 2026-11-30", NSPoint(x: 24, y: 66), font("Menlo-Regular", 15, fallback: .monospacedSystemFont(ofSize: 15, weight: .regular)))
        text("pangram", "The quick brown fox jumps over the lazy dog", NSPoint(x: 24, y: 96), font("Times New Roman", 18, fallback: .systemFont(ofSize: 18)))
        text("fineprint", "Fine print at eleven points", NSPoint(x: 24, y: 130), .systemFont(ofSize: 11))
        text("italic", "Serif Italic Sample 42", NSPoint(x: 24, y: 152), font("Georgia-Italic", 20, fallback: .systemFont(ofSize: 20)))
        // A table drawn as a grid: header plus three rows.
        let table = [["Region", "Units", "Price"], ["North", "1204", "18.50"], ["South", "877", "21.25"], ["East", "3310", "9.75"]]
        let origin = NSPoint(x: 24, y: 200)
        NSColor(white: 0.55, alpha: 1).setStroke()
        for row in 0...table.count {
            let line = NSBezierPath(); line.move(to: NSPoint(x: origin.x, y: origin.y + CGFloat(row) * 34)); line.line(to: NSPoint(x: origin.x + 390, y: origin.y + CGFloat(row) * 34)); line.stroke()
        }
        for column in 0...3 {
            let line = NSBezierPath(); line.move(to: NSPoint(x: origin.x + CGFloat(column) * 130, y: origin.y)); line.line(to: NSPoint(x: origin.x + CGFloat(column) * 130, y: origin.y + CGFloat(table.count) * 34)); line.stroke()
        }
        for (row, cells) in table.enumerated() {
            for (column, value) in cells.enumerated() {
                text("cell-\(row)-\(column)", value, NSPoint(x: origin.x + CGFloat(column) * 130 + 10, y: origin.y + CGFloat(row) * 34 + 7), row == 0 ? .boldSystemFont(ofSize: 15) : .systemFont(ofSize: 15))
            }
        }
        text("bullet-1", "\u{2022} Ship the canvas build", NSPoint(x: 470, y: 206), .systemFont(ofSize: 16))
        text("bullet-2", "\u{2022} Verify OCR targets", NSPoint(x: 470, y: 236), .systemFont(ofSize: 16))
        let paragraphRect = NSRect(x: 24, y: 362, width: 400, height: 70)
        let paragraphAttributes: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 15), .foregroundColor: NSColor.black]
        (paragraph as NSString).draw(with: paragraphRect, options: [.usesLineFragmentOrigin], attributes: paragraphAttributes)
        let used = (paragraph as NSString).boundingRect(with: paragraphRect.size, options: [.usesLineFragmentOrigin], attributes: paragraphAttributes)
        items.append(Drawn(key: "paragraph", text: paragraph, rect: NSRect(origin: paragraphRect.origin, size: used.size)))
        for (key, rect, title, color) in [("approve", approve, "Approve Order", NSColor.systemGreen), ("reject", reject, "Reject Order", NSColor.systemRed)] {
            color.setFill(); NSBezierPath(roundedRect: rect, xRadius: 10, yRadius: 10).fill()
            let attributes: [NSAttributedString.Key: Any] = [.font: NSFont.boldSystemFont(ofSize: 17), .foregroundColor: NSColor.white]
            let size = (title as NSString).size(withAttributes: attributes)
            let point = NSPoint(x: rect.midX - size.width / 2, y: rect.midY - size.height / 2)
            (title as NSString).draw(at: point, withAttributes: attributes)
            items.append(Drawn(key: key, text: title, rect: rect))
            items.append(Drawn(key: "\(key)-label", text: title, rect: NSRect(origin: point, size: size)))
        }
    }
    override func mouseDown(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        let target = approve.contains(point) ? "approve" : reject.contains(point) ? "reject" : "canvas"
        let screen = window?.convertPoint(toScreen: event.locationInWindow) ?? .zero
        clicks.append(["target": target, "x": Double(screen.x), "y": Double(primaryHeight - screen.y), "viewX": Double(point.x), "viewY": Double(point.y),
                       "active": NSApp.isActive, "keyWindow": window?.isKeyWindow ?? false, "modifierFlags": event.modifierFlags.rawValue])
        record()
    }
}

func textImage() -> NSImage {
    NSImage(size: NSSize(width: 420, height: 70), flipped: false) { rect in
        NSColor(calibratedRed: 0.86, green: 0.93, blue: 1, alpha: 1).setFill(); rect.fill()
        ("IMAGE TEXT 9081 Lighthouse" as NSString).draw(at: NSPoint(x: 16, y: 20), withAttributes: [.font: NSFont.boldSystemFont(ofSize: 24), .foregroundColor: NSColor(calibratedRed: 0.05, green: 0.1, blue: 0.35, alpha: 1)])
        return true
    }
}

final class BlockerView: NSView {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func draw(_ dirtyRect: NSRect) { NSColor(calibratedRed: 1, green: 0.95, blue: 0.7, alpha: 1).setFill(); bounds.fill() }
    override func mouseDown(with event: NSEvent) { clicks.append(["target": "blocker"]); record() }
}

var window: NSWindow!
let canvas = Canvas(frame: NSRect(x: 0, y: 0, width: 820, height: 640))
var previous = ""

func record() {
    guard let statePath = statePath else { return }
    if let text = try? String(contentsOfFile: statePath + ".cmd", encoding: .utf8), !text.isEmpty {
        try? FileManager.default.removeItem(atPath: statePath + ".cmd")
        for line in text.split(separator: "\n") {
            let parts = line.split(separator: " ").map(String.init)
            switch parts.first {
            case "move":
                // Global top-left x/y for the window's top-left corner.
                if parts.count == 3, let x = Double(parts[1]), let y = Double(parts[2]) { window.setFrameTopLeftPoint(NSPoint(x: x, y: primaryHeight - y)) }
            default: break
            }
        }
    }
    var state: [String: Any] = ["pid": Int(getpid()), "mode": blockerMode ? "blocker" : "fixture", "frontmost": NSApp.isActive, "clicks": clicks,
                                "window": topLeft(window.frame), "screens": NSScreen.screens.map { ["frame": topLeft($0.frame), "scale": Double($0.backingScaleFactor)] },
                                "windowScale": Double(window.backingScaleFactor)]
    if !blockerMode {
        state["items"] = canvas.items.map { item -> [String: Any] in
            ["key": item.key, "text": item.text, "rect": topLeft(window.convertToScreen(canvas.convert(item.rect, to: nil)))]
        }
        state["secret"] = "Secret 7731 visible"
        state["secureControls"] = canvas.subviews.filter { $0 is SecretField }.map { view in
            topLeft(window.convertToScreen(view.convert(view.bounds, to: nil)))
        }
    }
    if let bytes = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]), let text = String(data: bytes, encoding: .utf8), text != previous {
        try? bytes.write(to: URL(fileURLWithPath: statePath), options: .atomic)
        previous = text
    }
}

final class Delegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        if blockerMode {
            let numbers = arguments.dropFirst(2).compactMap { Double($0) }
            let rect = numbers.count == 4 ? NSRect(x: numbers[0], y: primaryHeight - numbers[1] - numbers[3], width: numbers[2], height: numbers[3]) : NSRect(x: 200, y: 200, width: 300, height: 200)
            window = NSWindow(contentRect: rect, styleMask: [.borderless], backing: .buffered, defer: false)
            window.contentView = BlockerView(frame: NSRect(origin: .zero, size: rect.size))
            window.title = "OCR Blocker"
            // Never activated: it only overlaps the fixture's button on screen (launched with open -g).
            window.orderFrontRegardless()
        } else {
            // Stay off the screen the user is working on: with several screens, open on one that
            // does not contain the pointer.
            let mouse = NSEvent.mouseLocation
            let screen = NSScreen.screens.count > 1
                ? NSScreen.screens.first { !NSMouseInRect(mouse, $0.frame, false) } ?? NSScreen.screens[0]
                : NSScreen.screens[0]
            let visible = screen.visibleFrame
            window = NSWindow(contentRect: NSRect(x: visible.minX + 40, y: visible.maxY - 40 - 640 - 28, width: 820, height: 640), styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
            window.title = "OCR Canvas Fixture"
            window.contentView = canvas
            let image = NSImageView(frame: NSRect(x: 24, y: 452, width: 420, height: 70))
            image.image = textImage()
            image.imageScaling = .scaleNone
            canvas.addSubview(image)
            canvas.addSubview(SecretField(frame: NSRect(x: 470, y: 568, width: 300, height: 30)))
            window.orderFront(nil)
        }
        let menu = NSMenu(); let item = NSMenuItem(); let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Quit", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        item.submenu = appMenu; menu.addItem(item); NSApp.mainMenu = menu
        Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { _ in record() }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { record() }
    }
}

let app = NSApplication.shared
let delegate = Delegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
