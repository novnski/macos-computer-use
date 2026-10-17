import AppKit
import UniformTypeIdentifiers

/// Capture exclusions only. Tool approval lives in the harness; this view has no app grants,
/// permission modes, tiers or elicitation controls. The legacy class/AX IDs preserve UI clients.
final class ConsentApps: NSObject, NSWindowDelegate {
    static let shared = ConsentApps()
    private var window: NSWindow?
    private let list = NSStackView()
    private var observer: NSObjectProtocol?
    var windowNumber: Int { window?.windowNumber ?? 0 }

    func makeMenuItem() -> NSMenuItem {
        let item = NSMenuItem(title: "Capture Privacy…", action: #selector(showFromMenu), keyEquivalent: "")
        item.target = self
        item.image = NSImage(systemSymbolName: "eye.slash", accessibilityDescription: nil)
        item.image?.isTemplate = true
        if #available(macOS 14.4, *) { item.subtitle = "Apps excluded from images and recordings" }
        return item
    }
    @objc private func showFromMenu() { show(activate: true) }
    func show(activate: Bool) {
        if window == nil { build() }
        reload()
        guard let window = window else { return }
        if activate { NSApp.activate(ignoringOtherApps: true); window.makeKeyAndOrderFront(nil) }
        else { Consent.hideFromScreenInTests(window); window.orderFrontRegardless() }
    }
    private func build() {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 700, height: 520), styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false)
        window.title = "macOS Computer Use — Capture Privacy"
        window.isReleasedWhenClosed = false; window.delegate = self
        window.setAccessibilityIdentifier("consent-apps")
        window.minSize = NSSize(width: 560, height: 360)
        let intro = NSTextField(wrappingLabelWithString: "Choose apps whose windows must never appear in screenshots, OCR or recordings. Password managers and Keychain Access are excluded by default. Tool approvals are controlled by your MCP host; explicit app and site blocks are in Settings > Blocked.")
        intro.font = .systemFont(ofSize: 12); intro.textColor = .secondaryLabelColor
        let add = NSButton(title: "Add App…", target: self, action: #selector(addApp))
        add.bezelStyle = .rounded
        let hotkey = NSTextField(labelWithString: "Press \(AbortHotkey.shared.symbol) anywhere to stop all computer use.")
        hotkey.textColor = .secondaryLabelColor; hotkey.font = .systemFont(ofSize: 11.5)
        list.orientation = .vertical; list.alignment = .leading; list.spacing = 10
        list.translatesAutoresizingMaskIntoConstraints = false
        let document = CaptureAppDocumentView(); document.translatesAutoresizingMaskIntoConstraints = false
        document.addSubview(list)
        let scroll = NSScrollView(); scroll.hasVerticalScroller = true; scroll.drawsBackground = false; scroll.documentView = document
        let stack = NSStackView(views: [intro, add, hotkey, scroll])
        stack.orientation = .vertical; stack.alignment = .leading; stack.spacing = 12
        stack.edgeInsets = NSEdgeInsets(top: 16, left: 18, bottom: 16, right: 18)
        stack.translatesAutoresizingMaskIntoConstraints = false
        let content = NSView(); content.addSubview(stack); window.contentView = content
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: content.leadingAnchor), stack.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            stack.topAnchor.constraint(equalTo: content.topAnchor), stack.bottomAnchor.constraint(equalTo: content.bottomAnchor),
            scroll.leadingAnchor.constraint(equalTo: stack.leadingAnchor), scroll.trailingAnchor.constraint(equalTo: stack.trailingAnchor),
            scroll.heightAnchor.constraint(greaterThanOrEqualToConstant: 220), document.widthAnchor.constraint(equalTo: scroll.contentView.widthAnchor),
            list.leadingAnchor.constraint(equalTo: document.leadingAnchor, constant: 4), list.trailingAnchor.constraint(equalTo: document.trailingAnchor, constant: -8),
            list.topAnchor.constraint(equalTo: document.topAnchor, constant: 8), list.bottomAnchor.constraint(equalTo: document.bottomAnchor, constant: -8),
        ])
        window.center(); self.window = window
        observer = NotificationCenter.default.addObserver(forName: Consent.changed, object: nil, queue: .main) { [weak self] _ in self?.reload() }
    }
    private func targets() -> [ConsentTarget] {
        var targets: [String: ConsentTarget] = [:]
        for app in NSWorkspace.shared.runningApplications where app.bundleURL != nil && app.processIdentifier != getpid() {
            let target = ConsentTarget.of(app); targets[target.key] = target
        }
        for directory in ["/Applications", "/System/Applications", "/System/Applications/Utilities", NSHomeDirectory() + "/Applications"] {
            for url in (try? FileManager.default.contentsOfDirectory(at: URL(fileURLWithPath: directory), includingPropertiesForKeys: nil)) ?? [] where url.pathExtension == "app" {
                let target = ConsentTarget.of(installed: url)
                let category = ConsentCategories.category(target, testMode: Consent.testMode).0
                if [.passwordManager, .keychain].contains(category) { targets[target.key] = target }
            }
        }
        for (key, stored) in Consent.shared.storedApps where stored["neverCapture"] != nil {
            targets[key] = targets[key] ?? .of(key: key, name: stored["name"] as? String)
        }
        return targets.values.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
    }
    func reload() {
        guard window != nil else { return }
        for view in list.arrangedSubviews { list.removeArrangedSubview(view); view.removeFromSuperview() }
        for target in targets() {
            let name = NSTextField(labelWithString: target.name)
            name.font = .systemFont(ofSize: 12.5, weight: .medium)
            name.setAccessibilityIdentifier("consent-name-\(target.key)")
            let detail = NSTextField(labelWithString: target.bundleId ?? target.key)
            detail.font = .systemFont(ofSize: 10.5); detail.textColor = .secondaryLabelColor
            detail.lineBreakMode = .byTruncatingMiddle
            let text = NSStackView(views: [name, detail]); text.orientation = .vertical; text.alignment = .leading; text.spacing = 2
            let never = NSButton(checkboxWithTitle: "Never capture", target: self, action: #selector(toggleNeverCapture(_:)))
            never.state = CapturePrivacy.exclusion(target) == nil ? .off : .on
            never.identifier = NSUserInterfaceItemIdentifier(target.key)
            never.setAccessibilityIdentifier("consent-never-capture-\(target.key)")
            let reset = NSButton(title: "Reset", target: self, action: #selector(reset(_:)))
            reset.bezelStyle = .rounded; reset.controlSize = .small
            reset.identifier = NSUserInterfaceItemIdentifier(target.key)
            reset.setAccessibilityIdentifier("consent-reset-\(target.key)")
            reset.isEnabled = Consent.shared.storedApps[target.key]?["neverCapture"] != nil
            let row = NSStackView(views: [text, NSView(), never, reset]); row.spacing = 10
            list.addArrangedSubview(row)
            row.widthAnchor.constraint(equalTo: list.widthAnchor).isActive = true
        }
    }
    @objc private func toggleNeverCapture(_ sender: NSButton) {
        guard let key = sender.identifier?.rawValue, let target = targets().first(where: { $0.key == key }) else { return }
        Consent.shared.setApp(key, name: target.name, path: target.url?.path) { $0["neverCapture"] = sender.state == .on }
    }
    @objc private func reset(_ sender: NSButton) {
        guard let key = sender.identifier?.rawValue else { return }
        Consent.shared.setApp(key, name: nil, path: nil) { $0["neverCapture"] = nil }
    }
    @objc private func addApp() {
        guard let window = window else { return }
        let panel = NSOpenPanel(); panel.canChooseFiles = true; panel.canChooseDirectories = false; panel.allowsMultipleSelection = false
        panel.allowedContentTypes = [.applicationBundle]
        panel.beginSheetModal(for: window) { [weak self] response in
            guard response == .OK, let url = panel.url else { return }
            let target = ConsentTarget.of(installed: url)
            Consent.shared.setApp(target.key, name: target.name, path: url.path) { $0["neverCapture"] = true }
            self?.reload()
        }
    }
}
private final class CaptureAppDocumentView: NSView { override var isFlipped: Bool { true } }
