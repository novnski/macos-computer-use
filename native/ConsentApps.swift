import AppKit

/// The Apps view (menu-bar item → Apps…): always-allowed, denied and restricted apps, installed
/// apps a category default denies or restricts, and this worker's session grants. The only place,
/// with the prompt, where consent choices change. Agents can read the same data (`consent`).
final class ConsentApps: NSObject, NSWindowDelegate {
    static let shared = ConsentApps()
    private var window: NSWindow?
    private let list = NSStackView()
    private var observer: NSObjectProtocol?
    var windowNumber: Int { window?.windowNumber ?? 0 }

    func makeMenuItem() -> NSMenuItem {
        let item = NSMenuItem(title: "Apps…", action: #selector(showFromMenu), keyEquivalent: "")
        item.target = self
        item.image = NSImage(systemSymbolName: "checkmark.shield", accessibilityDescription: nil)
        item.image?.isTemplate = true
        if #available(macOS 14.4, *) { item.subtitle = "Allowed, denied and restricted apps" }
        return item
    }
    @objc private func showFromMenu() { show(activate: true) }

    /// `activate` only for the user's own request (menu, prompt link). Tests show it without
    /// taking the user's focus.
    func show(activate: Bool) {
        if window == nil { build() }
        reload()
        guard let window = window else { return }
        if activate {
            NSApp.activate(ignoringOtherApps: true)
            window.makeKeyAndOrderFront(nil)
        } else {
            Consent.hideFromScreenInTests(window)
            window.orderFrontRegardless()
        }
    }

    private func build() {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 720, height: 560), styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false)
        window.title = "macOS Computer Use — Apps"
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.setAccessibilityIdentifier("consent-apps")
        window.minSize = NSSize(width: 600, height: 380)
        let intro = NSTextField(wrappingLabelWithString: "Your MCP client approves each use of macOS Computer Use, so app rules are off by default. Turn them on to be asked about new apps, deny apps and limit tiers. Agents can read these rules but never change them.")
        intro.font = .systemFont(ofSize: 12)
        intro.textColor = .secondaryLabelColor
        let ask = NSButton(checkboxWithTitle: "Use app rules: ask before new apps, deny apps, limit tiers, guard system shortcuts", target: self, action: #selector(toggleAsk(_:)))
        ask.setAccessibilityIdentifier("consent-setting-enforced")
        ask.state = Consent.shared.enforced ? .on : .off
        let elicitation = NSButton(checkboxWithTitle: "Accept answers from the agent's app (MCP elicitation) for Allow Once, Allow for This Session and Deny", target: self, action: #selector(toggleElicitation(_:)))
        elicitation.setAccessibilityIdentifier("consent-setting-elicitation")
        elicitation.state = Consent.shared.acceptsElicitation ? .on : .off
        let timeoutLabel = NSTextField(labelWithString: "Prompt waits")
        let timeout = NSSegmentedControl(labels: ["30 s", "60 s", "2 min", "5 min"], trackingMode: .selectOne, target: self, action: #selector(changeTimeout(_:)))
        timeout.setAccessibilityIdentifier("consent-setting-timeout")
        let hotkey = NSTextField(labelWithString: "Press \(AbortHotkey.shared.symbol) anywhere to stop all computer use.")
        hotkey.textColor = .secondaryLabelColor
        hotkey.font = .systemFont(ofSize: 11.5)
        let settings = NSStackView(views: [timeoutLabel, timeout])
        settings.spacing = 8
        list.orientation = .vertical
        list.alignment = .leading
        list.spacing = 6
        list.translatesAutoresizingMaskIntoConstraints = false
        let document = FlippedView()
        document.translatesAutoresizingMaskIntoConstraints = false
        document.addSubview(list)
        let scroll = NSScrollView()
        scroll.hasVerticalScroller = true
        scroll.drawsBackground = false
        scroll.documentView = document
        let stack = NSStackView(views: [intro, ask, elicitation, settings, hotkey, scroll])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 10
        stack.edgeInsets = NSEdgeInsets(top: 16, left: 18, bottom: 16, right: 18)
        stack.translatesAutoresizingMaskIntoConstraints = false
        let content = NSView()
        content.addSubview(stack)
        window.contentView = content
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: content.leadingAnchor), stack.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            stack.topAnchor.constraint(equalTo: content.topAnchor), stack.bottomAnchor.constraint(equalTo: content.bottomAnchor),
            scroll.leadingAnchor.constraint(equalTo: stack.leadingAnchor, constant: 18), scroll.trailingAnchor.constraint(equalTo: stack.trailingAnchor, constant: -18),
            intro.widthAnchor.constraint(equalTo: scroll.widthAnchor),
            document.leadingAnchor.constraint(equalTo: scroll.contentView.leadingAnchor), document.trailingAnchor.constraint(equalTo: scroll.contentView.trailingAnchor),
            document.topAnchor.constraint(equalTo: scroll.contentView.topAnchor),
            list.leadingAnchor.constraint(equalTo: document.leadingAnchor), list.trailingAnchor.constraint(equalTo: document.trailingAnchor),
            list.topAnchor.constraint(equalTo: document.topAnchor), list.bottomAnchor.constraint(equalTo: document.bottomAnchor),
        ])
        window.center()
        self.window = window
        self.timeoutControl = timeout
        self.elicitationBox = elicitation
        self.askBox = ask
        observer = NotificationCenter.default.addObserver(forName: Consent.changed, object: nil, queue: .main) { [weak self] _ in
            // After the control's own action returns: reload replaces every row.
            DispatchQueue.main.async { if self?.window?.isVisible == true { self?.reload() } }
        }
    }
    private var timeoutControl: NSSegmentedControl?
    private var elicitationBox: NSButton?
    private var askBox: NSButton?
    private let timeouts: [Double] = [30, 60, 120, 300]

    // MARK: Rows

    /// Installed apps whose category default denies or restricts them, so the user can see and
    /// change those defaults too. Read from Info.plist files only.
    private func installedDefaults() -> [ConsentTarget] {
        let home = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications").path
        let bases = ["/Applications", "/Applications/Utilities", "/System/Applications", "/System/Applications/Utilities", "/System/Library/CoreServices/Applications", home]
        var seen = Set<String>()
        var result: [ConsentTarget] = []
        for base in bases {
            for url in (try? FileManager.default.contentsOfDirectory(at: URL(fileURLWithPath: base), includingPropertiesForKeys: nil, options: [.skipsHiddenFiles])) ?? [] where url.pathExtension == "app" {
                let target = ConsentTarget.of(installed: url)
                guard seen.insert(target.key).inserted else { continue }
                let (category, _) = ConsentCategories.category(target, testMode: Consent.testMode)
                let (decision, tier) = ConsentCategories.defaults(category)
                if decision == .deny || tier != .full { result.append(target) }
            }
        }
        return result
    }

    func reload() {
        guard window != nil else { return }
        for view in list.arrangedSubviews { list.removeArrangedSubview(view); view.removeFromSuperview() }
        let consent = Consent.shared
        timeoutControl?.selectedSegment = timeouts.firstIndex(of: consent.promptSeconds) ?? 1
        elicitationBox?.state = consent.acceptsElicitation ? .on : .off
        askBox?.state = consent.enforced ? .on : .off
        var policies: [String: ConsentPolicy] = [:]
        for (key, row) in consent.storedApps { policies[key] = consent.policy(.of(key: key, name: row["name"] as? String)) }
        for target in installedDefaults() where policies[target.key] == nil { policies[target.key] = consent.policy(target) }
        let sorted = policies.values.sorted { $0.target.name.localizedCaseInsensitiveCompare($1.target.name) == .orderedAscending }
        section("Always allowed", sorted.filter { $0.decision == .always })
        section("Denied", sorted.filter { $0.decision == .deny })
        section("Ask first, restricted or changed", sorted.filter { $0.decision == .ask })
        var sessionRows: [NSView] = []
        for (session, grants) in consent.sessionGrants.sorted(by: { $0.key < $1.key }) {
            for (key, grant) in grants.sorted(by: { $0.key < $1.key }) {
                let text = NSTextField(labelWithString: "\(grant.name) — session \(session.prefix(8)) (\(grant.via))")
                let revoke = NSButton(title: "Revoke", target: self, action: #selector(revoke(_:)))
                revoke.bezelStyle = .rounded
                revoke.controlSize = .small
                revoke.identifier = NSUserInterfaceItemIdentifier("\(session)\n\(key)")
                revoke.setAccessibilityIdentifier("consent-revoke-\(key)")
                let row = NSStackView(views: [text, revoke])
                row.spacing = 8
                sessionRows.append(row)
            }
        }
        header("Allowed for a running session")
        if sessionRows.isEmpty { list.addArrangedSubview(caption("None")) }
        for row in sessionRows { list.addArrangedSubview(row) }
    }
    private func header(_ title: String) {
        let label = NSTextField(labelWithString: title)
        label.font = .systemFont(ofSize: 13, weight: .semibold)
        list.addArrangedSubview(label)
    }
    private func caption(_ text: String) -> NSTextField {
        let label = NSTextField(wrappingLabelWithString: text)
        label.font = .systemFont(ofSize: 11)
        label.textColor = .secondaryLabelColor
        return label
    }
    private func section(_ title: String, _ policies: [ConsentPolicy]) {
        header(title)
        if policies.isEmpty { list.addArrangedSubview(caption("None")); return }
        for policy in policies { list.addArrangedSubview(row(policy)) }
    }
    private func row(_ policy: ConsentPolicy) -> NSView {
        let target = policy.target
        let icon = NSImageView(image: target.url.map { NSWorkspace.shared.icon(forFile: $0.path) } ?? NSWorkspace.shared.icon(for: .applicationBundle))
        icon.image?.size = NSSize(width: 24, height: 24)
        icon.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([icon.widthAnchor.constraint(equalToConstant: 24), icon.heightAnchor.constraint(equalToConstant: 24)])
        let name = NSTextField(labelWithString: target.name)
        name.font = .systemFont(ofSize: 12.5, weight: .medium)
        name.setAccessibilityIdentifier("consent-name-\(target.key)")
        var detail = "\(target.bundleId ?? target.key) · \(policy.category.title)"
        if policy.decision != policy.defaultDecision || policy.tier != policy.defaultTier { detail += " · changed from default (\(policy.defaultDecision.rawValue), \(policy.defaultTier.title.lowercased()))" }
        let info = caption(detail + (policy.sentinel.map { "\n⚠︎ \($0)" } ?? ""))
        info.preferredMaxLayoutWidth = 300
        let text = NSStackView(views: [name, info])
        text.orientation = .vertical
        text.alignment = .leading
        text.spacing = 1
        let decision = NSSegmentedControl(labels: ["Ask", "Always", "Deny"], trackingMode: .selectOne, target: self, action: #selector(changeDecision(_:)))
        decision.selectedSegment = [ConsentStoredDecision.ask, .always, .deny].firstIndex(of: policy.decision) ?? 0
        decision.identifier = NSUserInterfaceItemIdentifier(target.key)
        decision.setAccessibilityIdentifier("consent-decision-\(target.key)")
        let tier = NSSegmentedControl(labels: ["Full", "Click", "Read"], trackingMode: .selectOne, target: self, action: #selector(changeTier(_:)))
        tier.selectedSegment = ConsentTier.allCases.firstIndex(of: policy.tier) ?? 0
        tier.identifier = NSUserInterfaceItemIdentifier(target.key)
        tier.setAccessibilityIdentifier("consent-tier-\(target.key)")
        let dangerous = NSButton(checkboxWithTitle: "System shortcuts and shell pipes", target: self, action: #selector(toggleDangerous(_:)))
        dangerous.state = policy.dangerousInputAllowed ? .on : .off
        dangerous.identifier = NSUserInterfaceItemIdentifier(target.key)
        dangerous.setAccessibilityIdentifier("consent-dangerous-\(target.key)")
        dangerous.controlSize = .small
        // Never capture: no screenshot, OCR, recording or thumbnail of this app (capture-privacy.md, item 25).
        let neverCapture = NSButton(checkboxWithTitle: "Never capture", target: self, action: #selector(toggleNeverCapture(_:)))
        neverCapture.state = CapturePrivacy.exclusion(target) != nil ? .on : .off
        neverCapture.identifier = NSUserInterfaceItemIdentifier(target.key)
        neverCapture.setAccessibilityIdentifier("consent-never-capture-\(target.key)")
        neverCapture.controlSize = .small
        let reset = NSButton(title: "Reset", target: self, action: #selector(reset(_:)))
        reset.bezelStyle = .rounded
        reset.controlSize = .small
        reset.identifier = NSUserInterfaceItemIdentifier(target.key)
        reset.setAccessibilityIdentifier("consent-reset-\(target.key)")
        reset.isEnabled = policy.userChanged
        let controls = NSStackView(views: [decision, tier])
        controls.spacing = 6
        let side = NSStackView(views: [controls, NSStackView(views: [neverCapture, dangerous, reset])])
        side.orientation = .vertical
        side.alignment = .trailing
        side.spacing = 4
        let row = NSStackView(views: [icon, text, NSView(), side])
        row.alignment = .top
        row.spacing = 10
        row.setAccessibilityIdentifier("consent-row-\(target.key)")
        row.translatesAutoresizingMaskIntoConstraints = false
        row.widthAnchor.constraint(greaterThanOrEqualToConstant: 640).isActive = true
        return row
    }

    // MARK: Changes (the user's only)

    private func key(_ sender: NSControl) -> String? { sender.identifier?.rawValue }
    private func policy(_ key: String) -> ConsentPolicy {
        Consent.shared.policy(.of(key: key, name: Consent.shared.storedApps[key]?["name"] as? String))
    }
    @objc private func changeDecision(_ sender: NSSegmentedControl) {
        guard let key = key(sender) else { return }
        let current = policy(key)
        let chosen = [ConsentStoredDecision.ask, .always, .deny][max(0, min(2, sender.selectedSegment))]
        Consent.shared.setApp(key, name: current.target.name, path: current.target.url?.path) { row in
            row["decision"] = chosen == current.defaultDecision ? nil : chosen.rawValue
        }
    }
    @objc private func changeTier(_ sender: NSSegmentedControl) {
        guard let key = key(sender) else { return }
        let current = policy(key)
        let chosen = ConsentTier.allCases[max(0, min(2, sender.selectedSegment))]
        Consent.shared.setApp(key, name: current.target.name, path: current.target.url?.path) { row in
            row["tier"] = chosen == current.defaultTier ? nil : chosen.rawValue
        }
    }
    @objc private func toggleDangerous(_ sender: NSButton) {
        guard let key = key(sender) else { return }
        let current = policy(key)
        Consent.shared.setApp(key, name: current.target.name, path: current.target.url?.path) { row in
            row["dangerousInput"] = sender.state == .on ? true : nil
        }
    }
    @objc private func toggleNeverCapture(_ sender: NSButton) {
        guard let key = key(sender) else { return }
        let current = policy(key)
        let byDefault = [ConsentCategory.passwordManager, .keychain].contains(current.category)
        Consent.shared.setApp(key, name: current.target.name, path: current.target.url?.path) { row in
            let wanted = sender.state == .on
            row["neverCapture"] = wanted == byDefault ? nil : wanted
        }
    }
    @objc private func reset(_ sender: NSButton) {
        guard let key = key(sender) else { return }
        Consent.shared.setApp(key, name: nil, path: nil) { row in row = [:] }
    }
    @objc private func revoke(_ sender: NSButton) {
        guard let parts = sender.identifier?.rawValue.split(separator: "\n", maxSplits: 1).map(String.init), parts.count == 2 else { return }
        Consent.shared.revoke(session: parts[0], key: parts[1])
    }
    @objc private func toggleAsk(_ sender: NSButton) { Consent.shared.write(Consent.enforcedKey, sender.state == .on) }
    @objc private func toggleElicitation(_ sender: NSButton) { Consent.shared.write(Consent.elicitationKey, sender.state == .on) }
    @objc private func changeTimeout(_ sender: NSSegmentedControl) {
        Consent.shared.write(Consent.promptSecondsKey, timeouts[max(0, min(timeouts.count - 1, sender.selectedSegment))])
    }
}

private final class FlippedView: NSView { override var isFlipped: Bool { true } }
