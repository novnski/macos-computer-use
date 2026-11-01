// Stand-in for the user's foreground app during lease restoration E2E. It owns two windows and can
// make the secondary window key/full-screen, then reports active/key/full-screen state.
import AppKit

func hardwarePointer() -> [String: Double] {
    let point = NSEvent.mouseLocation
    let top = NSScreen.screens.map(\.frame.maxY).max() ?? 0
    return ["x": Double(point.x), "y": Double(top - point.y)]
}

final class Fixture: NSObject, NSApplicationDelegate {
    let statePath = CommandLine.arguments.dropFirst().first ?? ""
    var primary: NSWindow!
    var secondary: NSWindow!

    func applicationDidFinishLaunching(_ notification: Notification) {
        let area = NSScreen.screens.first?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
        primary = makeWindow("User Primary", x: area.minX + 80)
        secondary = makeWindow("User Secondary", x: area.minX + 500)
        primary.orderFront(nil)
        secondary.orderFront(nil)
        let timer = Timer(timeInterval: 0.05, repeats: true) { [weak self] _ in self?.tick() }
        RunLoop.main.add(timer, forMode: .common)
        tick()
    }

    func makeWindow(_ title: String, x: CGFloat) -> NSWindow {
        let window = NSWindow(contentRect: NSRect(x: x, y: 240, width: 360, height: 240),
                              styleMask: [.titled, .closable, .resizable], backing: .buffered,
                              defer: false)
        window.title = title
        window.isReleasedWhenClosed = false
        window.contentView = NSTextField(labelWithString: title)
        return window
    }

    func tick() {
        if let source = try? String(contentsOfFile: statePath + ".cmd", encoding: .utf8) {
            try? FileManager.default.removeItem(atPath: statePath + ".cmd")
            switch source.trimmingCharacters(in: .whitespacesAndNewlines) {
            case "activate-secondary":
                secondary.makeKeyAndOrderFront(nil)
                activateSelf(0)
            case "fullscreen-secondary":
                if !secondary.styleMask.contains(.fullScreen) { secondary.toggleFullScreen(nil) }
            default: break
            }
        }
        let state: [String: Any] = [
            "pid": Int(getpid()),
            "active": NSApp.isActive,
            "keyWindow": NSApp.keyWindow?.title ?? "",
            "keyWindowId": NSApp.keyWindow?.windowNumber ?? 0,
            "primaryWindowId": primary.windowNumber,
            "secondaryWindowId": secondary.windowNumber,
            "secondaryFullScreen": secondary.styleMask.contains(.fullScreen),
            "hardwarePointer": hardwarePointer(),
        ]
        if let data = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]) {
            try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic)
        }
    }

    func activateSelf(_ attempt: Int) {
        guard !NSApp.isActive else { return }
        secondary.makeKeyAndOrderFront(nil)
        switch attempt % 3 {
        case 0:
            NSApp.activate(ignoringOtherApps: true)
        case 1:
            let configuration = NSWorkspace.OpenConfiguration()
            configuration.activates = true
            NSWorkspace.shared.openApplication(at: Bundle.main.bundleURL, configuration: configuration)
        case 2:
            activateWindowServer()
        default: break
        }
        let timer = Timer(timeInterval: 0.6, repeats: false) { [weak self] _ in
            self?.activateSelf(attempt + 1)
        }
        RunLoop.main.add(timer, forMode: .common)
    }

    func activateWindowServer() {
        typealias ProcessFor = @convention(c) (pid_t, UnsafeMutablePointer<ProcessSerialNumber>) -> OSStatus
        typealias SetFront = @convention(c) (UnsafeMutablePointer<ProcessSerialNumber>, UInt32, UInt32) -> Int32
        guard let handle = dlopen(nil, RTLD_LAZY),
              let lookup = dlsym(handle, "GetProcessForPID"),
              let front = dlsym(handle, "_SLPSSetFrontProcessWithOptions") else { return }
        var serial = ProcessSerialNumber()
        guard unsafeBitCast(lookup, to: ProcessFor.self)(getpid(), &serial) == noErr else { return }
        _ = unsafeBitCast(front, to: SetFront.self)(&serial, 0, 0x200)
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let fixture = Fixture()
app.delegate = fixture
app.run()
