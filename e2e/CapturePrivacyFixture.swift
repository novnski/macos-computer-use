import AppKit
import CoreGraphics

// Capture-privacy E2E fixture (e2e/capture-privacy.ts): one binary in several bundles; the bundle
// ID's last component is the role. Every window is a solid colour, so a display capture shows at a
// glance which windows were drawn:
// - capture-granted: green, with a plain text field and a secure text field holding a value.
// - capture-denied (a finance-category bundle that consent denies): magenta, over the right part of
//   the granted window.
// - capture-sensitive (on the test never-capture list): blue, over the granted window's lower left.
// Arguments: <state path> [<granted state path> to place the window relative to the granted one].
// --sheet: also attach a sheet (its own window, not an AX window) holding a plain and a secure field;
// its window number and field frames are reported as `sheet` in the state file.
// Windows are ordered front without activating anything.
let role = Bundle.main.bundleIdentifier?.split(separator: ".").last.map(String.init) ?? "capture-granted"
let positional = CommandLine.arguments.dropFirst().filter { !$0.hasPrefix("-") }
let statePath = positional.first ?? ""
if statePath.isEmpty { exit(2) }
let anchorPath = positional.dropFirst().first
let captureRaceDomain = CommandLine.arguments.first { $0.hasPrefix("--never-capture-domain=") }
    .map { String($0.dropFirst("--never-capture-domain=".count)) }
let captureRaceArm = CommandLine.arguments.first { $0.hasPrefix("--never-capture-arm=") }
    .map { String($0.dropFirst("--never-capture-arm=".count)) }
let captureGeometryArm = CommandLine.arguments.first { $0.hasPrefix("--capture-geometry-arm=") }
    .map { String($0.dropFirst("--capture-geometry-arm=".count)) }
var captureReportedFrame: NSRect?
var captureGeometryReads = 0

func compositorWidth(_ windowID: CGWindowID) -> Double? {
    let rows = CGWindowListCopyWindowInfo(.optionIncludingWindow, windowID) as? [[String: Any]]
    let row = rows?.first {
        ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == windowID
    }
    let bounds = row?[kCGWindowBounds as String] as? [String: Any]
    return (bounds?["Width"] as? NSNumber)?.doubleValue
}

func waitForCompositorWidth(_ windowID: CGWindowID, _ expected: Double) -> Bool {
    let deadline = ProcessInfo.processInfo.systemUptime + 0.5
    while ProcessInfo.processInfo.systemUptime < deadline {
        if compositorWidth(windowID).map({ abs($0 - expected) <= 2 }) == true { return true }
        usleep(1_000)
    }
    return false
}

final class ColorView: NSView {
    var color = NSColor.white
    var didChangeCapturePreference = false
    override func accessibilityChildren() -> [Any]? {
        // A real preference change after the engine's initial exclusion check, during its
        // first native privacy scan. No timer or artificial AX delay controls this race.
        if !didChangeCapturePreference, let domain = captureRaceDomain, let arm = captureRaceArm,
           FileManager.default.fileExists(atPath: arm), let bundle = Bundle.main.bundleIdentifier {
            didChangeCapturePreference = true
            CFPreferencesSetAppValue("ConsentApps" as CFString,
                                     [bundle: ["neverCapture": true]] as CFDictionary,
                                     domain as CFString)
            let saved = CFPreferencesAppSynchronize(domain as CFString)
            try? Data(saved ? "saved".utf8 : "failed".utf8)
                .write(to: URL(fileURLWithPath: arm + ".changed"), options: .atomic)
        }
        return super.accessibilityChildren()
    }
    override func draw(_ dirtyRect: NSRect) {
        color.setFill(); bounds.fill(using: .copy)
        if role == "capture-granted" {
            // Asymmetric native pixels establish upright top-left image geometry independently
            // of the redaction fill itself. View coordinates here have a bottom-left origin.
            NSColor(srgbRed: 1, green: 0, blue: 0, alpha: 1).setFill()
            NSRect(x: 250, y: 320, width: 60, height: 40).fill()
            // Orange stays distinct from capture-privacy's blue never-capture sentinel.
            NSColor(srgbRed: 1, green: 0.5, blue: 0, alpha: 1).setFill()
            NSRect(x: 250, y: 20, width: 60, height: 40).fill()
        }
    }
}

