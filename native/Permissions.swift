import AppKit
import ScreenCaptureKit
import ApplicationServices

final class PermissionAppIcon: NSImageView, NSDraggingSource {
    var onDragEnded: (() -> Void)?
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func resetCursorRects() { addCursorRect(bounds, cursor: .openHand) }
    override func mouseDown(with event: NSEvent) {
        let item = NSDraggingItem(pasteboardWriter: Bundle.main.bundleURL as NSURL)
        item.setDraggingFrame(bounds, contents: image)
        beginDraggingSession(with: [item], event: event, source: self)
    }
    func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation { .copy }
    func draggingSession(_ session: NSDraggingSession, endedAt point: NSPoint, operation: NSDragOperation) { onDragEnded?() }
}

final class PermissionHelperPanel: NSPanel {
    var onDismiss: (() -> Void)?
    override func close() { super.close(); let handler = onDismiss; onDismiss = nil; handler?() }
}

/// A rounded, bordered surface that follows the current appearance.
final class SetupCard: NSView {
    var fill: NSColor = .controlBackgroundColor { didSet { needsDisplay = true } }
    var border = true { didSet { needsDisplay = true } }
    override var wantsUpdateLayer: Bool { true }
    override init(frame: NSRect) { super.init(frame: frame); wantsLayer = true; layer?.cornerRadius = 10; layer?.borderWidth = 1 }
    required init?(coder: NSCoder) { nil }
    override func updateLayer() {
        layer?.backgroundColor = fill.cgColor
        layer?.borderColor = border ? NSColor.separatorColor.cgColor : NSColor.clear.cgColor
    }
}

/// Live state of the optional Chrome bridge, from the most to the least specific cause.
enum ChromeStatus: Equatable {
    case checking, chromeMissing, bridgeMissing, chromeNotRunning, notConnected
    case connected(browser: String)
}

/// Where setup reads state. Live by default; the UI preview harness substitutes fixed values and
/// suppresses every system side effect (prompts, Settings, Chrome, relaunch).
struct SetupEnvironment {
    var accessibility: () -> Bool = { AXIsProcessTrusted() }
    var screenRecording: () -> Bool = { CGPreflightScreenCaptureAccess() }
    var chrome: () async -> ChromeStatus = { await ChromiumBrowser.probe() }
    /// What ScreenCaptureKit last answered; reading it never calls ScreenCaptureKit.
    var screenCapture: () -> ScreenCaptureConsent.Snapshot = { ScreenCaptureConsent.shared.snapshot }
    /// One bounded ScreenCaptureKit query, run only when the window opens (and no refusal is known)
    /// or when the user asks.
    var recheckScreenCapture: (@escaping (ScreenCaptureConsent.Snapshot) -> Void) -> Void = { ScreenCaptureConsent.shared.recheck(completion: $0) }
    var previewLabel: String?
    /// Paste from Other Apps as AppKit reports it (macOS 15.4+). Never reads clipboard content.
    var pasteboard: () -> PasteboardPrivacy.Behavior = { PasteboardPrivacy.current }
    /// Passive evidence of screen access granted outside Screen Recording (Remote Desktop).
    var windowTitles: () -> ScreenAccessStatus.Titles = { ScreenAccessStatus.otherAppWindowTitles() }
    /// Installed Chromium browsers (native/Browsers.swift); fixed in the preview.
    var browsers: () -> [ChromiumBrowser] = { ChromiumBrowser.installed }
}

private final class StatusRow: NSView {
    let tile = NSImageView()
    let title = NSTextField(labelWithString: "")
    let badge = NSTextField(labelWithString: "")
    let detail = NSTextField(wrappingLabelWithString: "")
    let stateIcon = NSImageView()
    let spinner = NSProgressIndicator()
    let state = NSTextField(wrappingLabelWithString: "")
    let action = NSButton(title: "", target: nil, action: nil)
    let secondary = NSButton(title: "", target: nil, action: nil)
    /// The row's width inside its card; wrapping text gets whatever the buttons leave.
    static let width: CGFloat = 516
    init(icon: NSImage?, tint: NSColor?, title text: String, badge badgeText: String?, detail detailText: String) {
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        tile.image = icon
        tile.imageScaling = .scaleProportionallyUpOrDown
        if let tint = tint {
            tile.wantsLayer = true; tile.layer?.cornerRadius = 7; tile.layer?.backgroundColor = tint.cgColor
            tile.contentTintColor = .white
            tile.symbolConfiguration = .init(pointSize: 15, weight: .semibold)
            tile.imageScaling = .scaleNone
        }
        tile.setAccessibilityElement(false)
        title.stringValue = text
        title.font = .systemFont(ofSize: 14, weight: .semibold)
        badge.stringValue = badgeText ?? ""
        badge.isHidden = badgeText == nil
        badge.font = .systemFont(ofSize: 10.5, weight: .medium)
        badge.textColor = .secondaryLabelColor
        detail.stringValue = detailText
        detail.font = .systemFont(ofSize: 12.5)
        detail.textColor = .secondaryLabelColor
        stateIcon.imageScaling = .scaleProportionallyDown
        stateIcon.symbolConfiguration = .init(pointSize: 12, weight: .semibold)
        stateIcon.setAccessibilityElement(false)
        spinner.style = .spinning; spinner.controlSize = .small; spinner.isDisplayedWhenStopped = false
        state.font = .systemFont(ofSize: 12, weight: .medium)
        action.bezelStyle = .push; action.controlSize = .regular
        secondary.bezelStyle = .push; secondary.controlSize = .regular; secondary.isHidden = true
        let titleLine = NSStackView(views: [title, badge]); titleLine.spacing = 6; titleLine.alignment = .firstBaseline
        let stateLine = NSStackView(views: [stateIcon, spinner, state]); stateLine.spacing = 5; stateLine.alignment = .centerY
        let text = NSStackView(views: [titleLine, detail, stateLine]); text.orientation = .vertical; text.alignment = .leading; text.spacing = 3
        text.setCustomSpacing(7, after: detail)
        let buttons = NSStackView(views: [action, secondary]); buttons.spacing = 6; buttons.orientation = .vertical; buttons.alignment = .trailing
        for view in [tile, text, buttons] { view.translatesAutoresizingMaskIntoConstraints = false; addSubview(view) }
        NSLayoutConstraint.activate([
            tile.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 16), tile.topAnchor.constraint(equalTo: topAnchor, constant: 15),
            tile.widthAnchor.constraint(equalToConstant: 30), tile.heightAnchor.constraint(equalToConstant: 30),
            text.leadingAnchor.constraint(equalTo: tile.trailingAnchor, constant: 13), text.topAnchor.constraint(equalTo: topAnchor, constant: 14),
            text.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -14),
            buttons.leadingAnchor.constraint(greaterThanOrEqualTo: text.trailingAnchor, constant: 12),
            buttons.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -16), buttons.centerYAnchor.constraint(equalTo: centerYAnchor),
            stateIcon.widthAnchor.constraint(equalToConstant: 14), stateIcon.heightAnchor.constraint(equalToConstant: 14),
        ])
        layoutText()
        text.setContentHuggingPriority(.defaultLow, for: .horizontal)
        buttons.setContentCompressionResistancePriority(.required, for: .horizontal)
    }
    required init?(coder: NSCoder) { nil }
    enum Tone { case ok, neutral, waiting, warning, error }
    func layoutText() {
        let buttons = [action, secondary].filter { !$0.isHidden }.map { $0.intrinsicContentSize.width }.max() ?? -12
        let width = StatusRow.width - 59 - 16 - 12 - buttons
        detail.preferredMaxLayoutWidth = width
        state.preferredMaxLayoutWidth = width - 19
    }
    func set(_ tone: Tone, _ text: String) {
        state.stringValue = text
        let symbols: [Tone: (String, NSColor)] = [.ok: ("checkmark.circle.fill", .systemGreen), .neutral: ("circle.dashed", .secondaryLabelColor), .warning: ("exclamationmark.triangle.fill", .systemOrange), .error: ("xmark.octagon.fill", .systemRed)]
        spinner.isHidden = tone != .waiting
        if tone == .waiting { stateIcon.isHidden = true; spinner.startAnimation(nil) }
        else { spinner.stopAnimation(nil); stateIcon.isHidden = false; stateIcon.image = NSImage(systemSymbolName: symbols[tone]!.0, accessibilityDescription: nil); stateIcon.contentTintColor = symbols[tone]!.1 }
        state.textColor = tone == .ok ? .systemGreen : tone == .warning ? .systemOrange : tone == .error ? .systemRed : .secondaryLabelColor
    }
    func button(_ title: String?, primary: Bool = false) {
        action.isHidden = title == nil
        action.title = title ?? ""
        action.keyEquivalent = ""
        action.bezelColor = primary ? .controlAccentColor : nil
        action.isEnabled = true
        layoutText()
    }
}

