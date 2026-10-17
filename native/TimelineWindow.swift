import AppKit
import UniformTypeIdentifiers

/// The Timeline window opened from the menu-bar item: every recorded action, filterable by session
/// and app, with Clear History and JSON export. Only the user clears or exports; no worker method
/// does (docs/features/activity.md).
final class TimelineWindow: NSObject, NSTableViewDataSource, NSTableViewDelegate, NSWindowDelegate, NSMenuItemValidation {
    static let shared = TimelineWindow()
    private var window: NSWindow?
    private let table = NSTableView()
    private let sessionFilter = NSPopUpButton()
    private let appFilter = NSPopUpButton()
    private let count = NSTextField(labelWithString: "")
    private let footer = NSTextField(wrappingLabelWithString: "")
    private let message = NSTextField(labelWithString: "")
    private var rows: [[String: Any]] = []
    private var all: [[String: Any]] = []
    private var session: String?
    private var app: String?
    private var reloadScheduled = false
    private let thumbnailsItem = NSMenuItem(title: "Save Window Thumbnails", action: #selector(toggleThumbnails), keyEquivalent: "")
    private let displayItem = NSMenuItem(title: "Let Agents Keep the Display On", action: #selector(toggleDisplay), keyEquivalent: "")
    private let noticesItem = NSMenuItem(title: "Show a Notice When a Task Starts", action: #selector(toggleNotices), keyEquivalent: "")

    override init() {
        super.init()
        NotificationCenter.default.addObserver(forName: ActivityStore.didChange, object: nil, queue: .main) { [weak self] _ in self?.scheduleReload() }
    }

    // MARK: Menu

    /// "Activity Timeline…" and its options, for the menu-bar item.
    func makeMenuItems() -> [NSMenuItem] {
        let open = NSMenuItem(title: "Activity Timeline…", action: #selector(showFromMenu), keyEquivalent: "")
        open.target = self
        open.image = NSImage(systemSymbolName: "clock.arrow.circlepath", accessibilityDescription: nil)
        let options = NSMenuItem(title: "Activity Options", action: nil, keyEquivalent: "")
        options.image = NSImage(systemSymbolName: "slider.horizontal.3", accessibilityDescription: nil)
        let submenu = NSMenu()
        for item in [noticesItem, thumbnailsItem, displayItem] { item.target = self; submenu.addItem(item) }
        if #available(macOS 14.4, *) {
            thumbnailsItem.subtitle = "Low-resolution, local; turning off deletes them"
            displayItem.subtitle = "Only when an agent asks during a task"
            noticesItem.subtitle = "Off by default: the menu-bar icon already shows activity"
        }
        options.submenu = submenu
        return [open, options]
    }
    func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
        let settings = ActivityStore.shared.settings
        if menuItem === thumbnailsItem { menuItem.state = settings.thumbnails ? .on : .off }
        if menuItem === displayItem { menuItem.state = settings.displayAwakeAllowed ? .on : .off }
        if menuItem === noticesItem { menuItem.state = settings.notices ? .on : .off }
        return true
    }
    @objc private func toggleThumbnails() { ActivityStore.shared.update { $0.thumbnails.toggle() } }
    @objc private func toggleDisplay() {
        ActivityStore.shared.update { $0.displayAwakeAllowed.toggle() }
        KeepAwake.shared.policyChanged()
    }
    @objc private func toggleNotices() { ActivityStore.shared.update { $0.notices.toggle() } }
    @objc private func showFromMenu() { show(activate: true) }
    /// Settings' Export… and Clear… open the window and start the same user flows.
    func beginExport() { exportJSON() }
    func beginClear() { confirmClear() }

    // MARK: Window

    /// The user's menu click activates the worker. The E2E path (test transport only) orders the
    /// window behind every other window without activating anything.
    func show(activate: Bool) {
        let window = self.window ?? build()
        self.window = window
        reload()
        if activate {
            NSApp.activate(ignoringOtherApps: true)
            window.makeKeyAndOrderFront(nil)
        } else {
            window.orderBack(nil)
        }
    }
    var windowNumber: Int { window?.windowNumber ?? 0 }
    private func column(_ id: String, _ title: String, _ width: CGFloat) -> NSTableColumn {
        let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier(id))
        column.title = title
        column.width = width
        column.minWidth = 40
        return column
    }
    private func build() -> NSWindow {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 880, height: 520), styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false)
        window.title = "Activity Timeline"
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.setFrameAutosaveName("macOS Computer Use Activity Timeline")
        if !window.setFrameUsingName("macOS Computer Use Activity Timeline") { window.center() }
        for item in [column("time", "Time", 130), column("client", "Client", 120), column("app", "App", 120), column("operation", "Action", 110),
                     column("summary", "Summary", 260), column("outcome", "Outcome", 110), column("thumbnail", "", 64)] { table.addTableColumn(item) }
        table.dataSource = self
        table.delegate = self
        table.usesAlternatingRowBackgroundColors = true
        table.rowHeight = 22
        table.style = .inset
        table.setAccessibilityIdentifier("activity.table")
        let scroll = NSScrollView()
        scroll.documentView = table
        scroll.hasVerticalScroller = true
        sessionFilter.target = self; sessionFilter.action = #selector(filterChanged)
        appFilter.target = self; appFilter.action = #selector(filterChanged)
        sessionFilter.setAccessibilityIdentifier("activity.session-filter")
        appFilter.setAccessibilityIdentifier("activity.app-filter")
        count.setAccessibilityIdentifier("activity.count")
        count.textColor = .secondaryLabelColor
        let export = NSButton(title: "Export JSON…", target: self, action: #selector(exportJSON))
        export.setAccessibilityIdentifier("activity.export")
        let clear = NSButton(title: "Clear History…", target: self, action: #selector(confirmClear))
        clear.setAccessibilityIdentifier("activity.clear")
        let spacer = NSView()
        spacer.setContentHuggingPriority(.defaultLow, for: .horizontal)
        let bar = NSStackView(views: [NSTextField(labelWithString: "Session"), sessionFilter, NSTextField(labelWithString: "App"), appFilter, count, spacer, export, clear])
        bar.orientation = .horizontal
        bar.spacing = 8
        footer.textColor = .secondaryLabelColor
        footer.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        message.textColor = .systemRed
        message.setAccessibilityIdentifier("activity.message")
        let stack = NSStackView(views: [bar, scroll, footer, message])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 8
        stack.edgeInsets = NSEdgeInsets(top: 12, left: 14, bottom: 12, right: 14)
        for view in [bar, scroll, footer] { view.translatesAutoresizingMaskIntoConstraints = false }
        window.contentView = stack
        NSLayoutConstraint.activate([bar.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -28), scroll.widthAnchor.constraint(equalTo: bar.widthAnchor),
                                     footer.widthAnchor.constraint(equalTo: bar.widthAnchor), scroll.heightAnchor.constraint(greaterThanOrEqualToConstant: 200)])
        return window
    }