final class CaptureWindow: NSWindow {
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect {
        if CommandLine.arguments.contains("--offscreen-window") { return frameRect }
        return super.constrainFrameRect(frameRect, to: screen)
    }
    override func accessibilityFrame() -> NSRect {
        if let arm = captureGeometryArm, FileManager.default.fileExists(atPath: arm) {
            captureGeometryReads += 1
            let reported = captureReportedFrame ?? super.accessibilityFrame()
            captureReportedFrame = reported
            if captureGeometryReads == 6 {
                var wider = frame
                wider.size.width += 120
                setFrame(wider, display: true)
                displayIfNeeded()
                let id = CGWindowID(windowNumber)
                let expectedWidth = wider.width
                DispatchQueue.global().async {
                    let resized = waitForCompositorWidth(id, expectedWidth)
                    try? Data((resized ? "resized" : "resize-not-visible").utf8)
                        .write(to: URL(fileURLWithPath: arm + ".resized"), options: .atomic)
                }
            }
            return reported
        }
        // Deliberately block this native attribute, like RustSlowReadFixture's child read.
        // A timeout set on the app AX object does not bound this separate window object.
        if CommandLine.arguments.contains("--slow-window-frame") { usleep(750_000) }
        return super.accessibilityFrame()
    }
}

final class Delegate: NSObject, NSApplicationDelegate {
    var window: NSWindow!
    var overlappingWindow: NSWindow?
    let plain = NSTextField(string: "visible-text-4417")
    let secret = NSSecureTextField(string: "hunter2-secret")
    var sheetWindow: NSWindow?
    let sheetPlain = NSTextField(string: "sheet-text-5521")
    let sheetSecret = NSSecureTextField(string: "sheet-secret-9907")

