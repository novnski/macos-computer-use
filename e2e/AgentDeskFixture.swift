// Agent Desk E2E fixture. One binary, three roles:
//   bundle id ...fixture.agent-desk            window fixture ("window <delayMs>" opens a window later)
//   bundle id ...fixture.agent-desk.activator  activator ("activate <delayMs>" calls NSApp.activate)
//   --probe | --png-stats <file> <r> <g> <b>   read-only CLI probes for the E2E (no UI, no permissions)
//   --warp <x> <y>                             places the hardware pointer (guest-only pointer probe)
// The app writes <bundle dir>/<bundle id>.state.json and reads commands from <state>.cmd.
import AppKit
import CoreGraphics

func emit(_ value: Any) {
    let data = (try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])) ?? Data("{}".utf8)
    FileHandle.standardOutput.write(data + Data([10]))
}
func rectJSON(_ rect: CGRect) -> [String: Double] { ["x": rect.minX, "y": rect.minY, "width": rect.width, "height": rect.height] }

if CommandLine.arguments.count > 1, CommandLine.arguments[1] == "--probe" {
    var count: UInt32 = 0
    CGGetOnlineDisplayList(0, nil, &count)
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    CGGetOnlineDisplayList(count, &ids, &count)
    let displays = ids.prefix(Int(count)).map { id -> [String: Any] in
        ["id": Int(id), "bounds": rectJSON(CGDisplayBounds(id)), "vendor": Int(CGDisplayVendorNumber(id)), "model": Int(CGDisplayModelNumber(id)),
         "serial": Int(CGDisplaySerialNumber(id)), "main": CGDisplayIsMain(id) != 0]
    }
    let windows = (CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] ?? []).map { row -> [String: Any] in
        let bounds = (row[kCGWindowBounds as String] as? [String: Any]).flatMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) } ?? .zero
        return ["id": row[kCGWindowNumber as String] as? Int ?? 0, "pid": row[kCGWindowOwnerPID as String] as? Int ?? 0,
                "owner": row[kCGWindowOwnerName as String] as? String ?? "", "layer": row[kCGWindowLayer as String] as? Int ?? 0,
                "bounds": rectJSON(bounds), "onscreen": row[kCGWindowIsOnscreen as String] as? Bool ?? false]
    }
    let pointer = CGEvent(source: nil)?.location ?? .zero
    // A short-lived process can get nil from NSWorkspace (seen on macOS 26); LaunchServices'
    // own front-app record (what lsappinfo prints) is the fallback.
    func lsFrontPid() -> pid_t? {
        func run(_ arguments: [String]) -> String {
            let process = Process(), pipe = Pipe()
            process.executableURL = URL(fileURLWithPath: "/usr/bin/lsappinfo")
            process.arguments = arguments
            process.standardOutput = pipe
            guard (try? process.run()) != nil else { return "" }
            process.waitUntilExit()
            return String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        }
        // macOS 14 prints ASN:0x0-2d02d:, which `lsappinfo info` only accepts as ASN:0x0-0x2d02d:.
        var asn = run(["front"]).trimmingCharacters(in: .whitespacesAndNewlines)
        if let match = asn.range(of: #"^ASN:0x[0-9a-f]+-(?!0x)"#, options: [.regularExpression, .caseInsensitive]) {
            asn = String(asn[..<match.upperBound]) + "0x" + asn[match.upperBound...]
        }
        return run(["info", "-only", "pid", asn]).split(separator: "=").last.flatMap { pid_t($0.trimmingCharacters(in: .whitespacesAndNewlines)) }
    }
    let front = NSWorkspace.shared.frontmostApplication ?? lsFrontPid().flatMap { NSRunningApplication(processIdentifier: $0) }
    // The owner of the frontmost normal window on screen (front to back): the window server's front
    // app once an activation really went through. NSWorkspace and lsappinfo can already name an app
    // whose activation left the keyboard focus and windows with the previous one (smoke-1 on
    // 6f91869: System Information by lsappinfo, Safari by System Events; FrontApp.swift).
    let onScreen = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    let frontWindow = onScreen.first { row in
        let bounds = (row[kCGWindowBounds as String] as? [String: Any]).flatMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) } ?? .zero
        return (row[kCGWindowLayer as String] as? Int) == 0 && (row[kCGWindowAlpha as String] as? Double ?? 1) > 0.01 && bounds.width > 1 && bounds.height > 1
    }
    emit(["displays": displays, "windows": windows, "pointer": ["x": pointer.x, "y": pointer.y],
          "frontmost": ["pid": Int(front?.processIdentifier ?? 0), "bundleId": front?.bundleIdentifier ?? "", "name": front?.localizedName ?? ""],
          "frontWindowOwner": frontWindow?[kCGWindowOwnerPID as String] as? Int ?? 0])
    exit(0)
}
// Moves the pointer without posting an input event (no click, no HID activity), then reads it back.
if CommandLine.arguments.count > 3, CommandLine.arguments[1] == "--warp",
   let x = Double(CommandLine.arguments[2]), let y = Double(CommandLine.arguments[3]) {
    let status = CGWarpMouseCursorPosition(CGPoint(x: x, y: y))
    usleep(50_000)
    let now = CGEvent(source: nil)?.location ?? CGPoint(x: -1, y: -1)
    emit(["status": Int(status.rawValue), "pointer": ["x": now.x, "y": now.y]])
    exit(0)
}
if CommandLine.arguments.count > 5, CommandLine.arguments[1] == "--png-stats" {
    guard let image = NSImage(contentsOfFile: CommandLine.arguments[2]), let tiff = image.tiffRepresentation,
          let bitmap = NSBitmapImageRep(data: tiff) else { emit(["error": "unreadable"]); exit(1) }
    let want = CommandLine.arguments[3...5].map { Double($0) ?? 0 }
    var near = 0, total = 0
    var sum = [0.0, 0.0, 0.0]
    for y in stride(from: 0, to: bitmap.pixelsHigh, by: 2) {
        for x in stride(from: 0, to: bitmap.pixelsWide, by: 2) {
            guard let color = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.sRGB) else { continue }
            let rgb = [color.redComponent * 255, color.greenComponent * 255, color.blueComponent * 255]
            for index in 0..<3 { sum[index] += rgb[index] }
            total += 1
            if zip(rgb, want).allSatisfy({ abs($0 - $1) <= 40 }) { near += 1 }
        }
    }
    emit(["width": bitmap.pixelsWide, "height": bitmap.pixelsHigh, "fractionNear": total > 0 ? Double(near) / Double(total) : 0,
          "mean": sum.map { total > 0 ? $0 / Double(total) : 0 }])
    exit(0)
}

