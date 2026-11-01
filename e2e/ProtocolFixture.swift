import AppKit

// Protocol E2E fixture (e2e/protocol.ts): one window with a long list of labels, so a full
// observation is larger than the result-link threshold. Writes its pid to the state path.
// Ordered front without activating anything.
let statePath = CommandLine.arguments.dropFirst().first(where: { !$0.hasPrefix("-") }) ?? ""
if statePath.isEmpty { exit(2) }
let rows = 1100

final class Delegate: NSObject, NSApplicationDelegate {
    var window: NSWindow!
    var clicks = 0
    func record() {
        try? JSONSerialization.data(withJSONObject: ["pid": Int(getpid()), "clicks": clicks]).write(to: URL(fileURLWithPath: statePath), options: .atomic)
    }
    @objc func increment() { clicks += 1; record() }
    func applicationDidFinishLaunching(_ notification: Notification) {
        let bar = NSMenu()
        let appItem = NSMenuItem()
        appItem.submenu = NSMenu(title: "Protocol Fixture")
        bar.addItem(appItem)
        let actionsItem = NSMenuItem(title: "Actions", action: nil, keyEquivalent: "")
        let actions = NSMenu(title: "Actions")
        actions.autoenablesItems = false
        let command = NSMenuItem(title: "Increment Protocol", action: #selector(increment), keyEquivalent: "")
        command.target = self
        command.isEnabled = true
        actions.addItem(command)
        actionsItem.submenu = actions
        bar.addItem(actionsItem)
        NSApp.mainMenu = bar
        let mouse = NSEvent.mouseLocation
        let screen = NSScreen.screens.first { !NSMouseInRect(mouse, $0.frame, false) } ?? NSScreen.main ?? NSScreen.screens[0]
        let area = screen.visibleFrame
        window = NSWindow(contentRect: NSRect(x: area.minX + 60, y: area.minY + 60, width: 520, height: 420), styleMask: [.titled], backing: .buffered, defer: false)
        window.title = "Protocol fixture"
        window.isReleasedWhenClosed = false
        let stack = NSStackView()
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 2
        for index in 1...rows {
            stack.addArrangedSubview(NSTextField(labelWithString: String(format: "Row %04d protocol fixture label with a few more words", index)))
        }
        stack.frame = NSRect(x: 0, y: 0, width: 500, height: stack.fittingSize.height)
        let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 520, height: 420))
        scroll.documentView = stack
        scroll.hasVerticalScroller = true
        window.contentView = scroll
        window.orderFrontRegardless()
        record()
    }
}

let app = NSApplication.shared
let delegate = Delegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
