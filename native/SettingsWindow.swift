import AppKit
import ServiceManagement
import SwiftUI
import UniformTypeIdentifiers

/// The Settings window (design 3C, docs/features/interface.md): five pages under a segmented
/// control. Every control edits a setting the worker honors; nothing here exists while the window is
/// closed, and the Appearance preview redraws only when a setting changes.
final class SettingsWindow: NSObject, NSWindowDelegate {
    static let shared = SettingsWindow()
    private var window: NSWindow?
    private var model: SettingsModel?

    func makeMenuItem() -> NSMenuItem {
        let item = NSMenuItem(title: "Settings…", action: #selector(showFromMenu), keyEquivalent: ",")
        item.target = self
        item.image = NSImage(systemSymbolName: "gearshape", accessibilityDescription: nil)
        return item
    }
    @objc private func showFromMenu() { show(activate: true) }

    /// The user's menu click activates the worker. The test path (private transport) orders the
    /// window behind every other window without activating anything.
    func show(activate: Bool, page: SettingsPage? = nil) {
        let model = self.model ?? SettingsModel()
        self.model = model
        if let page { model.page = page }
        model.refresh()
        let window = self.window ?? build(model)
        self.window = window
        if activate {
            NSApp.activate(ignoringOtherApps: true)
            window.makeKeyAndOrderFront(nil)
        } else {
            window.orderBack(nil)
        }
    }

    private func build(_ model: SettingsModel) -> NSWindow {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 860, height: 640), styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        window.title = "macOS Computer Use Settings"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.isReleasedWhenClosed = false
        window.minSize = NSSize(width: 760, height: 520)
        window.delegate = self
        window.contentView = NSHostingView(rootView: SettingsRoot(model: model))
        window.setFrameAutosaveName("macOS Computer Use Settings")
        if !window.setFrameUsingName("macOS Computer Use Settings") { window.center() }
        return window
    }

    /// Released on close: no observers, timers or views while closed.
    func windowWillClose(_ notification: Notification) {
        model?.stop()
        window?.contentView = nil
        window = nil
        model = nil
    }

    // MARK: Test path

    func testState() -> [String: Any] {
        ["visible": window?.isVisible ?? false, "windowNumber": window?.windowNumber ?? 0, "page": model?.page.rawValue ?? "",
         "settings": UserSettings.shared.json, "activity": ActivityStore.shared.settings.json, "foreground": ForegroundPolicy.shared.mode.rawValue]
    }
    func testClose() { window?.close() }
}

enum SettingsPage: String, CaseIterable, Identifiable {
    case general, appearance, blocked, activity, advanced
    var id: String { rawValue }
    var title: String { rawValue.capitalized }
}

/// Bridges every stored setting to SwiftUI. Main thread.
final class SettingsModel: ObservableObject {
    @Published var page: SettingsPage = .general
    @Published private(set) var values = UserSettings.shared.values
    @Published private(set) var activity = ActivityStore.shared.settings
    @Published private(set) var foreground = ForegroundPolicy.shared.mode
    @Published private(set) var launchAtLogin = false
    @Published private(set) var launchError: String?
    @Published private(set) var accessibility = false
    @Published private(set) var screenRecording = false
    @Published private(set) var summary = ActivitySummary.empty
    @Published var siteDraft = ""
    @Published var siteError: String?
    private var observers: [NSObjectProtocol] = []