    func applicationDidFinishLaunching(_ notification: Notification) {
        var frame: NSRect
        if let anchorPath = anchorPath, let data = FileManager.default.contents(atPath: anchorPath),
           let state = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let box = state["frame"] as? [Double], box.count == 4 {
            let granted = NSRect(x: box[0], y: box[1], width: box[2], height: box[3])
            frame = role == "capture-denied"
                ? NSRect(x: granted.minX + granted.width * 0.6, y: granted.minY + granted.height * 0.3, width: 320, height: 240)
                : NSRect(x: granted.minX - 140, y: granted.minY - 90, width: 260, height: 180)
        } else {
            // Away from the user's pointer, like the other fixtures.
            let mouse = NSEvent.mouseLocation
            let screen = NSScreen.screens.first { !NSMouseInRect(mouse, $0.frame, false) } ?? NSScreen.main ?? NSScreen.screens[0]
            let area = screen.visibleFrame
            frame = NSRect(x: area.minX + 220, y: area.minY + 180, width: 560, height: 380)
        }
        if CommandLine.arguments.contains("--offscreen-window") {
            let leftmost = NSScreen.screens.min { $0.frame.minX < $1.frame.minX }!
            frame.origin.x = leftmost.frame.minX - frame.width / 2
            frame.origin.y = leftmost.visibleFrame.minY + 180
        }
        window = CaptureWindow(contentRect: frame, styleMask: [.titled], backing: .buffered, defer: false)
        window.title = "Capture \(role)"
        window.isReleasedWhenClosed = false
        if CommandLine.arguments.contains("--translucent-window") {
            // Window opacity keeps the fixture in the ordinary CoreGraphics on-screen list while
            // still making ScreenCaptureKit return premultiplied half-alpha native pixels.
            window.alphaValue = 0.5
        }
        let content = ColorView(frame: NSRect(origin: .zero, size: frame.size))
        switch role {
        case "capture-denied": content.color = NSColor(srgbRed: 1, green: 0, blue: 1, alpha: 1)
        case "capture-sensitive": content.color = NSColor(srgbRed: 0.1, green: 0.2, blue: 0.95, alpha: 1)
        default: content.color = NSColor(srgbRed: 0, green: 0.69, blue: 0.31, alpha: 1)
        }
        window.contentView = content
        if role == "capture-granted" {
            for (field, y, id) in [(plain as NSTextField, 280.0, "privacy-plain"), (secret as NSTextField, 200.0, "privacy-secret")] {
                field.frame = NSRect(x: 30, y: y, width: 320, height: 32)
                field.font = .systemFont(ofSize: 20)
                field.setAccessibilityIdentifier(id)
                content.addSubview(field)
            }
            let label = NSTextField(labelWithString: "Capture privacy fixture")
            label.font = .systemFont(ofSize: 22, weight: .semibold)
            label.textColor = .white
            label.frame = NSRect(x: 30, y: 100, width: 400, height: 32)
            content.addSubview(label)
        }
        window.orderFrontRegardless()
        if CommandLine.arguments.contains("--sheet") {
            let size = NSSize(width: 380, height: 180)
            let sheet = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.titled], backing: .buffered, defer: false)
            sheet.isReleasedWhenClosed = false
            let view = ColorView(frame: NSRect(origin: .zero, size: size))
            view.color = NSColor(srgbRed: 0, green: 0.69, blue: 0.31, alpha: 1)
            for (field, y, id) in [(sheetPlain as NSTextField, 110.0, "sheet-plain"), (sheetSecret as NSTextField, 40.0, "sheet-secret")] {
                field.frame = NSRect(x: 30, y: y, width: 300, height: 32)
                field.font = .systemFont(ofSize: 20)
                field.setAccessibilityIdentifier(id)
                view.addSubview(field)
            }
            sheet.contentView = view
            window.beginSheet(sheet, completionHandler: nil)
            sheetWindow = sheet
        }
        if CommandLine.arguments.contains("--ambiguous-overlap") {
            // Both windows are owned by this app and have identical Quartz bounds, but only
            // the first is exposed through AXWindows. Neither explicit ID can safely use its
            // privacy scan as authority for pixels without an injective ownership mapping.
            let sibling = NSWindow(contentRect: frame, styleMask: [.titled], backing: .buffered, defer: false)
            sibling.title = "Unscanned overlapping sibling"
            sibling.isReleasedWhenClosed = false
            sibling.contentView = ColorView(frame: NSRect(origin: .zero, size: frame.size))
            sibling.setFrame(window.frame, display: false)
            sibling.orderFrontRegardless()
            overlappingWindow = sibling
            NSApp.setAccessibilityWindows([window!])
        }
        Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { _ in self.write() }
        write()
    }
    func write() {
        let frame = window.frame
        let compositorRows = CGWindowListCopyWindowInfo(.optionIncludingWindow, CGWindowID(window.windowNumber)) as? [[String: Any]]
        let compositorRow = compositorRows?.first {
            ($0[kCGWindowNumber as String] as? NSNumber)?.intValue == window.windowNumber
        }
        let compositorReady = (compositorRow?[kCGWindowIsOnscreen as String] as? Bool) == true
        let compositor: [String: Any] = [
            "ownerPid": (compositorRow?[kCGWindowOwnerPID as String] as? NSNumber)?.intValue ?? -1,
            "layer": (compositorRow?[kCGWindowLayer as String] as? NSNumber)?.intValue ?? -1,
            "windowNumber": (compositorRow?[kCGWindowNumber as String] as? NSNumber)?.intValue ?? -1,
            "bounds": compositorRow?[kCGWindowBounds as String] as? [String: Any] ?? [:],
        ]
        // Independent test oracle: view/window conversion, never AX reads or capture metadata.
        // AppKit global coordinates are bottom-left; Quartz capture coordinates are top-left.
        func globalBox(_ rect: NSRect) -> [String: Double] {
            let primaryHeight = CGDisplayBounds(CGMainDisplayID()).height
            return ["x": rect.minX, "y": primaryHeight - rect.maxY,
                    "width": rect.width, "height": rect.height]
        }
        let secureControls: [[String: Any]] = role == "capture-granted" ? [
            ["identifier": "privacy-secret",
             "frame": globalBox(window.convertToScreen(secret.convert(secret.bounds, to: nil)))]
        ] : []
        let privacyGeometry: [String: Any] = [
            "source": "appkit_view_to_screen", "coordinateSpace": "quartz_global_points",
            "windowFrame": globalBox(window.frame), "secureControls": secureControls,
        ]
        var sheetState: [String: Any] = [:]
        if let sheet = sheetWindow, sheet.isVisible {
            sheetState = ["windowNumber": sheet.windowNumber, "frame": globalBox(sheet.frame),
                          "plain": globalBox(sheet.convertToScreen(sheetPlain.convert(sheetPlain.bounds, to: nil))),
                          "secret": globalBox(sheet.convertToScreen(sheetSecret.convert(sheetSecret.bounds, to: nil)))]
        }
        let state: [String: Any] = ["pid": Int(getpid()), "role": role, "windowNumber": window.windowNumber,
                                    "sheet": sheetState,
                                    "frame": [frame.minX, frame.minY, frame.width, frame.height], "plain": plain.stringValue,
                                    "privacyGeometry": privacyGeometry,
                                    "overlappingWindowNumber": overlappingWindow?.windowNumber ?? 0,
                                    "accessibleWindowCount": overlappingWindow != nil ? (NSApp.accessibilityWindows()?.count ?? 0) : 0,
                                    "compositorReady": compositorReady, "compositor": compositor]
        if let data = try? JSONSerialization.data(withJSONObject: state) { try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic) }
    }
}

let app = NSApplication.shared
let delegate = Delegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