final class PermissionSetup: NSObject, NSWindowDelegate, NSApplicationDelegate {
    static let shared = PermissionSetup()
    enum Page: String { case permissions, chrome, ready }
    var environment = SetupEnvironment()
    private(set) var window: NSWindow?
    private var accessory: NSPanel?
    private var accessoryStatus: NSTextField?
    private var timer: Timer?
    private var browserTask: Task<Void, Never>?
    private var observers: [NSObjectProtocol] = []
    private(set) var page: Page = .permissions
    private var history: [Page] = []
    private var granted = [false, false]
    private var lastGranted: [Bool]?
    private var consent = ScreenCaptureConsent.Snapshot(state: .unknown, unconfirmed: false)
    private var rechecking = false
    private var recheckedAt: Date?
    private var probedAt: Date?
    private(set) var chrome: ChromeStatus = .checking
    private var wasConnected = false
    private var chromeCheckedAt: Date?
    private var manualCheck = false
    private var pending: [Int: Date] = [:]
    private var returnedWithoutGrant: Set<Int> = []
    private var revoked: Set<Int> = []
    /// Screen Recording is allowed in System Settings, but this process cannot use it until it
    /// reopens (ScreenAccessRestart.swift). `reopening` once the reopen is under way.
    private var restartPending = false
    private var reopening = false
    private var restartProbe: (running: Bool, at: Date?) = (false, nil)
    var isShowing: Bool { window?.isVisible == true }
    private var hiddenForHelper = false
    private var notice: (text: String, tone: StatusRow.Tone)?
    private var rowErrors: [Int: String] = [:]
    private var accessoryPermission: Int?
    private var transitioningAccessory = false
    private var accessorySize = NSSize(width: 320, height: 250)
    private var sourceFrame: NSRect?
    private let anchors = ["Privacy_Accessibility", "Privacy_ScreenCapture"]
    private let names = ["Accessibility", "Screen Recording"]
    private let waitLimit: TimeInterval = 60
    // Views
    private let content = NSStackView()
    private let titleLabel = NSTextField(labelWithString: "")
    private let subtitleLabel = NSTextField(wrappingLabelWithString: "")
    private let stepLabel = NSTextField(labelWithString: "")
    private let previewBadge = NSTextField(labelWithString: "")
    private let pageHost = NSView()
    /// Design 2C: the step sidebar and the looping scene above each page (SetupScenes.swift).
    private let scene = SetupSceneModel()
    private static let width: CGFloat = 820
    private var pages: [Page: NSView] = [:]
    private var rows: [StatusRow] = []
    private var chromeRow: StatusRow!
    /// Optional Paste from Other Apps rows; nil where macOS has no such setting (before 15.4).
    private var pasteRow: StatusRow?
    private var pasteSummary: StatusRow?
    private var pasteError: String?
    private(set) var pasteSettingsRequests = 0
    private var chromeSteps: NSStackView!
    private var chromeCheck: NSButton!
    private var dragHelp: NSView!
    private var summary: [StatusRow] = []
    private let noticeView = NSStackView()
    private let noticeIcon = NSImageView()
    private let noticeText = NSTextField(wrappingLabelWithString: "")
    private let footerHint = NSTextField(labelWithString: "")
    private let leading = NSButton(title: "", target: nil, action: nil)
    private let primary = NSButton(title: "", target: nil, action: nil)
    private var browserConfig: [String: String] {
        let url = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/macOS Computer Use MCP/browser-setup.json")
        guard let data = try? Data(contentsOf: url) else { return [:] }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: String] ?? [:]
    }
    private var preview: Bool { environment.previewLabel != nil }
    private var chromeSkipped: Bool {
        get { UserDefaults.standard.bool(forKey: "setupChromeSkipped") }
        set { UserDefaults.standard.set(newValue, forKey: "setupChromeSkipped") }
    }
    /// Screen Recording as the user experiences it. The stored grant alone is not enough: macOS can
    /// hold ScreenCaptureKit behind a pending confirmation, and an unanswered check proves nothing.
    enum ScreenState: String { case missing, checking, declined, unconfirmed, ok }
    private var screen: ScreenState {
        if !granted[1] { return .missing }
        if consent.state == .declined || consent.confirmationShowing { return .declined }
        if rechecking && consent.state != .ok { return .checking }
        if consent.unconfirmed { return .unconfirmed }
        return .ok
    }
    private var confirmationPending: Bool { screen == .declined || screen == .unconfirmed }
    /// Known not ready: leaves the summary and keeps Continue/Done off.
    private var blocked: Bool { !granted[0] || [.missing, .declined, .unconfirmed].contains(screen) }
    private var ready: Bool { !blocked && screen != .checking }
    private var reduceMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

    /// A test worker ignores reopen events: another checkout's `open` of the shared staged bundle
    /// must not bring its setup window in front of the user.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if TestWorker.flagged { return false }
        show(); return true
    }
    @objc func show() {
        let opening = window?.isVisible != true && !hiddenForHelper
        hiddenForHelper = false
        if window == nil { build() }
        granted = [environment.accessibility(), environment.screenRecording()]
        lastGranted = granted
        consent = environment.screenCapture()
        if opening {
            notice = nil; rowErrors = [:]; history = []; revoked = []
            if case .connected = chrome {} else { chrome = .checking }
            // Chrome is optional and checked asynchronously; the summary shows its live state.
            // One ScreenCaptureKit check per opening (skipped within a minute of a confirmation), never
            // from the poll, and none when a refusal is already known: only Check Again or real capture retries.
            let confirmedRecently = consent.state == .ok && probedAt.map { Date().timeIntervalSince($0) < 60 } == true
            if granted[1], consent.state != .declined, !confirmedRecently { probedAt = Date(); recheckScreenCapture(requested: false) }
            page = blocked ? .permissions : .ready
        }
        render(animated: false)
        if TestWorker.flagged {
            // Suites read the setup window through Accessibility; it never takes the foreground.
            window?.orderFrontRegardless()
        } else {
            window?.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
        }
        updateSceneClock()
        timer?.invalidate()
        let timer = Timer(timeInterval: 1, repeats: true) { [weak self] _ in self?.refresh() }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
        if observers.isEmpty {
            let center = NSWorkspace.shared.notificationCenter
            observers.append(NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in self?.cameBack() })
            // The scene animates only while the window can be seen.
            observers.append(NotificationCenter.default.addObserver(forName: NSWindow.didChangeOcclusionStateNotification, object: window, queue: .main) { [weak self] _ in self?.updateSceneClock() })
            observers.append(center.addObserver(forName: NSWorkspace.didTerminateApplicationNotification, object: nil, queue: .main) { [weak self] note in
                guard (note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication)?.bundleIdentifier == "com.apple.systempreferences" else { return }
                self?.settingsClosed()
            })
        }
        checkBrowser()
    }

    // MARK: Building

    private func label(_ text: String, size: CGFloat = 13, weight: NSFont.Weight = .regular, color: NSColor = .labelColor) -> NSTextField {
        let label = NSTextField(wrappingLabelWithString: text)
        label.font = .systemFont(ofSize: size, weight: weight)
        label.textColor = color
        return label
    }
    private func appIcon(_ size: CGFloat) -> PermissionAppIcon {
        let icon = PermissionAppIcon(frame: NSRect(x: 0, y: 0, width: size, height: size))
        icon.image = NSWorkspace.shared.icon(forFile: Bundle.main.bundlePath)
        icon.imageScaling = .scaleProportionallyUpOrDown
        icon.setAccessibilityLabel("macOS Computer Use Worker app. Drag into the System Settings list.")
        icon.toolTip = "Drag macOS Computer Use Worker into the permission list"
        icon.translatesAutoresizingMaskIntoConstraints = false
        icon.widthAnchor.constraint(equalToConstant: size).isActive = true
        icon.heightAnchor.constraint(equalToConstant: size).isActive = true
        icon.onDragEnded = { [weak self] in self?.refresh() }
        return icon
    }
    private func button(_ title: String, _ action: Selector) -> NSButton {
        let button = NSButton(title: title, target: self, action: action)
        button.bezelStyle = .push
        return button
    }
    private func card(_ views: [NSView]) -> SetupCard {
        let card = SetupCard()
        card.translatesAutoresizingMaskIntoConstraints = false
        let stack = NSStackView(); stack.orientation = .vertical; stack.spacing = 0; stack.translatesAutoresizingMaskIntoConstraints = false
        for (index, view) in views.enumerated() {
            if index > 0 {
                let line = NSBox(); line.boxType = .separator; line.translatesAutoresizingMaskIntoConstraints = false
                stack.addArrangedSubview(line)
                line.leadingAnchor.constraint(equalTo: stack.leadingAnchor, constant: 59).isActive = true
                line.trailingAnchor.constraint(equalTo: stack.trailingAnchor).isActive = true
            }
            stack.addArrangedSubview(view)
            view.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
        }
        card.addSubview(stack)
        NSLayoutConstraint.activate([stack.leadingAnchor.constraint(equalTo: card.leadingAnchor), stack.trailingAnchor.constraint(equalTo: card.trailingAnchor), stack.topAnchor.constraint(equalTo: card.topAnchor), stack.bottomAnchor.constraint(equalTo: card.bottomAnchor)])
        return card
    }
    private func vertical(_ views: [NSView], spacing: CGFloat) -> NSStackView {
        let stack = NSStackView(views: views); stack.orientation = .vertical; stack.alignment = .leading; stack.spacing = spacing
        stack.translatesAutoresizingMaskIntoConstraints = false
        for view in views where view is SetupCard { view.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true }
        return stack
    }
    private func build() {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 580, height: 520), styleMask: [.titled, .closable, .fullSizeContentView], backing: .buffered, defer: false)
        window.title = "Set up macOS Computer Use"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.isMovableByWindowBackground = true
        window.isReleasedWhenClosed = false; window.delegate = self
        let root = NSVisualEffectView(); root.material = .windowBackground; root.blendingMode = .behindWindow; root.state = .followsWindowActiveState
        window.contentView = root
        content.orientation = .vertical; content.alignment = .leading; content.spacing = 18; content.translatesAutoresizingMaskIntoConstraints = false
        let sidebar = scene.makeSidebar()
        sidebar.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(sidebar)
        root.addSubview(content)
        NSLayoutConstraint.activate([sidebar.leadingAnchor.constraint(equalTo: root.leadingAnchor), sidebar.topAnchor.constraint(equalTo: root.topAnchor), sidebar.bottomAnchor.constraint(equalTo: root.bottomAnchor), sidebar.widthAnchor.constraint(equalToConstant: 236),
                                     content.leadingAnchor.constraint(equalTo: sidebar.trailingAnchor, constant: 24), content.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -28), content.topAnchor.constraint(equalTo: root.topAnchor, constant: 44), content.bottomAnchor.constraint(equalTo: root.bottomAnchor, constant: -22), root.widthAnchor.constraint(equalToConstant: PermissionSetup.width)])
        let sceneView = scene.makeScene()
        sceneView.translatesAutoresizingMaskIntoConstraints = false
        content.addArrangedSubview(sceneView)
        sceneView.widthAnchor.constraint(equalTo: content.widthAnchor).isActive = true
        sceneView.heightAnchor.constraint(equalToConstant: 176).isActive = true
        // Header
        stepLabel.font = .systemFont(ofSize: 11, weight: .semibold); stepLabel.textColor = .secondaryLabelColor
        previewBadge.font = .systemFont(ofSize: 11, weight: .bold); previewBadge.textColor = .white; previewBadge.wantsLayer = true
        previewBadge.layer?.backgroundColor = NSColor.systemPink.cgColor; previewBadge.layer?.cornerRadius = 4; previewBadge.isHidden = true
        titleLabel.font = .systemFont(ofSize: 22, weight: .bold)
        subtitleLabel.font = .systemFont(ofSize: 13); subtitleLabel.textColor = .secondaryLabelColor; subtitleLabel.preferredMaxLayoutWidth = 500
        let stepLine = NSStackView(views: [stepLabel, previewBadge]); stepLine.spacing = 8
        let titles = vertical([stepLine, titleLabel, subtitleLabel], spacing: 4); titles.setCustomSpacing(6, after: titleLabel)
        // The app icon lives in the sidebar now.
        let header = NSStackView(views: [titles]); header.spacing = 16; header.alignment = .centerY
        content.addArrangedSubview(header)
        // Pages
        pageHost.translatesAutoresizingMaskIntoConstraints = false
        content.addArrangedSubview(pageHost)
        pageHost.widthAnchor.constraint(equalTo: content.widthAnchor).isActive = true
        pages[.permissions] = buildPermissions()
        pages[.chrome] = buildChrome()
        pages[.ready] = buildReady()
        // Notice
        noticeIcon.symbolConfiguration = .init(pointSize: 13, weight: .semibold); noticeIcon.setAccessibilityElement(false)
        noticeText.font = .systemFont(ofSize: 12.5); noticeText.preferredMaxLayoutWidth = 480
        noticeView.setViews([noticeIcon, noticeText], in: .leading); noticeView.spacing = 7; noticeView.alignment = .firstBaseline
        content.addArrangedSubview(noticeView)
        // Footer
        let line = NSBox(); line.boxType = .separator; line.translatesAutoresizingMaskIntoConstraints = false
        content.addArrangedSubview(line); line.widthAnchor.constraint(equalTo: content.widthAnchor).isActive = true
        content.setCustomSpacing(14, after: line)
        for button in [leading, primary] { button.bezelStyle = .push; button.target = self; button.controlSize = .large }
        leading.action = #selector(leadingPressed); primary.action = #selector(primaryPressed)
        footerHint.font = .systemFont(ofSize: 12); footerHint.textColor = .secondaryLabelColor
        let footer = NSStackView(); footer.spacing = 10
        footer.setViews([leading], in: .leading); footer.setViews([footerHint, primary], in: .trailing)
        footer.translatesAutoresizingMaskIntoConstraints = false
        content.addArrangedSubview(footer); footer.widthAnchor.constraint(equalTo: content.widthAnchor).isActive = true
        self.window = window
        window.center()
    }
    private func buildPermissions() -> NSView {
        let accessibility = StatusRow(icon: NSImage(systemSymbolName: "accessibility", accessibilityDescription: nil), tint: .systemBlue, title: "Accessibility", badge: "REQUIRED", detail: "Read controls and use apps for your agent.")
        let screen = StatusRow(icon: NSImage(systemSymbolName: "rectangle.dashed.badge.record", accessibilityDescription: nil), tint: .systemPurple, title: "Screen Recording", badge: "REQUIRED", detail: "See app windows. macOS shows its sharing indicator while it captures.")
        rows = [accessibility, screen]
        for (index, row) in rows.enumerated() {
            row.action.tag = index; row.action.target = self; row.action.action = #selector(rowAction(_:))
            row.secondary.tag = index; row.secondary.target = self; row.secondary.action = #selector(rowSecondary(_:))
            row.action.setAccessibilityLabel("\(names[index]) settings")
        }
        let reveal = NSButton(title: "Show in Finder", target: self, action: #selector(revealApp)); reveal.bezelStyle = .push; reveal.controlSize = .small
        let help = label("macOS Computer Use Worker missing from the list? Drag this icon into it, then turn on its switch.", size: 12, color: .secondaryLabelColor)
        help.preferredMaxLayoutWidth = 330
        let helpLine = NSStackView(views: [appIcon(32), help, reveal]); helpLine.spacing = 10; helpLine.alignment = .centerY
        helpLine.edgeInsets = NSEdgeInsets(top: 0, left: 4, bottom: 0, right: 0)
        dragHelp = helpLine
        var permissionRows: [NSView] = rows
        if environment.pasteboard() != .notApplicable {
            let paste = StatusRow(icon: NSImage(systemSymbolName: "doc.on.clipboard", accessibilityDescription: nil), tint: .systemTeal, title: "Paste from Other Apps", badge: "OPTIONAL", detail: "Lets formatted paste keep your clipboard and browser tabs read it without asking each time.")
            paste.action.target = self; paste.action.action = #selector(openPasteSettings)
            pasteRow = paste
            permissionRows.append(paste)
        }
        return vertical([card(permissionRows), helpLine], spacing: 14)
    }
    private func buildChrome() -> NSView {
        let browsers = environment.browsers()
        let chromeIcon = preview ? nil : browsers.first?.icon
        chromeRow = StatusRow(icon: chromeIcon ?? NSImage(systemSymbolName: "globe", accessibilityDescription: nil), tint: chromeIcon == nil ? .systemTeal : nil, title: ChromiumBrowser.listName(browsers), badge: "OPTIONAL", detail: "Let your agent work in background tabs while you keep browsing.")
        chromeRow.action.target = self; chromeRow.action.action = #selector(chromeAction)
        let steps = [("1", "Open the browser’s Extensions page and turn on Developer mode."), ("2", "Click Load unpacked and choose the macOS Computer Use extension folder."), ("3", "Repeat in each browser your agent should use. Setup confirms the live connection here.")].map { number, text -> NSView in
            let digit = NSTextField(labelWithString: number); digit.font = .monospacedDigitSystemFont(ofSize: 11, weight: .bold); digit.alignment = .center; digit.textColor = .secondaryLabelColor
            let badge = SetupCard(); badge.layer?.cornerRadius = 10; badge.fill = .quaternaryLabelColor; badge.border = false
            badge.translatesAutoresizingMaskIntoConstraints = false; digit.translatesAutoresizingMaskIntoConstraints = false
            badge.addSubview(digit)
            NSLayoutConstraint.activate([badge.widthAnchor.constraint(equalToConstant: 20), badge.heightAnchor.constraint(equalToConstant: 20), digit.centerXAnchor.constraint(equalTo: badge.centerXAnchor), digit.centerYAnchor.constraint(equalTo: badge.centerYAnchor)])
            let line = label(text, size: 12.5); line.preferredMaxLayoutWidth = 400
            let row = NSStackView(views: [badge, line]); row.spacing = 10; row.alignment = .centerY
            return row
        }
        let open = button("Open Extensions", #selector(openExtensions))
        let folder = button("Show Extension Folder", #selector(revealExtension))
        chromeCheck = button("Check Again", #selector(checkBrowserNow))
        let actions = NSStackView(views: [open, folder, chromeCheck]); actions.spacing = 8
        chromeSteps = vertical(steps + [actions], spacing: 10)
        chromeSteps.setCustomSpacing(14, after: steps.last!)
        chromeSteps.edgeInsets = NSEdgeInsets(top: 14, left: 59, bottom: 16, right: 16)
        return vertical([card([chromeRow, chromeSteps])], spacing: 0)
    }
    private func buildReady() -> NSView {
        summary = [
            StatusRow(icon: NSImage(systemSymbolName: "accessibility", accessibilityDescription: nil), tint: .systemBlue, title: "Accessibility", badge: nil, detail: "Use apps and read their controls."),
            StatusRow(icon: NSImage(systemSymbolName: "rectangle.dashed.badge.record", accessibilityDescription: nil), tint: .systemPurple, title: "Screen Recording", badge: nil, detail: "See app windows."),
            StatusRow(icon: (preview ? nil : environment.browsers().first?.icon) ?? NSImage(systemSymbolName: "globe", accessibilityDescription: nil), tint: nil, title: ChromiumBrowser.listName(environment.browsers()), badge: "OPTIONAL", detail: "Background tabs."),
        ]
        summary[2].action.target = self; summary[2].action.action = #selector(goToChrome)
        var summaryRows: [NSView] = summary
        if environment.pasteboard() != .notApplicable {
            let paste = StatusRow(icon: NSImage(systemSymbolName: "doc.on.clipboard", accessibilityDescription: nil), tint: .systemTeal, title: "Paste from Other Apps", badge: "OPTIONAL", detail: "Read the clipboard without asking.")
            paste.action.target = self; paste.action.action = #selector(openPasteSettings)
            pasteSummary = paste
            summaryRows.append(paste)
        }
        let tipIcon = NSImageView(image: NSImage(systemSymbolName: "menubar.arrow.up.rectangle", accessibilityDescription: nil) ?? NSImage()); tipIcon.contentTintColor = .secondaryLabelColor
        let tip = label("While your agent works, macOS Computer Use appears in the menu bar. Use it to pause, stop everything, or stop using a single app.", size: 12, color: .secondaryLabelColor)
        tip.preferredMaxLayoutWidth = 470
        let tipLine = NSStackView(views: [tipIcon, tip]); tipLine.spacing = 8; tipLine.alignment = .firstBaseline
        tipLine.edgeInsets = NSEdgeInsets(top: 0, left: 4, bottom: 0, right: 0)
        return vertical([card(summaryRows), tipLine], spacing: 14)
    }

    // MARK: Rendering

    private var chromeConnected: Bool { if case .connected = chrome { return true }; return false }
    private func waiting(_ index: Int) -> Bool { pending[index].map { Date().timeIntervalSince($0) < waitLimit } ?? false }
    private func show(page next: Page, remember: Bool = true) {
        guard next != page else { render(animated: true); return }
        if remember { history.append(page) }
        page = next
        notice = nil
        render(animated: true)
    }
    private func render(animated: Bool) {
        guard let window = window else { return }
        previewBadge.isHidden = environment.previewLabel == nil
        previewBadge.stringValue = environment.previewLabel.map { " PREVIEW · \($0) " } ?? ""
        switch page {
        case .permissions:
            stepLabel.stringValue = "STEP 1 OF 2 · REQUIRED"
            titleLabel.stringValue = "Allow access to your Mac"
            subtitleLabel.stringValue = "Your agent needs both permissions to see and use apps. You can pause or stop it from the menu bar at any time."
        case .chrome:
            stepLabel.stringValue = "STEP 2 OF 2 · OPTIONAL"
            titleLabel.stringValue = "Connect your browser"
            subtitleLabel.stringValue = "Browser control is optional. Skip it if your agent only needs Mac apps."
        case .ready:
            stepLabel.stringValue = "SETUP COMPLETE"
            titleLabel.stringValue = chromeConnected ? "macOS Computer Use is ready" : "Your Mac is ready"
            subtitleLabel.stringValue = chromeConnected ? "Your agent can use Mac apps and work in browser tabs." : "Your agent can use Mac apps. No browser is connected."
        }
        updateScene()
        renderRows()
        renderChrome()
        renderSummary()
        renderPaste()
        renderFooter()
        if let notice = notice {
            noticeView.isHidden = false
            noticeText.stringValue = notice.text
            let symbol = notice.tone == .error ? "xmark.octagon.fill" : notice.tone == .warning ? "exclamationmark.triangle.fill" : notice.tone == .ok ? "checkmark.circle.fill" : "info.circle.fill"
            noticeIcon.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
            noticeIcon.contentTintColor = notice.tone == .error ? .systemRed : notice.tone == .warning ? .systemOrange : notice.tone == .ok ? .systemGreen : .secondaryLabelColor
        } else { noticeView.isHidden = true }
        let view = pages[page]!
        if view.superview !== pageHost {
            let old = pageHost.subviews.first
            view.translatesAutoresizingMaskIntoConstraints = false
            view.alphaValue = animated && !reduceMotion ? 0 : 1
            pageHost.addSubview(view)
            NSLayoutConstraint.activate([view.leadingAnchor.constraint(equalTo: pageHost.leadingAnchor), view.trailingAnchor.constraint(equalTo: pageHost.trailingAnchor), view.topAnchor.constraint(equalTo: pageHost.topAnchor), view.bottomAnchor.constraint(equalTo: pageHost.bottomAnchor)])
            old?.removeFromSuperview()
            if animated && !reduceMotion { NSAnimationContext.runAnimationGroup { context in context.duration = 0.18; view.animator().alphaValue = 1 } }
        }
        resize(window, animated: animated)
    }
    private func resize(_ window: NSWindow, animated: Bool) {
        guard let root = window.contentView else { return }
        root.layoutSubtreeIfNeeded()
        let height = max(560, content.fittingSize.height + 44 + 22)
        var frame = window.frameRect(forContentRect: NSRect(origin: .zero, size: NSSize(width: PermissionSetup.width, height: height)))
        guard abs(frame.height - window.frame.height) > 0.5 else { return }
        frame.origin = NSPoint(x: window.frame.minX, y: window.frame.maxY - frame.height)
        window.setFrame(frame, display: true, animate: animated && window.isVisible && !reduceMotion)
    }
    /// Which scene and step states the 2C sidebar and scene show for the current page and grants.
    private func updateScene() {
        let screenDone = !blocked && granted[1]
        switch page {
        case .permissions: scene.kind = granted[0] ? .screen : .accessibility
        case .chrome: scene.kind = .browser
        case .ready: scene.kind = .ready
        }
        scene.steps = [
            granted[0] ? .done : (page == .permissions ? .current : .pending),
            screenDone ? .done : (page == .permissions && granted[0] ? .current : .pending),
            chromeConnected ? .done : page == .chrome ? .current : (chromeSkipped ? .skipped : .pending),
            page == .ready ? .current : .pending,
        ]
    }
    private func updateSceneClock() {
        guard let window = window else { scene.running = false; return }
        scene.running = window.isVisible && window.occlusionState.contains(.visible) && !reduceMotion && !preview
    }
    private func renderRows() {
        for (index, row) in rows.enumerated() {
            let name = names[index]
            row.secondary.isHidden = true
            let unanswered = returnedWithoutGrant.contains(index) || pending[index] != nil && !waiting(index)
            if index == 1 && screen == .checking {
                row.set(.waiting, "Checking with macOS…")
                row.button(nil)
            } else if index == 1 && confirmationPending {
                // CGPreflight says granted, yet ScreenCaptureKit refused or did not answer.
                let checked = recheckedAt.map { Date().timeIntervalSince($0) < 4 } == true ? " Checked just now." : ""
                if rechecking { row.set(.waiting, "Checking with macOS…") }
                else if screen == .declined { row.set(.warning, "macOS is asking you to confirm. Choose Allow in its Screen Recording prompt, then check again.\(checked)") }
                else { row.set(.warning, "Allowed in System Settings, but macOS did not answer the screen capture check.\(checked)") }
                row.button("Check Again", primary: true)
                row.action.isEnabled = !rechecking
                row.secondary.isHidden = false
                row.secondary.title = "Open Settings"
                row.secondary.isEnabled = true
                row.secondary.toolTip = "Privacy & Security › Screen & System Audio Recording"
            } else if granted[index] {
                row.set(.ok, "Allowed")
                row.button(nil)
            } else if let error = rowErrors[index] {
                row.set(.error, error)
                row.button("Try Again")
            } else if waiting(index) {
                row.set(.waiting, accessoryPermission == index ? "Waiting for you to turn on macOS Computer Use Worker…" : "Waiting for System Settings…")
                row.button("Open Settings")
            } else if revoked.contains(index) {
                row.set(.warning, "Turned off in System Settings")
                row.button("Open Settings", primary: true)
            } else if index == 1 && restartPending {
                // A new process reads the grant this one does not (ScreenAccessRestart.swift).
                row.set(.waiting, reopening ? "Allowed. Reopening macOS Computer Use Worker to apply it…" : "Allowed in System Settings. macOS applies it when macOS Computer Use Worker reopens, which it does once computer use is idle.")
                row.button(nil)
                row.secondary.isHidden = reopening
                row.secondary.title = "Reopen App"
                row.secondary.isEnabled = !preview && ScreenAccessRestart.idle
                row.secondary.toolTip = row.secondary.isEnabled ? "Quit and reopen macOS Computer Use Worker so macOS applies Screen Recording." : "Finish or stop active computer use first."
            } else if index == 1 && unanswered {
                // macOS applies a new Screen Recording grant after the app reopens; no public API reads the switch.
                row.set(.warning, "Not active yet. If you already turned it on, reopen macOS Computer Use Worker to apply it.")
                row.button("Open Settings")
                row.secondary.isHidden = false
                row.secondary.title = "Reopen App"
                row.secondary.isEnabled = !preview && !(Feedback.current?.hasActiveTasks ?? false)
                row.secondary.toolTip = row.secondary.isEnabled ? "Quit and reopen macOS Computer Use Worker so macOS applies Screen Recording." : "Finish or stop active computer use first."
            } else if unanswered {
                row.set(.warning, "Not turned on yet. Turn on macOS Computer Use Worker in the list.")
                row.button("Open Settings", primary: true)
            } else if index == 1 && ScreenAccessStatus.remoteDesktopPane && environment.windowTitles() == .visible {
                // CGPreflight can read false when only Remote Desktop allows this app; window titles
                // are passive evidence of that. Capture still requires this switch.
                row.set(.warning, "Off in Screen & System Audio Recording, yet other apps' window titles are visible. A Remote Desktop grant may apply; macOS Computer Use still needs this switch.")
                row.button("Turn On…", primary: granted[0])
            } else {
                row.set(.neutral, "Not allowed")
                row.button("Turn On…", primary: !granted[0] && index == 0 || granted[0] && index == 1)
            }
            row.layoutText()
            row.action.setAccessibilityLabel("\(name): \(row.action.title)")
        }
        dragHelp.isHidden = ready
    }
    private func chromeText() -> (StatusRow.Tone, String, String?) {
        switch chrome {
        case .checking: return (.waiting, "Checking the connection…", nil)
        case .chromeMissing: return (.neutral, "No supported browser is installed (Chrome, Edge, Brave, Arc, Vivaldi, Opera or Helium).", "Get Chrome")
        case .bridgeMissing: return (.warning, "The browser bridge is not installed for \(ChromiumBrowser.listName(environment.browsers())). Run mcu install-browser (or bun run install:browser in the project), then check again.", nil)
        case .chromeNotRunning:
            let name = (preview ? environment.browsers().first : ChromiumBrowser.preferred(installed: environment.browsers()))?.shortName ?? "Chrome"
            return (.neutral, wasConnected ? "Disconnected. \(name) quit." : "\(name) is not open.", "Open \(name)")
        case .notConnected: return (wasConnected ? .warning : .neutral, wasConnected ? "Disconnected. The extension was turned off, removed or reloaded." : "Not connected yet", nil)
        case .connected(let browser): return (.ok, browser == "Google Chrome" ? "Connected" : "Connected to \(browser)", nil)
        }
    }
    private func renderChrome() {
        let (tone, text, action) = chromeText()
        let checked = manualCheck && browserTask == nil && chromeCheckedAt.map { Date().timeIntervalSince($0) < 4 } == true && !chromeConnected
        chromeRow.set(tone, checked ? "\(text) · checked just now" : text)
        chromeRow.button(action)
        chromeSteps.isHidden = chromeConnected || chrome == .chromeMissing
        // Background checks run every two seconds; only a requested check shows progress.
        let checking = manualCheck && browserTask != nil
        chromeCheck.isEnabled = !checking
        chromeCheck.title = checking ? "Checking…" : "Check Again"
        let (summaryTone, summaryText, _) = chromeText()
        summary[2].set(summaryTone == .waiting ? .waiting : summaryTone == .ok ? .ok : .neutral, chromeConnected ? summaryText : chromeSkipped ? "Skipped. Not connected." : "Not connected")
        summary[2].button(chromeConnected ? nil : "Set Up Browser…")
    }
    private func renderSummary() {
        for index in 0..<2 {
            if index == 1 && screen == .checking { summary[index].set(.waiting, "Checking with macOS…") }
            else if index == 1 && confirmationPending { summary[index].set(.warning, "Waiting for your confirmation") }
            else { summary[index].set(granted[index] ? .ok : .warning, granted[index] ? "Allowed" : "Turned off") }
            summary[index].button(nil)
        }
    }
    private func pasteText(_ behavior: PasteboardPrivacy.Behavior) -> (tone: StatusRow.Tone, text: String, summary: String, action: String?) {
        switch behavior {
        case .alwaysAllow: return (.ok, "Allowed", "Allowed", nil)
        case .alwaysDeny: return (.warning, "Denied. Formatted paste and browser clipboard reads are refused until you allow it.", "Denied", "Open Settings")
        case .ask: return (.warning, "macOS asks each time macOS Computer Use reads the clipboard. Choose Always Allow in Settings to stop the prompts.", "Asks each time", "Open Settings")
        case .systemDefault: return (.neutral, "Not set. macOS may ask the first time macOS Computer Use reads the clipboard; macOS Computer Use Worker then appears in Settings.", "Not set", "Open Settings")
        case .unknown, .notApplicable: return (.neutral, "macOS reported a setting this version does not recognize.", "Unknown", "Open Settings")
        }
    }
    /// Live status every render; reading the setting never reads clipboard content.
    private func renderPaste() {
        guard pasteRow != nil || pasteSummary != nil else { return }
        let state = pasteText(environment.pasteboard())
        if let row = pasteRow {
            if let error = pasteError { row.set(.error, error); row.button("Try Again") }
            else { row.set(state.tone, state.text); row.button(state.action) }
            row.action.setAccessibilityLabel("Paste from Other Apps: \(row.action.title)")
        }
        if let row = pasteSummary {
            row.set(state.tone == .ok ? .ok : state.tone == .warning ? .warning : .neutral, state.summary)
            row.button(state.tone == .ok ? nil : "Open Settings")
        }
    }
    private func renderFooter() {
        footerHint.isHidden = true
        primary.isEnabled = true
        primary.keyEquivalent = "\r"
        leading.isHidden = false
        switch page {
        case .permissions:
            leading.title = "Set Up Later"
            primary.title = "Continue"
            primary.isEnabled = ready
            if !ready {
                footerHint.isHidden = false
                var missing: [String] = []
                if !granted[0] { missing.append("turn on Accessibility") }
                if !granted[1] { missing.append("turn on Screen Recording") } else if confirmationPending { missing.append("confirm Screen Recording") }
                if missing.isEmpty && screen == .checking { missing.append("wait for the Screen Recording check") }
                let hint = !granted[0] && !granted[1] ? "turn on both" : missing.joined(separator: " and ")
                footerHint.stringValue = hint.prefix(1).uppercased() + hint.dropFirst() + " to continue"
            }
        case .chrome:
            leading.title = "Back"
            if chromeConnected {
                primary.title = "Continue"
            } else {
                // Skipping is explicit and never bound to Return.
                primary.title = "Skip Browser Setup"
                primary.keyEquivalent = ""
                footerHint.isHidden = false
                footerHint.stringValue = "Browsers stay disconnected"
            }
        case .ready:
            leading.title = "Back"
            leading.isHidden = history.isEmpty
            primary.title = "Done"
            // Never a transient "ready" while the opening check is still out.
            primary.isEnabled = ready
            if screen == .checking { footerHint.isHidden = false; footerHint.stringValue = "Checking Screen Recording with macOS…" }
        }
        primary.setAccessibilityLabel(primary.title)
    }

    // MARK: Actions

    @objc private func leadingPressed() {
        if page == .permissions { closeSetup(); return }
        show(page: history.popLast() ?? .permissions, remember: false)
    }
    @objc private func primaryPressed() {
        switch page {
        case .permissions: if ready { show(page: chromeConnected ? .ready : .chrome) }
        case .chrome:
            if !chromeConnected { chromeSkipped = true }
            show(page: .ready)
        case .ready: if ready { closeSetup() } else { show(page: .permissions, remember: false) }
        }
    }
    @objc private func goToChrome() { show(page: .chrome) }
    /// Opens Privacy & Security › Paste from Other Apps. The row changes only when AppKit reports
    /// a different setting.
    @objc private func openPasteSettings() {
        pasteError = nil; notice = nil
        pasteSettingsRequests += 1
        if !preview, !(PasteboardPrivacy.settingsURL.map { NSWorkspace.shared.open($0) } ?? false) {
            pasteError = "Could not open System Settings. Open Privacy & Security › Paste from Other Apps yourself."
        }
        render(animated: true)
    }
    @objc private func rowAction(_ sender: NSButton) {
        if sender.tag == 1 && granted[1] && confirmationPending { recheckScreenCapture(requested: true) } else { request(sender.tag, source: sender) }
    }
    @objc private func rowSecondary(_ sender: NSButton) {
        guard sender.tag == 1 else { return }
        if sender.title == "Open Settings" { if !preview, let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(anchors[1])") { NSWorkspace.shared.open(url) } }
        else { relaunch() }
    }
    /// Asks ScreenCaptureKit once (bounded) whether capture is allowed now. It never answers or
    /// bypasses the macOS prompt; the result comes only from ScreenCaptureKit's own reply.
    private func recheckScreenCapture(requested: Bool) {
        guard !rechecking else { return }
        rechecking = true
        if requested { render(animated: true) }
        environment.recheckScreenCapture { [weak self] _ in
            guard let self = self else { return }
            self.rechecking = false
            if requested { self.recheckedAt = Date() }
            self.refresh()
        }
    }
    /// Shows the native prompt and the matching Privacy pane. This never counts as a grant: the row
    /// changes only when the live check returns true.
    func request(_ index: Int, source: NSView?) {
        rowErrors[index] = nil; notice = nil; returnedWithoutGrant.remove(index)
        pending[index] = Date()
        if preview { render(animated: true); return }
        if index == 0 { _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary) }
        else if !CGPreflightScreenCaptureAccess() {
            _ = CGRequestScreenCaptureAccess()
            // macOS 15.6.1 left the list empty after the request alone (docs/BENCHMARK-2026-10-17.md
            // bug 3); a ScreenCaptureKit query from the app registers it there.
            Task.detached { _ = try? await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true) }
        }
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(anchors[index])"), NSWorkspace.shared.open(url) {
            if let source = source { showAccessory(for: index, source: source) }
        } else {
            pending[index] = nil
            rowErrors[index] = "Could not open System Settings. Open Privacy & Security › \(names[index]) yourself."
        }
        render(animated: true)
    }
    @objc private func chromeAction() {
        switch chrome {
        case .chromeMissing: if !preview, let url = URL(string: "https://www.google.com/chrome/") { NSWorkspace.shared.open(url) }
        case .chromeNotRunning: openChrome(nil)
        default: break
        }
    }
    private func openChrome(_ url: URL?) {
        guard !preview else { return }
        guard let browser = ChromiumBrowser.preferred(installed: environment.browsers()), let app = browser.appURL else { chrome = .chromeMissing; render(animated: true); return }
        // Each browser has its own scheme for its extensions page (edge://, brave://, arc://…).
        let target = url.flatMap { URL(string: $0.absoluteString == "chrome://extensions" ? browser.extensionsURL : $0.absoluteString) }
        let done: (NSRunningApplication?, Error?) -> Void = { [weak self] _, error in
            DispatchQueue.main.async {
                guard let self = self else { return }
                if let error = error { self.notice = ("Could not open \(browser.shortName): \(error.localizedDescription)", .error) }
                self.checkBrowser(); self.render(animated: true)
            }
        }
        if let url = target { NSWorkspace.shared.open([url], withApplicationAt: app, configuration: NSWorkspace.OpenConfiguration(), completionHandler: done) }
        else { NSWorkspace.shared.openApplication(at: app, configuration: NSWorkspace.OpenConfiguration(), completionHandler: done) }
    }
    @objc private func openExtensions() { openChrome(URL(string: "chrome://extensions")) }
    @objc private func revealExtension() {
        guard !preview else { return }
        guard let path = browserConfig["extensionPath"], FileManager.default.fileExists(atPath: path) else {
            notice = ("The extension folder is missing. Run mcu install-browser (or bun run build and bun run install:browser in the project).", .warning); render(animated: true); return
        }
        NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
    }
    @objc private func revealApp() { if !preview { NSWorkspace.shared.activateFileViewerSelecting([Bundle.main.bundleURL]) } }
    @objc private func closeSetup() { window?.close() }
    /// Quits and reopens the app so macOS applies a Screen Recording grant made while it was running.
    private func relaunch() {
        guard !preview, !(Feedback.current?.hasActiveTasks ?? false) else { return }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/sh")
        // The same mode and socket (a daemon's MCP clients reconnect to it), with setup shown again.
        process.arguments = ["-c", "pid=\"$1\"; app=\"$2\"; shift 2; while /bin/kill -0 \"$pid\" 2>/dev/null; do /bin/sleep 0.2; done; /usr/bin/open -n \"$app\" --args \"$@\"",
                             "sh", String(getpid()), Bundle.main.bundlePath] + ScreenAccessRestart.reopenArguments
        do { try process.run(); NSApp.terminate(nil) }
        catch { reopening = false; notice = ("Could not reopen automatically. Quit macOS Computer Use Worker and open it again.", .error); render(animated: true) }
    }
    /// The grant is stored but not active in this process: reopen once idle (ScreenAccessRestart).
    func reopenForScreenRecording() {
        guard !preview, !reopening, ScreenAccessRestart.idle else { render(animated: true); return }
        reopening = true
        notice = ("Screen Recording is on. Reopening macOS Computer Use Worker to apply it…", .ok)
        render(animated: true)
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in
            guard let self = self else { return }
            if ScreenAccessRestart.idle { self.relaunch() } else { self.reopening = false; self.render(animated: true) }
        }
    }
    func windowWillClose(_ notification: Notification) {
        guard (notification.object as? NSWindow) === window else { return }
        scene.running = false
        timer?.invalidate(); timer = nil
        browserTask?.cancel(); browserTask = nil
        for observer in observers { NotificationCenter.default.removeObserver(observer); NSWorkspace.shared.notificationCenter.removeObserver(observer) }
        observers = []
        (accessory as? PermissionHelperPanel)?.onDismiss = nil
        accessory?.close(); accessory = nil; accessoryPermission = nil
        pending = [:]; returnedWithoutGrant = []; revoked = []; manualCheck = false; hiddenForHelper = false
    }

    // MARK: Live state

    /// Re-reads the live grants. A change made elsewhere (System Settings, tccutil, another user
    /// action) appears within a second; losing a required grant leaves the Chrome/Ready pages.
    func refresh() {
        guard window?.isVisible == true else { return }
        let now = [environment.accessibility(), environment.screenRecording()]
        if let last = lastGranted {
            for index in 0..<2 where last[index] != now[index] {
                pending[index] = nil; returnedWithoutGrant.remove(index); rowErrors[index] = nil
                if now[index] { revoked.remove(index) } else { revoked.insert(index) }
                notice = now[index] ? ("\(names[index]) is now allowed.", .ok) : ("\(names[index]) was turned off. Turn it on again to keep using macOS Computer Use.", .warning)
            }
        }
        // Screen Recording just turned on: raise the macOS confirmation now, while setup is open,
        // instead of at the agent's first capture.
        if lastGranted?[1] == false, now[1] { probedAt = Date(); recheckScreenCapture(requested: false) }
        if now[1] { restartPending = false }
        else if !preview, !restartProbe.running, restartProbe.at.map({ Date().timeIntervalSince($0) >= 2 }) ?? true {
            restartProbe = (true, Date())
            ScreenAccessRestart.checkPending { [weak self] granted in
                guard let self = self else { return }
                self.restartProbe.running = false
                guard self.window?.isVisible == true else { return }
                if granted != self.restartPending { self.restartPending = granted; self.render(animated: true) }
                if granted { self.reopenForScreenRecording() }
            }
        }
        granted = now
        let consentNow = environment.screenCapture()
        if consentNow != consent {
            if consentNow.state == .declined && consent.state != .declined && granted[1] { notice = ("macOS is asking to confirm Screen Recording for macOS Computer Use Worker. Answer its prompt to keep using macOS Computer Use.", .warning) }
            else if consentNow.confirmationShowing && !consent.confirmationShowing { notice = ("macOS is asking to confirm Screen Recording for macOS Computer Use Worker. Choose Allow in its prompt; macOS asks again about once a month.", .warning) }
            else if consent.confirmationShowing && !consentNow.confirmationShowing { notice = ("macOS confirmed Screen Recording.", .ok) }
            else if consent.state == .declined && consentNow.state == .ok { notice = ("Screen Recording works again.", .ok) }
            else if consent.unconfirmed && consentNow.state == .ok { notice = ("macOS confirmed Screen Recording.", .ok) }
            consent = consentNow
        }
        if blocked && page != .permissions { history = []; page = .permissions }
        lastGranted = now
        render(animated: true)
        if let permission = accessoryPermission, granted[permission] { returnToSetup() }
        else if let panel = accessory, accessoryPermission != nil, panel.isVisible, !transitioningAccessory {
            accessoryStatus?.stringValue = "Waiting for the \(names[accessoryPermission!]) switch…"
            let target = accessoryFrame(size: accessorySize)
            if panel.frame != target { panel.setFrame(target, display: true) }
        }
        if chromeCheckedAt.map({ Date().timeIntervalSince($0) >= 2 }) ?? true { checkBrowser() }
    }
    /// The user switched back without a grant: stop waiting and say what is still missing.
    private func cameBack() {
        guard window?.isVisible == true, accessoryPermission == nil else { return }
        for index in Array(pending.keys) where !environment.accessibility() && index == 0 || !environment.screenRecording() && index == 1 { pending[index] = nil; returnedWithoutGrant.insert(index) }
        refresh()
    }
    private func settingsClosed() {
        guard window != nil else { return }
        for index in pending.keys where !granted[index] { returnedWithoutGrant.insert(index); pending[index] = nil }
        if accessoryPermission != nil { returnToSetup() } else { refresh() }
    }
    @objc private func checkBrowserNow() {
        manualCheck = true
        chromeCheckedAt = nil
        checkBrowser()
        render(animated: true)
    }
    func checkBrowser() {
        guard browserTask == nil else { return }
        browserTask = Task { @MainActor [weak self] in
            guard let self = self else { return }
            let started = Date()
            let status = await self.environment.chrome()
            // Keep a manual check visible long enough to read as a result.
            if self.manualCheck, Date().timeIntervalSince(started) < 0.6 { try? await Task.sleep(nanoseconds: 600_000_000) }
            if Task.isCancelled { return }
            self.browserTask = nil
            self.chromeCheckedAt = Date()
            if case .connected = status { self.wasConnected = true; self.chromeSkipped = false }
            else if self.chromeConnected { self.notice = ("Browser disconnected.", .warning) }
            self.chrome = status
            if self.window?.isVisible == true { self.render(animated: true) }
        }
    }

    // MARK: Settings helper

    private func showAccessory(for permission: Int, source: NSView) {
        accessory?.close(); accessoryPermission = permission
        let panel = PermissionHelperPanel(contentRect: NSRect(origin: .zero, size: accessorySize), styleMask: [.titled, .closable, .utilityWindow, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.title = "Turn on \(names[permission])"
        panel.isReleasedWhenClosed = false; panel.hidesOnDeactivate = false; panel.level = .floating
        let icon = appIcon(64)
        let instructions = label("Turn on macOS Computer Use Worker in the list.\nNot listed? Drag this icon into it.", size: 13)
        instructions.alignment = .center; instructions.preferredMaxLayoutWidth = 280
        let status = label("Waiting for the \(names[permission]) switch…", size: 11.5, color: .secondaryLabelColor)
        status.alignment = .center
        let spinner = NSProgressIndicator(); spinner.style = .spinning; spinner.controlSize = .small; spinner.startAnimation(nil)
        let statusLine = NSStackView(views: [spinner, status]); statusLine.spacing = 6
        let back = NSButton(title: "Back to Setup", target: self, action: #selector(returnToSetup)); back.bezelStyle = .push
        let stack = NSStackView(views: [icon, instructions, statusLine, back]); stack.orientation = .vertical; stack.spacing = 12; stack.alignment = .centerX
        stack.setCustomSpacing(16, after: statusLine)
        stack.translatesAutoresizingMaskIntoConstraints = false
        panel.contentView!.addSubview(stack)
        NSLayoutConstraint.activate([stack.centerXAnchor.constraint(equalTo: panel.contentView!.centerXAnchor), stack.centerYAnchor.constraint(equalTo: panel.contentView!.centerYAnchor), stack.leadingAnchor.constraint(greaterThanOrEqualTo: panel.contentView!.leadingAnchor, constant: 16)])
        accessoryStatus = status
        sourceFrame = source.window?.convertToScreen(source.convert(source.bounds, to: nil))
        panel.onDismiss = { [weak self] in
            guard let self = self else { return }
            for index in Array(self.pending.keys) where !self.granted[index] { self.pending[index] = nil; self.returnedWithoutGrant.insert(index) }
            self.accessory = nil; self.accessoryPermission = nil; self.show()
        }
        self.accessory = panel
        hiddenForHelper = true
        window?.orderOut(nil)
        let target = accessoryFrame(size: accessorySize)
        transitioningAccessory = true
        if let from = sourceFrame, !reduceMotion { panel.setFrame(from, display: false); panel.alphaValue = 0 }
        else { panel.setFrame(target, display: false) }
        panel.orderFrontRegardless()
        NSAnimationContext.runAnimationGroup({ context in
            context.duration = reduceMotion ? 0 : 0.22
            panel.animator().setFrame(target, display: true); panel.animator().alphaValue = 1
        }, completionHandler: { [weak self] in
            guard let self = self, self.accessory === panel else { return }
            panel.setFrame(target, display: true); self.transitioningAccessory = false
        })
    }
    private func accessoryFrame(size: NSSize) -> NSRect {
        let screen = window?.screen ?? NSScreen.main
        let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        var origin = NSPoint(x: visible.maxX - size.width - 20, y: visible.midY - size.height / 2)
        if let pid = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.systempreferences").first?.processIdentifier,
           let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], 0) as? [[String: Any]],
           let row = rows.first(where: { ($0[kCGWindowOwnerPID as String] as? Int) == Int(pid) && ($0[kCGWindowLayer as String] as? Int) == 0 }),
           let bounds = row[kCGWindowBounds as String] as? [String: Any], let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary) {
            origin.x = rect.maxX + 12
            if origin.x + size.width > visible.maxX { origin.x = rect.minX - size.width - 12 }
            origin.y = (NSScreen.screens.first?.frame.maxY ?? visible.maxY) - rect.minY - size.height
        }
        origin.x = max(visible.minX + 12, min(origin.x, visible.maxX - size.width - 12)); origin.y = max(visible.minY + 12, min(origin.y, visible.maxY - size.height - 12))
        return NSRect(origin: origin, size: size)
    }
    @objc private func returnToSetup() {
        let old = accessory; (old as? PermissionHelperPanel)?.onDismiss = nil; accessory = nil; accessoryPermission = nil; accessoryStatus = nil
        for index in Array(pending.keys) where !granted[index] { pending[index] = nil; returnedWithoutGrant.insert(index) }
        NSAnimationContext.runAnimationGroup({ context in
            context.duration = reduceMotion ? 0 : 0.18
            if let frame = sourceFrame { old?.animator().setFrame(frame, display: true) }
            old?.animator().alphaValue = 0
        }, completionHandler: { old?.close() })
        show()
    }
    var isGuidingSystemSettings: Bool { accessoryPermission != nil && accessory?.isVisible == true }

    // MARK: Preview and readback

    /// Text, enabled state and visibility of every control on the current page, for E2E readback.
    func readback() -> [String: Any] {
        func walk(_ view: NSView, _ out: inout [[String: Any]]) {
            guard !view.isHidden else { return }
            if let button = view as? NSButton, !button.title.isEmpty { out.append(["button": button.title, "enabled": button.isEnabled, "default": button.keyEquivalent == "\r"]) }
            else if let text = view as? NSTextField, !text.stringValue.isEmpty { out.append(["text": text.stringValue]) }
            for child in view.subviews { walk(child, &out) }
        }
        var items: [[String: Any]] = []
        if let root = window?.contentView { walk(root, &items) }
        return ["page": page.rawValue, "accessibility": granted[0], "screenRecording": granted[1], "screenCapture": consent.state.rawValue, "screenState": screen.rawValue, "chrome": String(describing: chrome), "windowVisible": window?.isVisible == true, "helperVisible": accessory?.isVisible == true, "pasteboard": environment.pasteboard().rawValue, "pasteRow": pasteRow != nil, "pasteSettingsRequests": pasteSettingsRequests, "items": items]
    }
    /// Preview-only: the user came back from Settings without a grant.
    func previewMarkReturned(_ index: Int) { pending[index] = nil; returnedWithoutGrant.insert(index); render(animated: false) }
    func previewSet(chrome status: ChromeStatus, wasConnected previous: Bool = false, skipped: Bool = false) {
        chrome = status; wasConnected = previous; chromeSkipped = skipped; render(animated: false)
    }
}