    init() {
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: UserSettings.changed, object: nil, queue: .main) { [weak self] _ in self?.values = UserSettings.shared.values })
        observers.append(center.addObserver(forName: ActivityStore.didChange, object: nil, queue: .main) { [weak self] _ in self?.loadSummary() })
    }
    func stop() { for observer in observers { NotificationCenter.default.removeObserver(observer) }; observers.removeAll() }

    func refresh() {
        values = UserSettings.shared.values
        activity = ActivityStore.shared.settings
        foreground = ForegroundPolicy.shared.mode
        launchAtLogin = SMAppService.mainApp.status == .enabled
        accessibility = AXIsProcessTrusted()
        screenRecording = CGPreflightScreenCaptureAccess()
        loadSummary()
    }

    func binding<T>(_ keyPath: WritableKeyPath<UserSettings.Values, T>) -> Binding<T> {
        Binding(get: { self.values[keyPath: keyPath] }, set: { value in
            UserSettings.shared.update { $0[keyPath: keyPath] = value }
            self.values = UserSettings.shared.values
        })
    }
    func activityBinding<T>(_ keyPath: WritableKeyPath<ActivitySettings, T>) -> Binding<T> {
        Binding(get: { self.activity[keyPath: keyPath] }, set: { value in
            ActivityStore.shared.update { $0[keyPath: keyPath] = value }
            self.activity = ActivityStore.shared.settings
            if keyPath == \ActivitySettings.displayAwakeAllowed { KeepAwake.shared.update(active: Feedback.current?.hasActiveTasks ?? false, inFlight: false) }
        })
    }
    func soundEvent(_ event: String) -> Binding<Bool> {
        Binding(get: { self.values.soundEvents.contains(event) }, set: { on in
            UserSettings.shared.update { if on { $0.soundEvents.insert(event) } else { $0.soundEvents.remove(event) } }
            self.values = UserSettings.shared.values
        })
    }
    var foregroundBinding: Binding<ForegroundPolicy.Mode> {
        Binding(get: { self.foreground }, set: { mode in ForegroundPolicy.shared.setMode(mode); self.foreground = ForegroundPolicy.shared.mode })
    }
    var launchBinding: Binding<Bool> {
        Binding(get: { self.launchAtLogin }, set: { on in
            do {
                if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
                self.launchError = nil
            } catch {
                self.launchError = error.localizedDescription
            }
            // The real status, never the requested one.
            self.launchAtLogin = SMAppService.mainApp.status == .enabled
            if on, SMAppService.mainApp.status == .requiresApproval { self.launchError = "Allow it in System Settings › General › Login Items." }
        })
    }

    // MARK: Block lists

    func addApp(_ url: URL) {
        guard url.pathExtension == "app" else { return }
        let target = ConsentTarget.of(installed: url)
        UserSettings.shared.update { values in
            guard !values.blockedApps.contains(where: { $0.key == target.key }) else { return }
            values.blockedApps.append(UserSettings.BlockedApp(key: target.key, name: target.name, path: url.path))
        }
        values = UserSettings.shared.values
    }
    func chooseApp() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.application]
        panel.directoryURL = URL(fileURLWithPath: "/Applications")
        panel.allowsMultipleSelection = true
        panel.prompt = "Block"
        panel.message = "Agents will never be able to use the apps you choose."
        guard panel.runModal() == .OK else { return }
        for url in panel.urls { addApp(url) }
    }
    func removeApp(_ key: String) {
        UserSettings.shared.update { $0.blockedApps.removeAll { $0.key == key } }
        values = UserSettings.shared.values
    }
    func addSite(_ raw: String) {
        guard let pattern = SitePattern.normalize(raw) else { siteError = "Enter a site like example.com or *.example.com"; return }
        UserSettings.shared.update { values in if !values.blockedSites.contains(pattern) { values.blockedSites.append(pattern) } }
        values = UserSettings.shared.values
        siteDraft = ""; siteError = nil
    }
    func removeSite(_ pattern: String) {
        UserSettings.shared.update { $0.blockedSites.removeAll { $0 == pattern } }
        values = UserSettings.shared.values
    }
    /// Suggestions that are installed (apps) or not yet blocked (sites).
    var suggestions: [(title: String, action: () -> Void)] {
        var rows: [(String, () -> Void)] = []
        let apps = ["/System/Applications/Passwords.app", "/System/Applications/Utilities/Keychain Access.app", "/System/Applications/Mail.app",
                    "/System/Applications/Messages.app", "/System/Applications/System Settings.app", "/System/Applications/Utilities/Terminal.app"]
        for path in apps where FileManager.default.fileExists(atPath: path) {
            let target = ConsentTarget.of(installed: URL(fileURLWithPath: path))
            if !values.blockedApps.contains(where: { $0.key == target.key }) { rows.append((target.name, { self.addApp(URL(fileURLWithPath: path)) })) }
        }
        for site in ["accounts.google.com", "*.paypal.com", "appleid.apple.com"] where !values.blockedSites.contains(site) {
            rows.append((site, { self.addSite(site) }))
        }
        return rows
    }

    // MARK: Activity

    func loadSummary() {
        DispatchQueue.global(qos: .utility).async {
            let summary = ActivitySummary.make(ActivityStore.shared.current(), file: ActivityStore.shared.file)
            DispatchQueue.main.async { self.summary = summary }
        }
    }
}

