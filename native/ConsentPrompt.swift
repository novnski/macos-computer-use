import AppKit

/// The consent prompt: a floating panel of the worker's own, never a system privacy prompt. It
/// never becomes key, so the user's typing (Return, Space) cannot answer it, and it ignores mouse
/// events the worker posted itself. Accessibility presses (VoiceOver, Switch Control) work.
final class ConsentPromptPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

final class ConsentPrompt: NSObject {
    static let width: CGFloat = 440
    let request: ConsentRequest
    let panel: ConsentPromptPanel
    private let onDecision: (Consent.Decision) -> Void
    private let countdown = NSTextField(labelWithString: "")
    private var timer: Timer?

    init(request: ConsentRequest, index: Int, onDecision: @escaping (Consent.Decision) -> Void) {
        self.request = request
        self.onDecision = onDecision
        panel = ConsentPromptPanel(contentRect: NSRect(x: 0, y: 0, width: ConsentPrompt.width, height: 300),
                                   styleMask: [.titled, .nonactivatingPanel, .fullSizeContentView], backing: .buffered, defer: false)
        super.init()
        build()
        place(index: index)
        Consent.hideFromScreenInTests(panel)
        panel.orderFrontRegardless()
        tick()
        let timer = Timer(timeInterval: 1, repeats: true) { [weak self] _ in self?.tick() }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
        NSAccessibility.post(element: panel, notification: .windowCreated)
    }