final class Fixture: NSObject, NSApplicationDelegate {
    let bundleId = Bundle.main.bundleIdentifier ?? "fixture"
    lazy var activator = bundleId.hasSuffix(".activator")
    lazy var statePath = Bundle.main.bundleURL.deletingLastPathComponent().appendingPathComponent("\(bundleId).state.json").path
    var windows: [NSWindow] = []
    var timeline: [[String: Any]] = []
    var lastSample: [Int: String] = [:]
    var activations: [Double] = []
    var activationAttempts: [[String: Any]] = []
    var activationsBefore = 0
    var resignations: [Double] = []
    var commands: [[String: Any]] = []
    /// Each window's frame as AppKit placed it, before any other process could move it.
    var created: [[String: Any]] = []
    var ticks = 0
    let started = Date()
    let label = NSTextField(labelWithString: "0")
    var fill: NSColor { activator ? NSColor(srgbRed: 0.60, green: 0.20, blue: 0.65, alpha: 1) : NSColor(srgbRed: 0.10, green: 0.55, blue: 0.30, alpha: 1) }

    func applicationDidFinishLaunching(_ notification: Notification) {
        try? FileManager.default.removeItem(atPath: statePath + ".cmd")
        let visible = NSScreen.screens.first?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let offset: CGFloat = activator ? 90 : 0
        let window = makeWindow(title: activator ? "Agent Desk Activator" : "Agent Desk Fixture",
            frame: NSRect(x: visible.minX + 160 + offset, y: visible.maxY - 160 - offset - 320, width: 480, height: 320))
        label.font = .monospacedDigitSystemFont(ofSize: 48, weight: .bold)
        label.textColor = .white
        label.frame = NSRect(x: 24, y: 24, width: 300, height: 64)
        window.contentView?.addSubview(label)
        // "Count" is a harmless background AX action; "Activate Later" makes the app take focus
        // shortly after the agent pressed it, like an "Open in app" button.
        for (index, title) in ["Count", "Activate Later"].enumerated() {
            let button = NSButton(title: title, target: self, action: #selector(pressed(_:)))
            button.frame = NSRect(x: 24 + CGFloat(index) * 150, y: 120, width: 140, height: 32)
            window.contentView?.addSubview(button)
        }
        NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in self?.activations.append(self?.now ?? 0) }
        NotificationCenter.default.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: .main) { [weak self] _ in self?.resignations.append(self?.now ?? 0) }
        let timer = Timer(timeInterval: 0.05, repeats: true) { [weak self] _ in self?.tick() }
        RunLoop.main.add(timer, forMode: .common)
    }
    var now: Double { Date().timeIntervalSince(started) * 1000 }
    var clicks = 0
    @objc func pressed(_ sender: NSButton) {
        commands.append(["pressed": sender.title, "at": now])
        if sender.title == "Count" { clicks += 1; return }
        activationsBefore = activations.count
        let fire = Timer(timeInterval: 0.3, repeats: false) { [weak self] _ in self?.activateSelf(0) }
        RunLoop.main.add(fire, forMode: .common)
    }
    func makeWindow(title: String, frame: NSRect) -> NSWindow {
        let window = NSWindow(contentRect: frame, styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        window.title = title
        window.isReleasedWhenClosed = false
        let content = NSView(frame: NSRect(origin: .zero, size: frame.size))
        content.wantsLayer = true
        content.layer?.backgroundColor = fill.cgColor
        window.contentView = content
        window.orderFront(nil)
        windows.append(window)
        let primaryTop = NSScreen.screens.first?.frame.maxY ?? 0
        let placed = window.frame
        created.append(["number": window.windowNumber, "t": now,
                        "frame": rectJSON(CGRect(x: placed.minX, y: primaryTop - placed.maxY, width: placed.width, height: placed.height))])
        return window
    }
    /// A label that changes every 50 ms makes a paired screenshot refuse with observation_changed.
    var labelFrozen = false
    func tick() {
        ticks += 1
        if !labelFrozen { label.stringValue = String(ticks) }
        runCommands()
        let primaryTop = NSScreen.screens.first?.frame.maxY ?? 0
        var rows: [[String: Any]] = []
        for window in windows where window.isVisible {
            let frame = window.frame
            let cg = CGRect(x: frame.minX, y: primaryTop - frame.maxY, width: frame.width, height: frame.height)
            let screen = (window.screen?.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.intValue ?? 0
            let row: [String: Any] = ["number": window.windowNumber, "title": window.title, "frame": rectJSON(cg), "screen": screen,
                                      "occlusionVisible": window.occlusionState.contains(.visible)]
            rows.append(row)
            let key = "\(screen)|\(Int(cg.minX)),\(Int(cg.minY)),\(Int(cg.width)),\(Int(cg.height))"
            if lastSample[window.windowNumber] != key {
                lastSample[window.windowNumber] = key
                timeline.append(row.merging(["t": now]) { _, new in new })
            }
        }
        let state: [String: Any] = ["pid": Int(getpid()), "bundleId": bundleId, "role": activator ? "activator" : "windows", "active": NSApp.isActive,
            "activations": activations, "activationAttempts": activationAttempts, "resignations": resignations, "windows": rows, "timeline": timeline, "created": created, "ticks": ticks, "commands": commands, "now": now, "clicks": clicks]
        if let data = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]) { try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic) }
    }
    func runCommands() {
        guard let text = try? String(contentsOfFile: statePath + ".cmd", encoding: .utf8), !text.isEmpty else { return }
        try? FileManager.default.removeItem(atPath: statePath + ".cmd")
        for line in text.split(separator: "\n") {
            let parts = line.split(separator: " ").map(String.init)
            guard let name = parts.first else { continue }
            let delay = Double(parts.count > 1 ? parts[1] : "0") ?? 0
            commands.append(["command": name, "delayMs": delay, "receivedAt": now])
            let fire = Timer(timeInterval: delay / 1000, repeats: false) { [weak self] _ in self?.perform(name) }
            RunLoop.main.add(fire, forMode: .common)
        }
    }
    func perform(_ name: String) {
        commands.append(["performed": name, "at": now])
        switch name {
        case "window":
            let visible = NSScreen.screens.first?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
            _ = makeWindow(title: "Agent Desk Escape \(windows.count)", frame: NSRect(x: visible.minX + 260, y: visible.maxY - 260 - 240, width: 360, height: 240))
        case "activate":
            activationsBefore = activations.count
            activateSelf(0)
        case "freeze-label": labelFrozen = true
        case "thaw-label": labelFrozen = false
        case "quit":
            NSApp.terminate(nil)
        default: break
        }
    }
}

