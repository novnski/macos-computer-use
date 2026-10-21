import AppKit
import CoreGraphics
import Darwin

// VM-only native oracle. It reads display configuration and creates ordinary fixture windows;
// it never adds/reconfigures displays, synthesizes capture images, or answers permission UI.
var hypervisor: Int32 = 0
var hypervisorSize = MemoryLayout<Int32>.size
guard ProcessInfo.processInfo.environment["MACOS_COMPUTER_USE_E2E_VM"] == "1",
      sysctlbyname("kern.hv_vmm_present", &hypervisor, &hypervisorSize, nil, 0) == 0,
      hypervisor == 1 else { fputs("CaptureDisplayFixture requires the E2E VM\n", stderr); exit(2) }

func box(_ rect: CGRect) -> [String: Double] {
    ["x": rect.minX, "y": rect.minY, "width": rect.width, "height": rect.height]
}

func cgRect(_ value: [String: Double]) -> CGRect {
    CGRect(x: value["x"] ?? 0, y: value["y"] ?? 0,
           width: value["width"] ?? 0, height: value["height"] ?? 0)
}

func topLeft(_ rect: NSRect) -> CGRect {
    let primaryHeight = CGDisplayBounds(CGMainDisplayID()).height
    return CGRect(x: rect.minX, y: primaryHeight - rect.maxY, width: rect.width, height: rect.height)
}

func inventory() throws -> [String: Any] {
    var count: UInt32 = 0
    guard CGGetActiveDisplayList(0, nil, &count) == .success else {
        throw NSError(domain: "fixture.display.list", code: 1)
    }
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    guard CGGetActiveDisplayList(count, &ids, &count) == .success else {
        throw NSError(domain: "fixture.display.list", code: 2)
    }
    let displays = ids.prefix(Int(count)).sorted().map { id -> [String: Any] in
        let screen = NSScreen.screens.first {
            ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == id
        }
        // An independent AppKit conversion measures both axes rather than deriving both from
        // the product's mode-ratio algorithm or copying backingScaleFactor twice.
        let backing = screen?.convertRectToBacking(NSRect(x: 0, y: 0, width: 100, height: 80))
        var row: [String: Any] = [
            "displayId": Int(id), "frame": box(CGDisplayBounds(id)),
            "rotationDegrees": CGDisplayRotation(id), "mirrorOf": Int(CGDisplayMirrorsDisplay(id)),
            "backingScaleX": backing.map { $0.width / 100 } as Any? ?? NSNull(),
            "backingScaleY": backing.map { $0.height / 80 } as Any? ?? NSNull(),
            "mode": NSNull(),
        ]
        if let mode = CGDisplayCopyDisplayMode(id) {
            row["mode"] = ["width": mode.width, "height": mode.height,
                           "pixelWidth": mode.pixelWidth, "pixelHeight": mode.pixelHeight]
        }
        return row
    }
    return ["observedAt": ISO8601DateFormatter().string(from: Date()), "displays": displays]
}

func writeJSON(_ value: [String: Any], _ path: String) throws {
    let data = try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
    try data.write(to: URL(fileURLWithPath: path), options: .atomic)
}

if CommandLine.arguments.count == 3, CommandLine.arguments[1] == "--inventory" {
    try writeJSON(inventory(), CommandLine.arguments[2])
    exit(0)
}

guard CommandLine.arguments.count == 3 else {
    fputs("usage: CaptureDisplayFixture <state.json> <plan.json> | --inventory <inventory.json>\n", stderr)
    exit(2)
}
let statePath = CommandLine.arguments[1]
let planData = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[2]))
guard let plan = try JSONSerialization.jsonObject(with: planData) as? [[String: Any]] else { exit(2) }

struct Marker {
    let name: String
    let rect: NSRect
    let rgb: [Int]
}

final class MarkerView: NSView {
    var markers: [Marker] {
        [Marker(name: "upper-left-red", rect: NSRect(x: 16, y: bounds.height - 48, width: 48, height: 32), rgb: [255, 0, 0]),
         Marker(name: "upper-right-orange", rect: NSRect(x: bounds.width - 80, y: bounds.height - 40, width: 64, height: 24), rgb: [255, 128, 0]),
         Marker(name: "lower-left-blue", rect: NSRect(x: 16, y: 16, width: 32, height: 48), rgb: [0, 0, 255]),
         Marker(name: "lower-right-yellow", rect: NSRect(x: bounds.width - 72, y: 16, width: 56, height: 40), rgb: [255, 255, 0])]
    }
    override func draw(_ dirtyRect: NSRect) {
        NSColor(srgbRed: 0, green: 0.69, blue: 0.31, alpha: 1).setFill()
        bounds.fill(using: .copy)
        for marker in markers {
            NSColor(srgbRed: CGFloat(marker.rgb[0]) / 255, green: CGFloat(marker.rgb[1]) / 255,
                    blue: CGFloat(marker.rgb[2]) / 255, alpha: 1).setFill()
            marker.rect.fill(using: .copy)
        }
    }
}

final class FixtureWindow: NSWindow {
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
    override var canBecomeKey: Bool { false }
}

final class Delegate: NSObject, NSApplicationDelegate {
    let scenarios: [[String: Any]]
    var windows: [(String, FixtureWindow, MarkerView)] = []

    init(_ scenarios: [[String: Any]]) {
        self.scenarios = scenarios
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let primaryHeight = CGDisplayBounds(CGMainDisplayID()).height
        for scenario in scenarios {
            guard let name = scenario["name"] as? String,
                  let raw = scenario["frame"] as? [String: Double] else { exit(2) }
            let desired = cgRect(raw)
            let frame = NSRect(x: desired.minX, y: primaryHeight - desired.maxY,
                               width: desired.width, height: desired.height)
            let window = FixtureWindow(contentRect: frame, styleMask: [.titled], backing: .buffered, defer: false)
            window.title = "Native capture display \(name)"
            window.isReleasedWhenClosed = false
            // Set the full outer frame exactly; titlebar size must not change the planned bounds.
            window.setFrame(frame, display: false)
            let view = MarkerView(frame: NSRect(origin: .zero, size: window.contentLayoutRect.size))
            window.contentView = view
            window.orderFrontRegardless()
            window.displayIfNeeded()
            windows.append((name, window, view))
        }
        Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { _ in self.write() }
        write()
    }

    func write() {
        let rows = windows.map { name, window, view -> [String: Any] in
            let id = CGWindowID(window.windowNumber)
            let quartz = (CGWindowListCopyWindowInfo(.optionIncludingWindow, id) as? [[String: Any]])?.first {
                ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == id
            }
            let bounds = (quartz?[kCGWindowBounds as String] as? [String: Any])
                .flatMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) }
            return ["name": name, "windowId": Int(id),
                    "ownerPid": (quartz?[kCGWindowOwnerPID as String] as? NSNumber)?.intValue ?? -1,
                    "frame": box(bounds ?? topLeft(window.frame)),
                    "compositorReady": (quartz?[kCGWindowIsOnscreen as String] as? Bool) == true,
                    "markers": view.markers.map { marker -> [String: Any] in
                        let global = window.convertToScreen(view.convert(marker.rect, to: nil))
                        return ["name": marker.name, "frame": box(topLeft(global)), "rgb": marker.rgb]
                    }]
        }
        do {
            try writeJSON(["pid": Int(getpid()), "windows": rows, "inventory": inventory()], statePath)
        } catch {
            fputs("native fixture state write failed\n", stderr)
            exit(1)
        }
    }
}

let app = NSApplication.shared
let delegate = Delegate(plan)
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