    // MARK: Data

    private func scheduleReload() {
        guard window?.isVisible == true, !reloadScheduled else { return }
        reloadScheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { [weak self] in self?.reloadScheduled = false; self?.reload() }
    }
    private static func sessionLabel(_ entry: [String: Any]) -> String {
        let id = (entry["session"] as? String ?? "").prefix(8)
        return "\(entry["client"] as? String ?? "MCP client") · \(id)"
    }
    private func reload() {
        all = ActivityStore.shared.current().reversed()
        // Sessions and apps in order of their latest activity.
        var sessions: [(String, String)] = [], apps: [String] = []
        for entry in all {
            if let id = entry["session"] as? String, !sessions.contains(where: { $0.0 == id }) { sessions.append((id, TimelineWindow.sessionLabel(entry))) }
            if let name = entry["app"] as? String, !apps.contains(name) { apps.append(name) }
        }
        if let current = session, !sessions.contains(where: { $0.0 == current }) { session = nil }
        if let current = app, !apps.contains(current) { app = nil }
        sessionFilter.removeAllItems()
        sessionFilter.addItem(withTitle: "All sessions")
        for (id, label) in sessions { sessionFilter.addItem(withTitle: label); sessionFilter.lastItem?.representedObject = id }
        sessionFilter.selectItem(at: session.flatMap { id in sessions.firstIndex { $0.0 == id }.map { $0 + 1 } } ?? 0)
        appFilter.removeAllItems()
        appFilter.addItem(withTitle: "All apps")
        for name in apps { appFilter.addItem(withTitle: name); appFilter.lastItem?.representedObject = name }
        appFilter.selectItem(at: app.flatMap { name in apps.firstIndex(of: name).map { $0 + 1 } } ?? 0)
        applyFilter()
        let settings = ActivityStore.shared.settings
        footer.stringValue = "Kept on this Mac only: the last \(settings.maxEntries.formatted()) actions for \(Int(settings.maxAgeDays)) days. Metadata only (never typed text, values or clipboard contents)\(settings.thumbnails ? "; low-resolution window thumbnails are on" : "; thumbnails are off"). \(ActivityStore.shared.directory.path)"
        message.stringValue = ActivityStore.shared.storageError.map { "Timeline storage: \($0)" } ?? ""
    }
    private func applyFilter() {
        rows = all.filter { entry in
            (session == nil || entry["session"] as? String == session) && (app == nil || entry["app"] as? String == app)
        }
        count.stringValue = rows.count == 1 ? "1 action" : "\(rows.count) actions"
        table.reloadData()
    }
    @objc private func filterChanged() {
        session = sessionFilter.selectedItem?.representedObject as? String
        app = appFilter.selectedItem?.representedObject as? String
        applyFilter()
    }
    func numberOfRows(in tableView: NSTableView) -> Int { rows.count }
    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        guard let id = tableColumn?.identifier.rawValue, row < rows.count else { return nil }
        let entry = rows[row]
        if id == "thumbnail" {
            let view = NSImageView()
            if entry["thumbnail"] as? Bool == true, let entryId = entry["id"] as? String { view.image = NSImage(contentsOf: ActivityStore.shared.thumbnailURL(entryId)) }
            view.imageScaling = .scaleProportionallyDown
            return view
        }
        let text: String
        switch id {
        case "time":
            let date = (entry["t"] as? Double).map { Date(timeIntervalSince1970: $0 / 1000) }
            text = date.map { DateFormatter.localizedString(from: $0, dateStyle: .short, timeStyle: .medium) } ?? ""
        case "outcome":
            let outcome = entry["outcome"] as? String == "ok" ? "OK" : entry["error"] as? String ?? "Error"
            text = (entry["effect"] as? String).map { "\(outcome) · \($0.replacingOccurrences(of: "_", with: " "))" } ?? outcome
        case "operation": text = (entry["operation"] as? String ?? "").replacingOccurrences(of: "_", with: " ")
        default: text = entry[id] as? String ?? ""
        }
        let label = (tableView.makeView(withIdentifier: NSUserInterfaceItemIdentifier("cell.\(id)"), owner: self) as? NSTextField) ?? {
            let label = NSTextField(labelWithString: "")
            label.identifier = NSUserInterfaceItemIdentifier("cell.\(id)")
            label.lineBreakMode = .byTruncatingTail
            return label
        }()
        label.stringValue = text
        label.toolTip = id == "summary" ? text : nil
        label.textColor = id == "outcome" && entry["outcome"] as? String != "ok" ? .systemRed : .labelColor
        return label
    }

    // MARK: Clear and export

    @objc private func confirmClear() {
        guard let window = window else { return }
        let alert = NSAlert()
        alert.messageText = "Clear all activity history?"
        alert.informativeText = "Deletes every recorded action and thumbnail on this Mac. This cannot be undone."
        alert.addButton(withTitle: "Clear History")
        alert.addButton(withTitle: "Cancel")
        alert.alertStyle = .warning
        alert.beginSheetModal(for: window) { response in
            guard response == .alertFirstButtonReturn else { return }
            ActivityStore.shared.clear()
            self.reload()
        }
    }
    /// Exports the rows the filters show. The E2E worker (test transport) writes export.json in its
    /// own activity directory instead of asking for a location.
    @objc private func exportJSON() {
        let data = ActivityStore.shared.exportData(Array(rows.reversed()))
        if ActivityLaunch.testMode {
            write(data, to: ActivityStore.shared.directory.appendingPathComponent("export.json"))
            return
        }
        let panel = NSSavePanel()
        panel.allowedContentTypes = [.json]
        let day = ISO8601DateFormatter.string(from: Date(), timeZone: .current, formatOptions: [.withFullDate])
        panel.nameFieldStringValue = "macOS Computer Use Activity \(day).json"
        guard let window = window else { return }
        panel.beginSheetModal(for: window) { response in
            guard response == .OK, let url = panel.url else { return }
            self.write(data, to: url)
        }
    }
    private func write(_ data: Data, to url: URL) {
        do {
            try ActivityStore.shared.writeExport(data, to: url)
            message.textColor = .secondaryLabelColor
            message.stringValue = "Exported \(rows.count) actions to \(url.path)"
        } catch {
            message.textColor = .systemRed
            message.stringValue = (error as? Failure)?.message ?? String(describing: error)
        }
    }

    // MARK: E2E (test transport only)

    func testState() -> [String: Any] {
        ["open": window?.isVisible ?? false, "windowNumber": windowNumber, "rows": rows.count,
         "sessions": max(0, sessionFilter.numberOfItems - 1), "apps": max(0, appFilter.numberOfItems - 1),
         "sessionFilter": session ?? NSNull(), "appFilter": app ?? NSNull(), "message": message.stringValue, "isKey": window?.isKeyWindow ?? false]
    }
    func testFilter(session: String?, app: String?) {
        self.session = session
        self.app = app
        reload()
    }
    func testClose() { window?.orderOut(nil) }
}
