// Topology E2E fixture. One binary, three roles:
//   <state.json>               bundle ...fixture.topology: several windows (identical twins,
//                              non-resizable, min/max constrained, closable, full-screen capable)
//   <state.json>               bundle ...fixture.topology.front: one window, made frontmost only in foreground mode
//   (no arguments)             bundle ...fixture.topology.placement, launched by macos_start_app:
//                              state path from Resources/state-path.txt; two windows at launch, a
//                              third after 2 s, and one more per "open" command
//   --snapshot                 print an independent CGWindowList/NSScreen/frontmost snapshot
// The app reports its own windows (NSWindow numbers are CG window IDs) so the E2E can check the
// worker's AX-to-window mapping against ground truth.
import AppKit

func cgRect(_ frame: NSRect) -> [String: Double] {
    let primary = NSScreen.screens.first?.frame.height ?? 0
    return ["x": frame.minX, "y": primary - frame.maxY, "width": frame.width, "height": frame.height]
}
func screenNumber(_ screen: NSScreen?) -> Int {
    (screen?.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.intValue ?? 0
}
func write(_ object: Any, to path: String) {
    guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else { return }
    let temporary = path + ".tmp"
    FileManager.default.createFile(atPath: temporary, contents: data)
    _ = try? FileManager.default.replaceItemAt(URL(fileURLWithPath: path), withItemAt: URL(fileURLWithPath: temporary))
    if !FileManager.default.fileExists(atPath: path) { try? FileManager.default.moveItem(atPath: temporary, toPath: path) }
}

if CommandLine.arguments.contains("--snapshot") {
    _ = NSApplication.shared
    let rows = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    let windows: [[String: Any]] = rows.filter { ($0[kCGWindowLayer as String] as? Int) == 0 }.map {
        ["windowId": $0[kCGWindowNumber as String] ?? 0, "pid": $0[kCGWindowOwnerPID as String] ?? 0,
         "owner": $0[kCGWindowOwnerName as String] ?? "", "bounds": $0[kCGWindowBounds as String] ?? [:],
         "onScreen": $0[kCGWindowIsOnscreen as String] ?? false]
    }
    let screens: [[String: Any]] = NSScreen.screens.map {
        ["displayId": screenNumber($0), "frame": cgRect($0.frame), "visibleFrame": cgRect($0.visibleFrame),
         "scale": $0.backingScaleFactor, "name": $0.localizedName]
    }
    let pointer = CGEvent(source: nil)?.location ?? .zero
    let output: [String: Any] = ["windows": windows, "screens": screens,
                                 "frontmostPid": Int(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0),
                                 "pointer": ["x": pointer.x, "y": pointer.y]]
    FileHandle.standardOutput.write(try! JSONSerialization.data(withJSONObject: output, options: [.sortedKeys]))
    exit(0)
}

final class Delegate: NSObject, NSApplicationDelegate {
    let statePath: String
    let front = Bundle.main.bundleIdentifier?.hasSuffix(".front") == true
    let placement = Bundle.main.bundleIdentifier?.hasSuffix(".placement") == true
    var opened = 0
    var windows: [NSWindow] = []
    var closed: [String] = []
    init(statePath: String) { self.statePath = statePath }

    func make(_ title: String, _ rect: NSRect, style: NSWindow.StyleMask = [.titled, .closable, .miniaturizable, .resizable]) -> NSWindow {
        let window = NSWindow(contentRect: rect, styleMask: style, backing: .buffered, defer: false)
        window.title = title
        window.isReleasedWhenClosed = false
        let label = NSTextField(labelWithString: title)
        label.frame = NSRect(x: 16, y: 16, width: 300, height: 24)
        window.contentView?.addSubview(label)
        windows.append(window)
        return window
    }
    func applicationDidFinishLaunching(_ notification: Notification) {
        let visible = NSScreen.screens.first?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1400, height: 900)
        // Cocoa origin is bottom-left; place windows below the menu bar near the top-left.
        func at(_ x: CGFloat, _ yFromTop: CGFloat, _ width: CGFloat, _ height: CGFloat) -> NSRect {
            NSRect(x: visible.minX + x, y: visible.maxY - yFromTop - height, width: width, height: height)
        }
        if front {
            // Never activates itself; the E2E activates it only in explicit foreground mode. Like any
            // app's document window it is the main/key window, so activation brings it forward
            // (activation without options raises only main and key windows).
            make("Topology Front", at(40, 520, 360, 200)).makeKeyAndOrderFront(nil)
        } else if placement {
            openPlacementWindow()
            openPlacementWindow()
            // A window that appears after launch, when only the AX observer can catch it early.
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in self?.openPlacementWindow() }
        } else {
            let main = make("Topology Main", at(60, 40, 480, 300))
            main.collectionBehavior.insert(.fullScreenPrimary)
            let twinFrame = at(600, 60, 360, 240)
            let twinA = make("Twin A", twinFrame)
            let twinB = make("Twin B", twinFrame)
            let fixed = make("Fixed", at(80, 380, 300, 180), style: [.titled, .closable, .miniaturizable])
            let constrained = make("Constrained", at(420, 380, 500, 360))
            constrained.minSize = NSSize(width: 400, height: 300)
            constrained.maxSize = NSSize(width: 700, height: 500)
            let closable = make("Closable", at(980, 380, 260, 160))
            for window in [main, twinA, twinB, fixed, constrained, closable] { window.orderFront(nil) }
            // Identical frames on purpose (R5): the window server must not reposition either twin.
            twinA.setFrame(twinFrame, display: true)
            twinB.setFrame(twinFrame, display: true)
        }
        NotificationCenter.default.addObserver(forName: NSWindow.willCloseNotification, object: nil, queue: .main) { [weak self] note in
            if let window = note.object as? NSWindow { self?.closed.append(window.title) }
        }
        Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in self?.tick() }
        tick()
    }
    func openPlacementWindow() {
        opened += 1
        let visible = NSScreen.screens.first?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1400, height: 900)
        let rect = NSRect(x: visible.minX + 120 + CGFloat(opened) * 30, y: visible.maxY - 360 - CGFloat(opened) * 30, width: 340, height: 220)
        make("Placement \(opened)", rect).orderFront(nil)
    }
    func tick() {
        if let text = try? String(contentsOfFile: statePath + ".cmd", encoding: .utf8), !text.isEmpty {
            try? FileManager.default.removeItem(atPath: statePath + ".cmd")
            for command in text.split(separator: "\n") {
                if command == "quit" { NSApp.terminate(nil) }
                if command == "open", placement { openPlacementWindow() }
                // Foreground mode only: the front fixture orders its own window above every other
                // app's window once the E2E has activated it (activation alone does not on macOS 27).
                if command == "front", front { windows.first?.orderFrontRegardless() }
            }
        }
        let ordered = NSApp.orderedWindows.map { $0.windowNumber }
        let state: [String: Any] = [
            "pid": Int(getpid()), "bundleId": Bundle.main.bundleIdentifier ?? "", "active": NSApp.isActive, "closed": closed,
            "windows": windows.filter { !closed.contains($0.title) }.map { window -> [String: Any] in
                ["title": window.title, "windowNumber": window.windowNumber, "frame": cgRect(window.frame),
                 "minimized": window.isMiniaturized, "fullScreen": window.styleMask.contains(.fullScreen),
                 "visible": window.isVisible, "onActiveSpace": window.isOnActiveSpace, "screen": screenNumber(window.screen),
                 "key": window.isKeyWindow, "main": window.isMainWindow, "order": ordered.firstIndex(of: window.windowNumber) ?? -1]
            },
        ]
        write(state, to: statePath)
    }
}

let arguments = CommandLine.arguments.dropFirst().filter { !$0.hasPrefix("-") }
let bundledState = Bundle.main.path(forResource: "state-path", ofType: "txt")
    .flatMap { try? String(contentsOfFile: $0, encoding: .utf8) }?.trimmingCharacters(in: .whitespacesAndNewlines)
guard let statePath = arguments.first ?? bundledState else { fputs("usage: topology-fixture <state.json> | --snapshot\n", stderr); exit(2) }
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = Delegate(statePath: statePath)
app.delegate = delegate
app.run()