/// Self-activation the way misbehaving apps do it, strongest last: macOS 14+ may ignore the
/// public requests of a background app it does not consider related to the active one.
extension Fixture {
    func activateSelf(_ step: Int) {
        // Stop at the first request macOS honours, even if something reverted it since.
        guard !NSApp.isActive, activations.count == activationsBefore else { return }
        switch step {
        case 0:
            attempt("NSApp.activate(ignoringOtherApps:)")
            NSApp.activate(ignoringOtherApps: true)
        case 1:
            attempt("NSWorkspace.openApplication(activates)")
            let configuration = NSWorkspace.OpenConfiguration()
            configuration.activates = true
            NSWorkspace.shared.openApplication(at: Bundle.main.bundleURL, configuration: configuration)
        case 2:
            // Private SkyLight call used by window managers (yabai); test fixture only.
            attempt("_SLPSSetFrontProcessWithOptions")
            typealias ProcessFor = @convention(c) (pid_t, UnsafeMutablePointer<ProcessSerialNumber>) -> OSStatus
            typealias SetFront = @convention(c) (UnsafeMutablePointer<ProcessSerialNumber>, UInt32, UInt32) -> Int32
            guard let handle = dlopen(nil, RTLD_LAZY), let lookup = dlsym(handle, "GetProcessForPID"),
                  let front = dlsym(handle, "_SLPSSetFrontProcessWithOptions") else { attempt("private call unavailable"); return }
            var psn = ProcessSerialNumber()
            guard unsafeBitCast(lookup, to: ProcessFor.self)(getpid(), &psn) == noErr else { return }
            _ = unsafeBitCast(front, to: SetFront.self)(&psn, 0, 0x200)
        default: return
        }
        let next = Timer(timeInterval: 0.6, repeats: false) { [weak self] _ in self?.activateSelf(step + 1) }
        RunLoop.main.add(next, forMode: .common)
    }
    func attempt(_ method: String) { activationAttempts.append(["method": method, "at": now]) }
}

let app = NSApplication.shared
let delegate = Fixture()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