    private func label(_ text: String, size: CGFloat, weight: NSFont.Weight = .regular, color: NSColor = .labelColor) -> NSTextField {
        let field = NSTextField(wrappingLabelWithString: text)
        field.font = .systemFont(ofSize: size, weight: weight)
        field.textColor = color
        field.preferredMaxLayoutWidth = ConsentPrompt.width - 40
        field.isSelectable = false
        return field
    }
    private func button(_ title: String, _ decision: Consent.Decision, identifier: String) -> NSButton {
        let button = NSButton(title: title, target: self, action: #selector(pressed(_:)))
        button.bezelStyle = .rounded
        button.controlSize = .large
        button.identifier = NSUserInterfaceItemIdentifier(decision.rawValue)
        button.setAccessibilityIdentifier(identifier)
        return button
    }

    private func build() {
        let policy = request.policy
        let target = policy.target
        panel.title = "Allow computer use in \(target.name)?"
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.isMovableByWindowBackground = true
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.becomesKeyOnlyIfNeeded = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        panel.setAccessibilityIdentifier("consent-prompt-\(request.id)")
        panel.standardWindowButton(.closeButton)?.isHidden = true
        panel.standardWindowButton(.miniaturizeButton)?.isHidden = true
        panel.standardWindowButton(.zoomButton)?.isHidden = true

        let background = NSVisualEffectView()
        background.material = .popover
        background.state = .active
        background.blendingMode = .behindWindow
        panel.contentView = background

        let icon = NSImageView()
        let image = target.url.map { NSWorkspace.shared.icon(forFile: $0.path) }
            ?? target.pid.flatMap { NSRunningApplication(processIdentifier: $0)?.icon }
            ?? NSWorkspace.shared.icon(for: .applicationBundle)
        image.size = NSSize(width: 56, height: 56)
        icon.image = image
        icon.setAccessibilityLabel("\(target.name) icon")
        icon.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([icon.widthAnchor.constraint(equalToConstant: 56), icon.heightAnchor.constraint(equalToConstant: 56)])

        let title = label("Allow \(request.client) to use \(target.name)?", size: 14, weight: .semibold)
        title.preferredMaxLayoutWidth = ConsentPrompt.width - 112
        title.setAccessibilityIdentifier("consent-title")
        let identity = label(target.bundleId ?? target.url?.path ?? target.key, size: 11, color: .secondaryLabelColor)
        identity.preferredMaxLayoutWidth = ConsentPrompt.width - 112
        let heading = NSStackView(views: [title, identity])
        heading.orientation = .vertical
        heading.alignment = .leading
        heading.spacing = 2
        let top = NSStackView(views: [icon, heading])
        top.alignment = .top
        top.spacing = 12

        var rows: [NSView] = [top]
        let wants = label("Wants to \(request.operation).", size: 12.5)
        wants.setAccessibilityIdentifier("consent-operation")
        rows.append(wants)
        let session = label("Client: \(request.client) · Session \(request.session.prefix(8))", size: 11, color: .secondaryLabelColor)
        session.setAccessibilityIdentifier("consent-client")
        rows.append(session)
        if policy.tier != .full {
            let allowed = policy.tier == .click ? "reading, left clicks, scrolling and moving windows" : "reading"
            let tier = label("\(policy.category.title), \(policy.tier.title.lowercased()): \(allowed) only.", size: 11.5, color: .secondaryLabelColor)
            tier.setAccessibilityIdentifier("consent-tier")
            rows.append(tier)
        }
        if let sentinel = policy.sentinel {
            let warning = NSImageView(image: NSImage(systemSymbolName: "exclamationmark.triangle.fill", accessibilityDescription: "Warning") ?? NSImage())
            warning.contentTintColor = .systemOrange
            let text = label(sentinel, size: 12, weight: .medium)
            text.preferredMaxLayoutWidth = ConsentPrompt.width - 84
            text.setAccessibilityIdentifier("consent-sentinel")
            let box = NSStackView(views: [warning, text])
            box.alignment = .top
            box.spacing = 8
            box.edgeInsets = NSEdgeInsets(top: 8, left: 10, bottom: 8, right: 10)
            box.wantsLayer = true
            box.layer?.cornerRadius = 8
            box.layer?.backgroundColor = NSColor.systemOrange.withAlphaComponent(0.14).cgColor
            rows.append(box)
        }
        countdown.font = .monospacedDigitSystemFont(ofSize: 11, weight: .regular)
        countdown.textColor = .secondaryLabelColor
        countdown.setAccessibilityIdentifier("consent-countdown")
        rows.append(countdown)

        let deny = button("Deny", .deny, identifier: "consent-deny")
        let once = button("Allow Once", .allowOnce, identifier: "consent-allow-once")
        let session2 = button("Allow for This Session", .allowSession, identifier: "consent-allow-session")
        let always = button("Always Allow", .always, identifier: "consent-always")
        for row in [[deny, once], [session2, always]] {
            let line = NSStackView(views: row)
            line.distribution = .fillEqually
            line.spacing = 8
            rows.append(line)
            line.translatesAutoresizingMaskIntoConstraints = false
            line.widthAnchor.constraint(equalToConstant: ConsentPrompt.width - 40).isActive = true
        }
        let manage = NSButton(title: "Manage apps…", target: self, action: #selector(manageApps))
        manage.bezelStyle = .inline
        manage.isBordered = false
        manage.contentTintColor = .linkColor
        manage.font = .systemFont(ofSize: 11)
        rows.append(manage)

        let stack = NSStackView(views: rows)
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 10
        stack.setCustomSpacing(14, after: top)
        stack.translatesAutoresizingMaskIntoConstraints = false
        background.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: background.leadingAnchor, constant: 20),
            stack.trailingAnchor.constraint(equalTo: background.trailingAnchor, constant: -20),
            stack.topAnchor.constraint(equalTo: background.topAnchor, constant: 28),
            stack.bottomAnchor.constraint(equalTo: background.bottomAnchor, constant: -16),
            background.widthAnchor.constraint(equalToConstant: ConsentPrompt.width),
        ])
        background.layoutSubtreeIfNeeded()
        panel.setContentSize(NSSize(width: ConsentPrompt.width, height: background.fittingSize.height))
    }

    /// Top right of the menu-bar screen, stacked below earlier prompts.
    func place(index: Int) {
        guard let screen = NSScreen.screens.first else { return }
        let frame = screen.visibleFrame
        let height = panel.frame.height
        let y = frame.maxY - 12 - height - CGFloat(index) * (height + 10)
        panel.setFrameOrigin(NSPoint(x: frame.maxX - ConsentPrompt.width - 12, y: max(frame.minY + 12, y)))
    }
    private func tick() {
        let left = max(0, Int(request.deadline.timeIntervalSinceNow.rounded(.up)))
        countdown.stringValue = "No answer in \(left) s denies this request."
    }
    func close() {
        timer?.invalidate()
        timer = nil
        panel.orderOut(nil)
        panel.close()
    }

    @objc private func pressed(_ sender: NSButton) {
        // A click the worker posted itself (a foreground route landing on the panel) is not the user.
        if let event = NSApp.currentEvent, [.leftMouseDown, .leftMouseUp].contains(event.type),
           event.cgEvent?.getIntegerValueField(.eventSourceUnixProcessID) == Int64(getpid()) { return }
        guard let raw = sender.identifier?.rawValue, let decision = Consent.Decision(rawValue: raw) else { return }
        onDecision(decision)
    }
    @objc private func manageApps() { ConsentApps.shared.show(activate: true) }
}
