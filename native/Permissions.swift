import AppKit
import ApplicationServices

// A file URL drag lets System Settings add this exact standalone app bundle.
final class PermissionAppIcon: NSImageView, NSDraggingSource {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {
        let item = NSDraggingItem(pasteboardWriter: Bundle.main.bundleURL as NSURL)
        item.setDraggingFrame(bounds, contents: image)
        beginDraggingSession(with: [item], event: event, source: self)
    }
    func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation { .copy }
}

final class PermissionSetup: NSObject, NSWindowDelegate, NSApplicationDelegate {
    static let shared = PermissionSetup()
    private var window: NSWindow?
    private var timer: Timer?
    private var statuses: [NSTextField] = []
    private var buttons: [NSButton] = []
    private var summary: NSTextField?
    private var done: NSButton?
    private var pending: [Int: Date] = [:]
    private let anchors = ["Privacy_Accessibility", "Privacy_ScreenCapture"]
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool { show(); return true }
    @objc func show() {
        if window == nil { build() }
        refresh()
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in self?.refresh() }
    }
    private func label(_ text: String, size: CGFloat = 13, bold: Bool = false) -> NSTextField {
        let label = NSTextField(wrappingLabelWithString: text)
        label.font = bold ? .boldSystemFont(ofSize: size) : .systemFont(ofSize: size)
        return label
    }
    private func build() {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 540, height: 465), styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Set up Desktop Use"
        window.isReleasedWhenClosed = false
        window.delegate = self
        let stack = NSStackView()
        stack.orientation = .vertical; stack.alignment = .leading; stack.spacing = 18
        stack.translatesAutoresizingMaskIntoConstraints = false
        window.contentView!.addSubview(stack)
        NSLayoutConstraint.activate([stack.leadingAnchor.constraint(equalTo: window.contentView!.leadingAnchor, constant: 28), stack.trailingAnchor.constraint(equalTo: window.contentView!.trailingAnchor, constant: -28), stack.topAnchor.constraint(equalTo: window.contentView!.topAnchor, constant: 26)])
        stack.addArrangedSubview(label("Let your agent work with your Mac", size: 22, bold: true))
        stack.addArrangedSubview(label("Enable these two permissions for Desktop Use Worker. You stay in control and can pause or stop a session from the menu bar."))
        for (index, title) in ["Accessibility", "Screen Recording"].enumerated() {
            let heading = label(title, size: 15, bold: true)
            let detail = label(index == 0 ? "Read controls and interact with apps." : "See app windows and show the macOS sharing indicator.")
            let status = label("Checking…")
            let text = NSStackView(views: [heading, detail, status]); text.orientation = .vertical; text.alignment = .leading; text.spacing = 4
            let button = NSButton(title: "Open Settings", target: self, action: #selector(openSettings(_:))); button.tag = index
            let row = NSStackView(views: [text, button]); row.spacing = 14
            stack.addArrangedSubview(row)
            statuses.append(status); buttons.append(button)
        }
        let icon = PermissionAppIcon(frame: NSRect(x: 0, y: 0, width: 48, height: 48))
        icon.image = NSWorkspace.shared.icon(forFile: Bundle.main.bundlePath)
        icon.setAccessibilityLabel("Drag Desktop Use Worker into System Settings")
        icon.toolTip = "Drag this app into the permission list in System Settings"
        icon.widthAnchor.constraint(equalToConstant: 48).isActive = true
        icon.heightAnchor.constraint(equalToConstant: 48).isActive = true
        let reveal = NSButton(title: "Show in Finder", target: self, action: #selector(revealApp))
        let dragHelp = NSStackView(views: [label("App missing from the list? Drag this icon into System Settings, then enable its switch."), reveal]); dragHelp.orientation = .vertical; dragHelp.alignment = .leading
        stack.addArrangedSubview(NSStackView(views: [icon, dragHelp]))
        let summary = label(""); stack.addArrangedSubview(summary); self.summary = summary
        let later = NSButton(title: "Set Up Later", target: self, action: #selector(closeSetup))
        let done = NSButton(title: "Done", target: self, action: #selector(closeSetup)); self.done = done
        stack.addArrangedSubview(NSStackView(views: [later, done]))
        window.center(); self.window = window
    }
    @objc private func openSettings(_ sender: NSButton) {
        pending[sender.tag] = Date()
        if sender.tag == 0 {
            _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
        } else if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(anchors[sender.tag])"), !NSWorkspace.shared.open(url) {
            summary?.stringValue = "Could not open Settings. Open Privacy & Security manually."
        }
        // Keep the drag source visible when Settings becomes active.
        window?.level = .floating
        refresh()
    }
    @objc private func revealApp() { NSWorkspace.shared.activateFileViewerSelecting([Bundle.main.bundleURL]) }
    @objc private func closeSetup() { window?.close() }
    func windowWillClose(_ notification: Notification) { timer?.invalidate(); timer = nil; window?.level = .normal }
    private func refresh() {
        let granted = [AXIsProcessTrusted(), CGPreflightScreenCaptureAccess()]
        for index in 0..<granted.count {
            if granted[index] { pending.removeValue(forKey: index) }
            let waiting = pending[index].map { Date().timeIntervalSince($0) < 30 } ?? false
            statuses[index].stringValue = granted[index] ? "Enabled" : waiting ? "Waiting for you to enable the switch…" : "Not enabled for this process"
            statuses[index].textColor = granted[index] ? .systemGreen : .secondaryLabelColor
            buttons[index].title = granted[index] ? "Settings" : "Open Settings"
        }
        done?.isEnabled = granted.allSatisfy { $0 }
        summary?.stringValue = granted.allSatisfy { $0 } ? "You're ready. Both permissions are available." : "Already enabled? macOS may require Quit & Reopen. Reconnect your agent afterward; pending actions are not replayed."
    }
}
