// E2E fixture for event-driven waits (e2e/waits.ts). One binary, two bundles: the main fixture
// (dev.novnski.macos-computer-use.fixture.waits) and a helper it launches/quits (…waits.helper).
// Commands arrive as files "<state>.cmd.<seq>" (tab-separated: name, args…, delayMs). Every change
// is recorded with its wall-clock time in <state> so the test can measure wait latency.
import AppKit
import Foundation

final class Canvas: NSView {
    var phase: CGFloat = 0
    override func draw(_ dirtyRect: NSRect) {
        NSColor(calibratedHue: phase.truncatingRemainder(dividingBy: 1), saturation: 0.8, brightness: 0.9, alpha: 1).setFill()
        bounds.fill()
    }
}

final class WaitsFixture: NSObject, NSApplicationDelegate {
    let statePath = CommandLine.arguments.dropFirst().first ?? ""
    let isHelper = Bundle.main.bundleIdentifier?.hasSuffix(".helper") == true
    var window: NSWindow!
    let stack = NSStackView()
    let status = NSTextField(labelWithString: "Status: idle")
    let field = NSTextField(string: "first field")
    let focusTarget = NSTextField(string: "second field")
    let proceed = NSButton(title: "Proceed", target: nil, action: nil)
    /// Counts Ready presses, so a click has an accessibility-visible effect a wait can match.
    let presses = NSTextField(labelWithString: "Presses: 0")
    var pressCount = 0
    let canvas = Canvas(frame: NSRect(x: 0, y: 0, width: 240, height: 90))
    var ready: NSButton?
    var sheet: NSWindow?
    var secondary: NSWindow?
    var helper: NSRunningApplication?
    var events: [[String: Any]] = []
    var timers: [Timer] = []
    var processed = Set<String>()
    /// Windows open on a display without the pointer, away from where the user is working.
    lazy var screen: NSScreen? = NSScreen.screens.first { !NSMouseInRect(NSEvent.mouseLocation, $0.frame, false) } ?? NSScreen.screens.first
    var area: NSRect { screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800) }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let menu = NSMenu()
        let item = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Quit", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        item.submenu = appMenu
        menu.addItem(item)
        NSApp.mainMenu = menu
        window = NSWindow(contentRect: NSRect(x: area.minX + (isHelper ? 620 : 40), y: area.maxY - 420, width: 520, height: 380),
            styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false)
        window.title = isHelper ? "Waits Helper" : "Waits Fixture"
        window.isReleasedWhenClosed = false
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.edgeInsets = NSEdgeInsets(top: 16, left: 16, bottom: 16, right: 16)
        status.setAccessibilityIdentifier("waits.status")
        field.setAccessibilityIdentifier("waits.field")
        focusTarget.setAccessibilityIdentifier("waits.focus-target")
        proceed.setAccessibilityIdentifier("waits.proceed")
        presses.setAccessibilityIdentifier("waits.presses")
        proceed.isEnabled = false
        canvas.setAccessibilityElement(false)
        canvas.translatesAutoresizingMaskIntoConstraints = false
        canvas.widthAnchor.constraint(equalToConstant: 240).isActive = true
        canvas.heightAnchor.constraint(equalToConstant: 90).isActive = true
        for view in [status, field, focusTarget, proceed, canvas, presses] as [NSView] { stack.addArrangedSubview(view) }
        field.widthAnchor.constraint(equalToConstant: 260).isActive = true
        focusTarget.widthAnchor.constraint(equalToConstant: 260).isActive = true
        window.contentView = stack
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(field)
        NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didTerminateApplicationNotification, object: nil, queue: .main) { [weak self] note in
            guard let self = self, let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
                  app.processIdentifier == self.helper?.processIdentifier else { return }
            self.record("helper_terminated", ["pid": Int(app.processIdentifier)])
        }
        record("launched")
        if !isHelper && !statePath.isEmpty {
            let timer = Timer(timeInterval: 0.02, repeats: true) { [weak self] _ in self?.poll() }
            RunLoop.main.add(timer, forMode: .common)
        }
    }

    func record(_ name: String, _ extra: [String: Any] = [:]) {
        var entry = extra
        entry["name"] = name
        entry["at"] = Date().timeIntervalSince1970 * 1000
        events.append(entry)
        writeState()
    }
    func writeState() {
        guard !statePath.isEmpty else { return }
        let state: [String: Any] = ["pid": Int(getpid()), "bundleId": Bundle.main.bundleIdentifier ?? "", "active": NSApp.isActive, "events": events,
            "screens": NSScreen.screens.count, "pointerOnFixtureScreen": screen.map { NSMouseInRect(NSEvent.mouseLocation, $0.frame, false) } ?? false]
        if let data = try? JSONSerialization.data(withJSONObject: state) { try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic) }
    }

    func poll() {
        let directory = (statePath as NSString).deletingLastPathComponent
        let prefix = (statePath as NSString).lastPathComponent + ".cmd."
        let files = ((try? FileManager.default.contentsOfDirectory(atPath: directory)) ?? [])
            .filter { $0.hasPrefix(prefix) && !processed.contains($0) }
            .sorted { (Int($0.dropFirst(prefix.count)) ?? 0) < (Int($1.dropFirst(prefix.count)) ?? 0) }
        for file in files {
            processed.insert(file)
            let path = (directory as NSString).appendingPathComponent(file)
            guard let text = try? String(contentsOfFile: path, encoding: .utf8) else { continue }
            try? FileManager.default.removeItem(atPath: path)
            for line in text.split(separator: "\n") { schedule(line.split(separator: "\t").map(String.init)) }
        }
    }

    func schedule(_ parts: [String]) {
        guard let name = parts.first else { return }
        let delay = (parts.count > 1 ? Double(parts.last!) : nil) ?? 0
        let args = Array(parts.dropFirst().dropLast())
        DispatchQueue.main.asyncAfter(deadline: .now() + delay / 1000) { [weak self] in self?.perform(name, args) }
    }

    @objc func readyPressed(_ sender: Any?) {
        pressCount += 1
        presses.stringValue = "Presses: \(pressCount)"
        record("ready_pressed", ["presses": pressCount])
    }

    func perform(_ name: String, _ args: [String]) {
        switch name {
        case "add_button":
            let button = NSButton(title: "Ready", target: self, action: #selector(readyPressed(_:)))
            button.setAccessibilityIdentifier("waits.ready")
            stack.insertArrangedSubview(button, at: 1)
            ready = button
            record(name)
        case "remove_button":
            ready?.removeFromSuperview(); ready = nil
            record(name)
        case "enable_button":
            proceed.isEnabled = true
            record(name)
        case "set_label":
            status.stringValue = args.first ?? ""
            record(name, ["value": status.stringValue])
        case "focus_field":
            window.makeFirstResponder(args.first == "first" ? field : focusTarget)
            record(name, ["target": args.first ?? "second"])
        case "open_sheet":
            let panel = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 320, height: 120), styleMask: [.titled], backing: .buffered, defer: false)
            panel.title = "Waits Sheet"
            let label = NSTextField(labelWithString: "Sheet content")
            label.frame = NSRect(x: 20, y: 50, width: 240, height: 20)
            panel.contentView?.addSubview(label)
            window.beginSheet(panel)
            sheet = panel
            record(name)
        case "close_sheet":
            if let panel = sheet { window.endSheet(panel); panel.orderOut(nil) }
            sheet = nil
            record(name)
        case "open_window":
            let other = NSWindow(contentRect: NSRect(x: area.minX + 80, y: area.maxY - 640, width: 300, height: 160), styleMask: [.titled, .closable], backing: .buffered, defer: false)
            other.title = "Waits Secondary"
            other.isReleasedWhenClosed = false
            other.orderFront(nil)
            secondary = other
            record(name)
        case "close_window":
            secondary?.close(); secondary = nil
            record(name)
        case "animate":
            let duration = (Double(args.first ?? "") ?? 2000) / 1000
            let started = Date()
            record("animate_start")
            let timer = Timer(timeInterval: 1.0 / 60, repeats: true) { [weak self] timer in
                guard let self = self else { timer.invalidate(); return }
                if Date().timeIntervalSince(started) >= duration {
                    timer.invalidate()
                    self.record("animate_end")
                    return
                }
                self.canvas.phase += 0.03
                self.canvas.needsDisplay = true
            }
            RunLoop.main.add(timer, forMode: .common)
        case "create_file":
            FileManager.default.createFile(atPath: args[0], contents: Data("ready\n".utf8))
            record(name)
        case "write_file":
            let path = args[0]
            let chunks = Int(args.count > 1 ? args[1] : "5") ?? 5
            let interval = (Double(args.count > 2 ? args[2] : "250") ?? 250) / 1000
            FileManager.default.createFile(atPath: path, contents: Data())
            var written = 0
            record("file_created")
            let timer = Timer(timeInterval: interval, repeats: true) { [weak self] timer in
                guard let handle = FileHandle(forWritingAtPath: path) else { timer.invalidate(); return }
                handle.seekToEndOfFile()
                handle.write(Data(repeating: 0x61, count: 4096))
                handle.closeFile()
                written += 1
                self?.record("file_chunk", ["chunk": written])
                if written >= chunks { timer.invalidate(); self?.record("file_last") }
            }
            RunLoop.main.add(timer, forMode: .common)
        case "launch_helper":
            let configuration = NSWorkspace.OpenConfiguration()
            configuration.activates = false
            configuration.createsNewApplicationInstance = true
            record("helper_launch_requested")
            NSWorkspace.shared.openApplication(at: URL(fileURLWithPath: args[0]), configuration: configuration) { app, error in
                DispatchQueue.main.async {
                    self.helper = app
                    self.record("helper_launched", ["pid": Int(app?.processIdentifier ?? 0), "error": error.map { "\($0)" } ?? ""])
                }
            }
        case "quit_helper":
            record("helper_quit_requested")
            _ = helper?.terminate()
        case "hang":
            record("hang_start")
            usleep(useconds_t((Double(args.first ?? "") ?? 3000) * 1000))
            record("hang_end")
        case "quit":
            NSApp.terminate(nil)
        default:
            record("unknown_command", ["command": name])
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = WaitsFixture()
app.delegate = delegate
app.run()