/// This week's activity, for the Activity page and the Timeline overview.
struct ActivitySummary {
    var actions = 0
    var sessions = 0
    var refused = 0
    var bytes: Int64 = 0
    /// Seven days, oldest first: per-client counts.
    var days: [(label: String, counts: [String: Int])] = []
    var clients: [String] = []
    static let empty = ActivitySummary()

    static func make(_ entries: [[String: Any]], file: URL) -> ActivitySummary {
        var summary = ActivitySummary()
        let calendar = Calendar.current
        let today = calendar.startOfDay(for: Date())
        let formatter = DateFormatter()
        formatter.setLocalizedDateFormatFromTemplate("EEE")
        var days: [(Date, String, [String: Int])] = (0..<7).reversed().compactMap { offset in
            calendar.date(byAdding: .day, value: -offset, to: today).map { ($0, formatter.string(from: $0), [:]) }
        }
        var sessions = Set<String>()
        var totals: [String: Int] = [:]
        for entry in entries {
            guard let t = entry["t"] as? Double else { continue }
            let date = Date(timeIntervalSince1970: t / 1000)
            guard let index = days.firstIndex(where: { calendar.isDate($0.0, inSameDayAs: date) }) else { continue }
            let client = entry["client"] as? String ?? "MCP client"
            days[index].2[client, default: 0] += 1
            totals[client, default: 0] += 1
            summary.actions += 1
            if let session = entry["session"] as? String { sessions.insert(session) }
            if entry["error"] as? String == "consent_denied" { summary.refused += 1 }
        }
        summary.sessions = sessions.count
        summary.clients = Array(totals.sorted { $0.value > $1.value }.map(\.key).prefix(4))
        summary.days = days.map { ($0.1, $0.2) }
        summary.bytes = ((try? FileManager.default.attributesOfItem(atPath: file.path))?[.size] as? NSNumber)?.int64Value ?? 0
        return summary
    }
}

// MARK: Views

private let clientColors: [Color] = [Color(nsColor: .systemBlue), Color(nsColor: .systemPurple), Color(nsColor: .systemGreen), Color(nsColor: .systemOrange)]

