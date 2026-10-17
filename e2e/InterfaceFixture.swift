import AppKit

// Interface E2E fixture (e2e/interface.ts). One binary in several bundles; the bundle ID's last
// component is the role. Each shows a resizable window with a field and a button and reports its
// window number, frame (window-list coordinates, top-left origin) and presses to a state file.
// The suite moves, resizes, minimizes, restores, covers and raises the window by writing numbered
// commands to a control file, the way a user would handle the app, so nothing drives the window
// from outside. The app never activates itself.
let role = Bundle.main.bundleIdentifier?.split(separator: ".").last.map(String.init) ?? "interface"
let arguments = CommandLine.arguments.dropFirst().filter { !$0.hasPrefix("-") }
guard arguments.count >= 2 else { exit(2) }
let statePath = arguments[arguments.startIndex], controlPath = arguments[arguments.startIndex + 1]

final class Delegate: NSObject, NSApplicationDelegate {
    var window: NSWindow!
    var cover: NSWindow?
    var presses = 0
    var handled = 0
    let field = NSTextField(string: "")

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Away from the user's pointer.
        let mouse = NSEvent.mouseLocation
        let screen = NSScreen.screens.first { !NSMouseInRect(mouse, $0.frame, false) } ?? NSScreen.main ?? NSScreen.screens[0]
        let area = screen.visibleFrame
        let offset = CGFloat(role.unicodeScalars.reduce(0) { $0 + Int($1.value) } % 6) * 30
        window = NSWindow(contentRect: NSRect(x: area.minX + 40 + offset, y: area.minY + 40 + offset, width: 420, height: 200),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = "Interface \(role)"
        window.isReleasedWhenClosed = false
        field.placeholderString = "Type here"
        let button = NSButton(title: "Press", target: self, action: #selector(pressed))
        button.setAccessibilityIdentifier("interface-press")
        let stack = NSStackView(views: [field, button])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.edgeInsets = NSEdgeInsets(top: 16, left: 16, bottom: 16, right: 16)
        field.widthAnchor.constraint(equalToConstant: 360).isActive = true
        window.contentView = stack
        window.orderFrontRegardless()
        Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { _ in self.control(); self.write() }
        write()
    }
    @objc func pressed() { presses += 1; write() }

    var top: CGFloat { NSScreen.screens.first?.frame.maxY ?? 0 }
    /// Window-list frame (top-left origin) → AppKit frame.
    func appKitFrame(x: CGFloat, y: CGFloat, width: CGFloat, height: CGFloat) -> NSRect { NSRect(x: x, y: top - y - height, width: width, height: height) }

    func control() {
        guard let text = try? String(contentsOfFile: controlPath, encoding: .utf8) else { return }
        for line in text.split(separator: "\n") {
            let parts = line.split(separator: " ").map(String.init)
            guard let number = parts.first.flatMap(Int.init), number > handled, parts.count >= 2 else { continue }
            handled = number
            let values = parts.dropFirst(2).compactMap { Double($0) }.map { CGFloat($0) }
            let frame = window.frame
            switch parts[1] {
            case "move" where values.count == 2:
                window.setFrame(appKitFrame(x: values[0], y: values[1], width: frame.width, height: frame.height), display: true)
            case "resize" where values.count == 2:
                window.setFrame(NSRect(x: frame.minX, y: frame.maxY - values[1], width: values[0], height: values[1]), display: true)
            case "minimize": window.miniaturize(nil)
            case "restore": window.deminiaturize(nil); window.orderFrontRegardless()
            case "raise": window.orderFrontRegardless()
            case "cover":
                let cover = self.cover ?? NSWindow(contentRect: NSRect(x: frame.midX - 80, y: frame.midY - 60, width: 260, height: 160), styleMask: [.titled], backing: .buffered, defer: false)
                cover.title = "Interface cover"
                cover.isReleasedWhenClosed = false
                cover.orderFrontRegardless()
                self.cover = cover
            case "uncover": cover?.orderOut(nil)
            default: break
            }
        }
    }

    func write() {
        let frame = window.frame
        let state: [String: Any] = [
            "pid": Int(getpid()), "role": role, "presses": presses, "handled": handled,
            "windowNumber": window.windowNumber, "coverNumber": cover?.windowNumber ?? 0, "coverVisible": cover?.isVisible ?? false,
            "miniaturized": window.isMiniaturized, "visible": window.isVisible,
            "frame": ["x": frame.minX, "y": top - frame.maxY, "width": frame.width, "height": frame.height],
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: state) else { return }
        try? data.write(to: URL(fileURLWithPath: statePath + ".tmp"))
        rename(statePath + ".tmp", statePath)
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = Delegate()
app.delegate = delegate
app.run()