struct SettingsRoot: View {
    @ObservedObject var model: SettingsModel
    var body: some View {
        VStack(spacing: 0) {
            Picker("", selection: $model.page) {
                ForEach(SettingsPage.allCases) { Text($0.title).tag($0) }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .frame(width: 440)
            .frame(height: 52)
            .accessibilityIdentifier("settings.pages")
            ScrollView {
                Group {
                    switch model.page {
                    case .general: GeneralPage(model: model)
                    case .appearance: AppearancePage(model: model)
                    case .blocked: BlockedPage(model: model)
                    case .activity: ActivityPage(model: model)
                    case .advanced: AdvancedPage(model: model)
                    }
                }
                .padding(.horizontal, 22)
                .padding(.bottom, 22)
                .padding(.top, 6)
            }
        }
        .toggleStyle(.switch)
        .controlSize(.small)
        .background(Color(nsColor: .windowBackgroundColor))
        .ignoresSafeArea()
    }
}

private struct GeneralPage: View {
    @ObservedObject var model: SettingsModel
    var body: some View {
        VStack(spacing: 16) {
            HStack(alignment: .top, spacing: 16) {
                InterfaceCard(title: "Startup", symbol: "power") {
                    Toggle("Open at login", isOn: model.launchBinding).accessibilityIdentifier("settings.launchAtLogin")
                    if let error = model.launchError { Text(error).font(.system(size: 11)).foregroundStyle(.orange) }
                    InterfaceRow(title: "Menu-bar icon") {
                        Picker("", selection: model.binding(\.menuBarAlways)) {
                            Text("While agents work").tag(false)
                            Text("Always").tag(true)
                        }
                        .labelsHidden().frame(width: 170).accessibilityIdentifier("settings.menuBar")
                    }
                    InterfaceRow(title: "Stop everything") { KeyCaps(keys: ["⌃", "⌥", "⌘", "."]) }
                    Divider()
                    Toggle("Notice when an agent starts", isOn: model.activityBinding(\.notices)).accessibilityIdentifier("settings.notices")
                    InterfaceRow(title: "Position") { NoticePositions(selection: model.activityBinding(\.noticePosition)) }
                        .disabled(!model.activity.notices).opacity(model.activity.notices ? 1 : 0.45)
                    Text("Off by default: the menu-bar icon already shows when agents work.").font(.system(size: 11)).foregroundStyle(.secondary)
                }
                InterfaceCard(title: "Sounds", symbol: "speaker.wave.2.fill") {
                    Toggle("Play sounds", isOn: model.binding(\.soundsEnabled)).accessibilityIdentifier("settings.sounds")
                    InterfaceRow(title: "Sound") {
                        HStack(spacing: 6) {
                            Picker("", selection: model.binding(\.soundName)) { ForEach(UserSettings.soundNames, id: \.self) { Text($0).tag($0) } }.labelsHidden().frame(width: 110)
                            Button { NSSound(named: NSSound.Name(model.values.soundName))?.play() } label: { Image(systemName: "play.fill") }
                                .buttonStyle(.borderless).accessibilityLabel("Play sound")
                        }
                    }
                    Group {
                        Toggle("An agent starts using an app", isOn: model.soundEvent("started"))
                        Toggle("An agent finishes", isOn: model.soundEvent("finished"))
                        Toggle("An action fails", isOn: model.soundEvent("failed"))
                        Toggle("A blocked app or site is refused", isOn: model.soundEvent("blocked"))
                        Toggle("You stop or pause computer use", isOn: model.soundEvent("stopped"))
                    }
                    .toggleStyle(.checkbox)
                    .disabled(!model.values.soundsEnabled)
                }
            }
            HStack(alignment: .top, spacing: 16) {
                InterfaceCard(title: "Bring apps to the front", symbol: "macwindow.on.rectangle") {
                    Picker("", selection: model.foregroundBinding) {
                        Text("Never").tag(ForegroundPolicy.Mode.never)
                        Text("When I'm away").tag(ForegroundPolicy.Mode.whenIdle)
                        Text("Always").tag(ForegroundPolicy.Mode.always)
                    }
                    .pickerStyle(.segmented).labelsHidden().accessibilityIdentifier("settings.foreground")
                    Text("Agents work in the background. Some apps only take input in front; this decides when an agent may bring one forward.")
                        .font(.system(size: 11.5)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
                InterfaceCard(title: "Permissions", symbol: "lock.shield") {
                    PermissionLine(title: "Accessibility", symbol: "accessibility", tint: .blue, on: model.accessibility)
                    PermissionLine(title: "Screen Recording", symbol: "rectangle.dashed.badge.record", tint: .purple, on: model.screenRecording)
                    HStack { Spacer(); Button("Open Setup…") { PermissionSetup.shared.show() } }
                }
            }
        }
    }
}

private struct PermissionLine: View {
    let title: String
    let symbol: String
    let tint: Color
    let on: Bool
    var body: some View {
        HStack(spacing: 8) {
            SymbolTile(symbol: symbol, tint: tint, size: 20)
            Text(title).font(.system(size: 12.5))
            Spacer()
            Image(systemName: on ? "checkmark.circle.fill" : "exclamationmark.triangle.fill").foregroundStyle(on ? Color.green : Color.orange)
            Text(on ? "Allowed" : "Not allowed").font(.system(size: 12)).foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .combine)
    }
}

/// The worker's four notice positions as small screens.
private struct NoticePositions: View {
    @Binding var selection: String
    var body: some View {
        HStack(spacing: 6) {
            ForEach(ActivitySettings.noticePositions, id: \.self) { position in
                let selected = selection == position
                Button { selection = position } label: {
                    ZStack(alignment: .topLeading) {
                        RoundedRectangle(cornerRadius: 4).fill(Color.primary.opacity(0.08))
                        Capsule().fill(selected ? Color.accentColor : Color.primary.opacity(0.45)).frame(width: 12, height: 4)
                            .offset(x: position.hasSuffix("right") ? 19 : 11, y: position.hasPrefix("top") ? 3 : 17)
                    }
                    .frame(width: 34, height: 24)
                    .overlay(RoundedRectangle(cornerRadius: 4).strokeBorder(selected ? Color.accentColor : .clear, lineWidth: 2))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(position.replacingOccurrences(of: "-", with: " "))
                .accessibilityAddTraits(selected ? .isSelected : [])
            }
        }
    }
}

private struct AppearancePage: View {
    @ObservedObject var model: SettingsModel
    var body: some View {
        VStack(spacing: 16) {
            PreviewStage(values: model.values).frame(height: 232)
            HStack(alignment: .top, spacing: 16) {
                InterfaceCard(title: "Cursor", symbol: "cursorarrow") {
                    InterfaceRow(title: "Size") {
                        Slider(value: model.binding(\.cursorScale), in: 0.75...1.75).frame(width: 170).accessibilityIdentifier("settings.cursorScale")
                    }
                    InterfaceRow(title: "Color") {
                        Picker("", selection: model.binding(\.cursorColor)) {
                            Text("From wallpaper").tag("wallpaper")
                            Text("Accent color").tag("accent")
                            Text("Per session").tag("palette")
                        }
                        .labelsHidden().frame(width: 150).accessibilityIdentifier("settings.cursorColor")
                    }
                    InterfaceRow(title: "Label") {
                        Picker("", selection: model.binding(\.cursorLabel)) {
                            Text("Client name").tag("client")
                            Text("Client and app").tag("client_app")
                            Text("No label").tag("none")
                        }
                        .labelsHidden().frame(width: 150).accessibilityIdentifier("settings.cursorLabel")
                    }
                    Text("Each agent session gets its own cursor colour, drawn above only the window it works in.")
                        .font(.system(size: 11.5)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
                InterfaceCard(title: "Motion and highlight", symbol: "wand.and.rays") {
                    Toggle("Thinking animation between actions", isOn: model.binding(\.cursorThinking)).accessibilityIdentifier("settings.thinking")
                    Toggle("Click ripples", isOn: model.binding(\.clickRipples)).accessibilityIdentifier("settings.ripples")
                    Toggle("Soft shadow around the window an agent uses", isOn: model.binding(\.windowShadow)).accessibilityIdentifier("settings.windowShadow")
                    Text("Motion runs on the GPU only while a cursor is visible and stops when the agent is idle. With Reduce Motion on, cursors jump and the thinking ring holds still.")
                        .font(.system(size: 11.5)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }
}

/// A small desktop with a window, its soft shadow and two agent cursors as configured.
private struct PreviewStage: View {
    let values: UserSettings.Values
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        GeometryReader { geometry in
            let w = geometry.size.width, h = geometry.size.height
            let first: Color = values.cursorColor == "accent" ? .accentColor : values.cursorColor == "palette" ? Color(nsColor: .systemBlue) : Color(red: 0.96, green: 0.45, blue: 0.40)
            ZStack(alignment: .topLeading) {
                LinearGradient(colors: scheme == .dark ? [Color(red: 0.08, green: 0.10, blue: 0.28), Color(red: 0.30, green: 0.12, blue: 0.36)] : [Color(red: 0.60, green: 0.75, blue: 0.99), Color(red: 0.98, green: 0.80, blue: 0.80)], startPoint: .topLeading, endPoint: .bottomTrailing)
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(scheme == .dark ? Color(white: 0.17) : .white)
                    .frame(width: 330, height: 150)
                    .shadow(color: values.windowShadow ? first.opacity(0.75) : .black.opacity(0.18), radius: values.windowShadow ? 18 : 10, y: values.windowShadow ? 0 : 5)
                    .offset(x: w * 0.22, y: h * 0.26)
                VStack(alignment: .leading, spacing: 7) {
                    RoundedRectangle(cornerRadius: 3).fill(Color.primary.opacity(0.18)).frame(width: 160, height: 9)
                    ForEach([250.0, 220, 260, 180], id: \.self) { lw in RoundedRectangle(cornerRadius: 3).fill(Color.primary.opacity(0.07)).frame(width: lw, height: 7) }
                }
                .padding(12)
                .offset(x: w * 0.22, y: h * 0.26 + 14)
                CursorPreview(color: first, scale: values.cursorScale, label: label("Claude"), thinking: values.cursorThinking)
                    .offset(x: w * 0.22 + 210, y: h * 0.26 + 64)
                CursorPreview(color: Color(nsColor: .systemPurple), scale: values.cursorScale, label: label("Codex"))
                    .offset(x: w * 0.22 + 90, y: h * 0.26 + 104)
                Text("Preview").font(.system(size: 10.5, weight: .semibold)).padding(.horizontal, 8).padding(.vertical, 3)
                    .glassSurface(Capsule(), weight: .clear, legacyMaterial: .thinMaterial)
                    .offset(x: 12, y: h - 30)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(Color.primary.opacity(0.1), lineWidth: 0.5))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Cursor preview")
    }
    func label(_ client: String) -> String? {
        switch values.cursorLabel {
        case "client_app": return "\(client) · Notes"
        case "none": return nil
        default: return client
        }
    }
}

private struct BlockedPage: View {
    @ObservedObject var model: SettingsModel
    @State private var targeted = false
    var body: some View {
        VStack(spacing: 16) {
            HStack(spacing: 10) {
                Image(systemName: "hand.raised.fill").font(.system(size: 18)).foregroundStyle(.orange)
                Text("Agents can never use what's here. Requests are refused at once, without asking you, and the agent is told why.")
                    .font(.system(size: 12.5)).foregroundStyle(.secondary)
                Spacer()
            }
            HStack(alignment: .top, spacing: 16) {
                InterfaceCard(title: "Apps", symbol: "app.badge") {
                    Button { model.chooseApp() } label: {
                        HStack(spacing: 8) { Image(systemName: "plus.app").font(.system(size: 15)); Text("Drop apps here or click to choose").font(.system(size: 12)) }
                            .foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity).frame(height: 54)
                            .background(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(targeted ? Color.accentColor : Color.secondary.opacity(0.5), style: StrokeStyle(lineWidth: 1.2, dash: [5, 4])))
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("settings.addApp")
                    .onDrop(of: [.fileURL], isTargeted: $targeted) { providers in
                        for provider in providers {
                            _ = provider.loadObject(ofClass: URL.self) { url, _ in if let url { DispatchQueue.main.async { model.addApp(url) } } }
                        }
                        return true
                    }
                    ForEach(model.values.blockedApps, id: \.key) { app in
                        HStack(spacing: 10) {
                            Image(nsImage: app.path.map { NSWorkspace.shared.icon(forFile: $0) } ?? NSImage()).resizable().frame(width: 28, height: 28)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(app.name).font(.system(size: 13))
                                Text(app.key).font(.system(size: 10.5)).foregroundStyle(.secondary).lineLimit(1)
                            }
                            Spacer()
                            Button { model.removeApp(app.key) } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(.tertiary) }
                                .buttonStyle(.borderless).accessibilityLabel("Unblock \(app.name)")
                        }
                    }
                    Divider()
                    Toggle("Password managers and Keychain Access", isOn: model.binding(\.blockPasswordManagers))
                    Toggle("Banking, finance and crypto apps", isOn: model.binding(\.blockFinance))
                    Toggle("Terminals and code editors", isOn: model.binding(\.blockDeveloperTools))
                }
                InterfaceCard(title: "Websites", symbol: "globe") {
                    HStack {
                        TextField("", text: $model.siteDraft, prompt: Text("example.com or *.example.com"))
                            .textFieldStyle(.roundedBorder)
                            .onSubmit { model.addSite(model.siteDraft) }
                            .accessibilityIdentifier("settings.siteField")
                        Button("Block") { model.addSite(model.siteDraft) }.disabled(model.siteDraft.isEmpty).accessibilityIdentifier("settings.blockSite")
                    }
                    if let error = model.siteError { Text(error).font(.system(size: 11)).foregroundStyle(.orange) }
                    FlowLayout(spacing: 6) {
                        ForEach(model.values.blockedSites, id: \.self) { site in
                            HStack(spacing: 4) {
                                Image(systemName: "hand.raised.fill").font(.system(size: 9, weight: .bold)).foregroundStyle(.orange)
                                Text(site).font(.system(size: 12, design: .monospaced))
                                Button { model.removeSite(site) } label: { Image(systemName: "xmark").font(.system(size: 8, weight: .bold)) }
                                    .buttonStyle(.borderless).accessibilityLabel("Unblock \(site)")
                            }
                            .padding(.horizontal, 9).padding(.vertical, 5)
                            .background(Capsule().fill(Color.primary.opacity(0.07)))
                        }
                    }
                    Text("Applies to every browser agents control through the macOS Computer Use extension: commands for a matching tab are refused, and so is opening one.")
                        .font(.system(size: 11.5)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
            }
            let suggestions = model.suggestions
            if !suggestions.isEmpty {
                InterfaceCard(title: "Suggestions", symbol: "sparkles") {
                    FlowLayout(spacing: 6) {
                        ForEach(Array(suggestions.enumerated()), id: \.offset) { _, suggestion in
                            Button(action: suggestion.action) {
                                HStack(spacing: 4) {
                                    Image(systemName: "plus").font(.system(size: 9, weight: .bold)).foregroundStyle(Color.accentColor)
                                    Text(suggestion.title).font(.system(size: 12, design: suggestion.title.contains(".") ? .monospaced : .default))
                                }
                                .padding(.horizontal, 9).padding(.vertical, 5)
                                .background(Capsule().fill(Color.primary.opacity(0.07)))
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Block \(suggestion.title)")
                        }
                    }
                }
            }
        }
    }
}

private struct ActivityPage: View {
    @ObservedObject var model: SettingsModel
    var body: some View {
        VStack(spacing: 16) {
            HStack(spacing: 12) {
                Stat(value: model.summary.actions.formatted(), label: "Actions this week", symbol: "hand.tap.fill", tint: .blue)
                Stat(value: "\(model.summary.sessions)", label: "Sessions", symbol: "person.2.fill", tint: .purple)
                Stat(value: "\(model.summary.refused)", label: "Refused", symbol: "hand.raised.fill", tint: .orange)
                Stat(value: ByteCountFormatter.string(fromByteCount: model.summary.bytes, countStyle: .file), label: "Stored on this Mac", symbol: "internaldrive.fill", tint: .gray)
            }
            InterfaceCard(title: "This week", symbol: "chart.bar.fill") { WeekBars(summary: model.summary) }
            HStack(alignment: .top, spacing: 16) {
                InterfaceCard(title: "History", symbol: "clock.arrow.circlepath") {
                    InterfaceRow(title: "Keep for") {
                        Picker("", selection: model.activityBinding(\.maxAgeDays)) {
                            Text("1 day").tag(1.0); Text("1 week").tag(7.0); Text("30 days").tag(30.0); Text("90 days").tag(90.0); Text("1 year").tag(365.0)
                        }
                        .labelsHidden().frame(width: 120).accessibilityIdentifier("settings.retention")
                    }
                    Toggle("Save window thumbnails", isOn: model.activityBinding(\.thumbnails)).accessibilityIdentifier("settings.thumbnails")
                    Toggle("Let agents keep the display on", isOn: model.activityBinding(\.displayAwakeAllowed)).accessibilityIdentifier("settings.displayAwake")
                }
                InterfaceCard(title: "Your data", symbol: "lock.fill") {
                    Text("Only metadata is kept: time, app, action and the agent's one-line summary. Typed text, keys and clipboard contents are never stored.")
                        .font(.system(size: 12)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    HStack {
                        Button("Open Timeline…") { TimelineWindow.shared.show(activate: true) }
                        Button("Export…") { TimelineWindow.shared.show(activate: true); TimelineWindow.shared.beginExport() }
                        Spacer()
                        Button("Clear…", role: .destructive) { TimelineWindow.shared.show(activate: true); TimelineWindow.shared.beginClear() }
                    }
                }
            }
        }
    }
}

private struct Stat: View {
    let value: String
    let label: String
    let symbol: String
    let tint: Color
    var body: some View {
        InterfaceCard(title: "") {
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(value).font(.system(size: 22, weight: .semibold, design: .rounded))
                    Text(label).font(.system(size: 11)).foregroundStyle(.secondary)
                }
                Spacer()
                Image(systemName: symbol).foregroundStyle(tint)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

struct WeekBars: View {
    let summary: ActivitySummary
    var body: some View {
        let peak = max(1, summary.days.map { $0.counts.values.reduce(0, +) }.max() ?? 1)
        HStack(alignment: .bottom, spacing: 18) {
            ForEach(Array(summary.days.enumerated()), id: \.offset) { _, day in
                VStack(spacing: 4) {
                    VStack(spacing: 1.5) {
                        ForEach(Array(summary.clients.enumerated().reversed()), id: \.offset) { index, client in
                            let count = day.counts[client] ?? 0
                            if count > 0 { RoundedRectangle(cornerRadius: 3).fill(clientColors[index % clientColors.count]).frame(width: 34, height: max(3, 96 * CGFloat(count) / CGFloat(peak))) }
                        }
                    }
                    Text(day.label).font(.system(size: 10)).foregroundStyle(.secondary)
                }
            }
            Spacer()
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(summary.clients.enumerated()), id: \.offset) { index, client in
                    HStack(spacing: 6) { Circle().fill(clientColors[index % clientColors.count]).frame(width: 8, height: 8); Text(client).font(.system(size: 11.5)) }
                }
                if summary.clients.isEmpty { Text("No actions yet").font(.system(size: 11.5)).foregroundStyle(.secondary) }
            }
        }
        .frame(height: 118, alignment: .bottom)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(summary.actions) actions this week")
    }
}

private struct AdvancedPage: View {
    @ObservedObject var model: SettingsModel
    @State private var confirmReset = false
    var body: some View {
        VStack(spacing: 16) {
            HStack(alignment: .top, spacing: 16) {
                InterfaceCard(title: "About", symbol: "info.circle") {
                    let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "?"
                    let build = Bundle.main.object(forInfoDictionaryKey: "MacOSComputerUseBuildID") as? String ?? "?"
                    InterfaceRow(title: "Version") { Text("\(version) (\(build))").foregroundStyle(.secondary).textSelection(.enabled) }
                    InterfaceRow(title: "Diagnostics") {
                        Button("Copy “mcu doctor”") {
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString("mcu doctor", forType: .string)
                        }
                    }
                    InterfaceRow(title: "Activity folder") { Button("Show in Finder") { NSWorkspace.shared.activateFileViewerSelecting([ActivityStore.shared.directory]) } }
                }
                InterfaceCard(title: "App rules", symbol: "checklist") {
                    Text(Consent.shared.enforced ? "On: per-app approval rules and tiers apply." : "Off: your MCP client asks before each call; macOS Computer Use adds no prompts of its own. Blocked apps and sites still apply.")
                        .font(.system(size: 12)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    HStack { Spacer(); Button("Apps…") { ConsentApps.shared.show(activate: true) } }
                }
            }
            InterfaceCard(title: "Reset", symbol: "arrow.counterclockwise") {
                HStack {
                    Text("Return sounds, cursor, menu-bar and block-list settings to their defaults.").font(.system(size: 12)).foregroundStyle(.secondary)
                    Spacer()
                    Button("Reset All Settings…", role: .destructive) { confirmReset = true }
                }
            }
        }
        .alert("Reset all settings?", isPresented: $confirmReset) {
            Button("Reset", role: .destructive) { UserSettings.shared.reset(); model.refresh() }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Your block lists will be emptied. The activity history is kept.")
        }
    }
}
