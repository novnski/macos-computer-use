import AppKit
import SwiftUI

// Settings panes as standard SwiftUI Forms. The same pane code renders as System Settings-style
// grouped sections (3A) or classic right-aligned columns (3B); the container picks the form style.

enum PaneLayout { case grouped, columns }

private struct PaneLayoutKey: EnvironmentKey { static let defaultValue = PaneLayout.grouped }
extension EnvironmentValues {
    var paneLayout: PaneLayout {
        get { self[PaneLayoutKey.self] }
        set { self[PaneLayoutKey.self] = newValue }
    }
}

struct PaneView: View {
    let pane: SettingsPane
    @ObservedObject var settings: ProductSettings
    @Environment(\.paneLayout) private var layout
    var body: some View {
        Group {
            switch pane {
            case .general: GeneralPane(settings: settings)
            case .cursor: CursorPane(settings: settings)
            case .notices: NoticesPane(settings: settings)
            case .blockedApps: BlockedAppsPane(settings: settings)
            case .blockedSites: BlockedSitesPane(settings: settings)
            case .activity: ActivityPane(settings: settings)
            case .permissions: PermissionsPane()
            case .clients: ClientsPane()
            case .advanced: AdvancedPane(settings: settings)
            }
        }
        .modifier(PaneFormStyle(layout: layout))
    }
}

struct PaneFormStyle: ViewModifier {
    let layout: PaneLayout
    func body(content: Content) -> some View {
        switch layout {
        case .grouped: content.formStyle(.grouped)
        case .columns: content.formStyle(.columns).padding(.horizontal, 30).padding(.vertical, 22)
        }
    }
}

/// A pane header only in the grouped (System Settings) layout.
struct GroupedHeader: View {
    let pane: SettingsPane
    let text: String
    @Environment(\.paneLayout) private var layout
    var body: some View {
        if layout == .grouped { Section { PaneHeader(pane: pane, text: text) } }
    }
}

extension Binding {
    static func member<E: Hashable>(_ set: Binding<Set<E>>, _ element: E) -> Binding<Bool> where Value == Bool {
        Binding(get: { set.wrappedValue.contains(element) }, set: { on in if on { set.wrappedValue.insert(element) } else { set.wrappedValue.remove(element) } })
    }
}

struct GeneralPane: View {
    @ObservedObject var settings: ProductSettings
    var body: some View {
        Form {
            Section {
                Toggle("Open at login", isOn: $settings.launchAtLogin)
                Picker("Show in menu bar", selection: $settings.menuBarItem) {
                    ForEach(MenuBarVisibility.allCases) { Text($0.title).tag($0) }
                }
            }
            Section {
                Toggle("Play sounds", isOn: $settings.soundsEnabled)
                Picker("Sound", selection: $settings.soundName) {
                    ForEach(["Tink", "Pop", "Glass", "Purr", "Submarine"], id: \.self) { Text($0).tag($0) }
                }
                ForEach(SoundEvent.allCases) { event in
                    Toggle(event.title, isOn: .member($settings.soundEvents, event)).padding(.leading, 0)
                }
            } header: { Text("Sounds") }
            Section {
                Picker("Bring apps to the front", selection: $settings.foreground) {
                    ForEach(ForegroundMode.allCases) { Text($0.title).tag($0) }
                }
                LabeledContent("Away after") {
                    Stepper("\(Int(settings.idleSeconds)) seconds idle", value: $settings.idleSeconds, in: 15...600, step: 15)
                }
            } header: { Text("Foreground") } footer: {
                Text("Agents work in the background. Some apps only accept input while in front; this decides when an agent may bring one forward.")
                    .font(.system(size: 11)).foregroundStyle(.secondary)
            }
            Section {
                LabeledContent("Stop all computer use") {
                    HStack(spacing: 8) {
                        KeyCaps(keys: ["⌃", "⌥", "⌘", "."])
                        Button("Change…") {}.controlSize(.small)
                    }
                }
            } header: { Text("Shortcut") }
        }
    }
}

struct CursorPane: View {
    @ObservedObject var settings: ProductSettings
    var body: some View {
        Form {
            GroupedHeader(pane: .cursor, text: "Each agent session gets its own cursor, colour and name, drawn above only the window it works in.")
            Section {
                LabeledContent("Style") { CursorStylePicker(selection: $settings.cursorStyle) }
                LabeledContent("Size") {
                    HStack(spacing: 8) {
                        Image(systemName: "cursorarrow").font(.system(size: 9))
                        Slider(value: $settings.cursorSize, in: 0.75...1.75).frame(width: 180)
                        Image(systemName: "cursorarrow").font(.system(size: 16))
                    }
                }
            }
            Section {
                Picker("Color", selection: $settings.cursorColor) {
                    ForEach(CursorColorMode.allCases) { Text($0.title).tag($0) }
                }
                LabeledContent("Sessions") { ColorSwatches(mode: settings.cursorColor) }
                Picker("Label", selection: $settings.labels) {
                    ForEach(LabelContent.allCases) { Text($0.title).tag($0) }
                }
            } footer: {
                Text("The first session takes a colour from your wallpaper; each later session gets the next distinct colour.")
                    .font(.system(size: 11)).foregroundStyle(.secondary)
            }
            Section {
                Toggle("Thinking animation between actions", isOn: $settings.thinking)
                Toggle("Click ripples", isOn: $settings.clickRipples)
                Toggle("Show the path while moving", isOn: $settings.trail)
            } header: { Text("Motion") } footer: {
                Text("With Reduce Motion on, cursors jump instead of gliding and the thinking ring holds still.")
                    .font(.system(size: 11)).foregroundStyle(.secondary)
            }
        }
    }
}

struct NoticesPane: View {
    @ObservedObject var settings: ProductSettings
    var body: some View {
        Form {
            GroupedHeader(pane: .notices, text: "A short notice names the agent and the app when work starts, and when it finishes. It never takes focus or asks for anything.")
            Section {
                Toggle("Show notices", isOn: $settings.noticesEnabled)
                LabeledContent("Position") {
                    VStack(alignment: .trailing, spacing: 6) {
                        NoticePositionPicker(selection: $settings.noticePosition, width: 220)
                        Picker("", selection: $settings.noticePosition) {
                            ForEach(NoticePosition.allCases) { Text($0.title).tag($0) }
                        }
                        .labelsHidden()
                        .frame(width: 160)
                    }
                }
                LabeledContent("Stays for") {
                    HStack(spacing: 8) {
                        Slider(value: $settings.noticeDuration, in: 2...10, step: 1).frame(width: 160)
                        Text("\(Int(settings.noticeDuration)) s").monospacedDigit().foregroundStyle(.secondary).frame(width: 30, alignment: .trailing)
                    }
                }
            }
            Section {
                ForEach(NoticeEvent.allCases) { event in
                    Toggle(event.title, isOn: .member($settings.noticeEvents, event))
                }
            } header: { Text("Show a notice when an agent…") }
            Section {
                Toggle("Announce notices with VoiceOver", isOn: $settings.announce)
                Toggle("Hide while sharing your screen or presenting", isOn: $settings.hideWhileSharing)
            }
        }
    }
}

struct BlockedAppRow: View {
    let app: BlockedApp
    var body: some View {
        HStack(spacing: 10) {
            AppIconView(path: app.path, size: 26)
            VStack(alignment: .leading, spacing: 1) {
                Text(app.name).font(.system(size: 13))
                Text(app.bundleId).font(.system(size: 11)).foregroundStyle(.secondary)
            }
            Spacer()
            Image(systemName: "hand.raised.fill").font(.system(size: 11)).foregroundStyle(.orange)
            Text("Blocked").font(.system(size: 12)).foregroundStyle(.secondary)
        }
    }
}

struct BlockedAppsPane: View {
    @ObservedObject var settings: ProductSettings
    @State private var passwordManagers = true
    @State private var finance = true
    @State private var terminals = false
    var body: some View {
        Form {
            GroupedHeader(pane: .blockedApps, text: "Agents can never use these apps. Requests are refused at once, without asking you, and the agent is told why.")
            Section {
                ForEach(settings.blockedApps) { app in BlockedAppRow(app: app) }
                AddRemoveBar()
            } header: { Text("Apps") }
            Section {
                Toggle("Password managers and Keychain Access", isOn: $passwordManagers)
                Toggle("Banking, finance and crypto apps", isOn: $finance)
                Toggle("Terminals and code editors", isOn: $terminals)
            } header: { Text("Also block") } footer: {
                Text("Categories use each app's App Store category and a built-in list. Agents never see an approval prompt: a blocked app is simply unavailable.")
                    .font(.system(size: 11)).foregroundStyle(.secondary)
            }
        }
    }
}

struct BlockedSiteRow: View {
    let site: BlockedSite
    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: site.pattern.hasPrefix("*") ? "globe.badge.chevron.backward" : "globe")
                .font(.system(size: 14)).foregroundStyle(.secondary).frame(width: 26)
            VStack(alignment: .leading, spacing: 1) {
                Text(site.pattern).font(.system(size: 13, design: .monospaced))
                if !site.note.isEmpty { Text(site.note).font(.system(size: 11)).foregroundStyle(.secondary) }
            }
            Spacer()
            Image(systemName: "minus.circle.fill").foregroundStyle(.tertiary)
        }
    }
}

struct BlockedSitesPane: View {
    @ObservedObject var settings: ProductSettings
    @State private var draft = ""
    @State private var privateWindows = true
    @State private var signIn = true
    var body: some View {
        Form {
            GroupedHeader(pane: .blockedSites, text: "Agents can't open, read or act on these sites in any browser they control. Use * to include subdomains.")
            Section {
                ForEach(settings.blockedSites) { site in BlockedSiteRow(site: site) }
                HStack {
                    TextField("", text: $draft, prompt: Text("Add a website, like example.com"))
                        .textFieldStyle(.roundedBorder)
                    Button("Add") {}.disabled(true)
                }
            } header: { Text("Websites") }
            Section {
                Toggle("Block sign-in and account pages everywhere", isOn: $signIn)
                Toggle("Apply in private and incognito windows", isOn: $privateWindows)
            }
        }
    }
}

struct ActivityPane: View {
    @ObservedObject var settings: ProductSettings
    var body: some View {
        Form {
            GroupedHeader(pane: .activity, text: "A local, metadata-only history of what agents did. Typed text, keys and clipboard contents are never stored.")
            Section {
                Toggle("Keep an activity history", isOn: $settings.historyEnabled)
                Picker("Keep history for", selection: $settings.retention) {
                    ForEach(Retention.allCases) { Text($0.title).tag($0) }
                }
                LabeledContent("Stored") { Text("1,284 actions · 2.1 MB").foregroundStyle(.secondary) }
            }
            Section {
                Toggle("Save window thumbnails", isOn: $settings.thumbnails)
                Toggle("Let agents keep the display on", isOn: $settings.displayAwake)
            } footer: {
                Text("Thumbnails are small images of the target window only. Turning them off deletes the saved ones.")
                    .font(.system(size: 11)).foregroundStyle(.secondary)
            }
            Section {
                HStack(spacing: 8) {
                    Button("Open Timeline…") {}
                    Button("Export…") {}
                    Spacer()
                    Button("Clear History…", role: .destructive) {}
                }
            }
        }
    }
}

struct PermissionsPane: View {
    var body: some View {
        Form {
            GroupedHeader(pane: .permissions, text: "What macOS currently allows. These are read live from the system; setup never assumes a grant.")
            Section {
                permissionRow(.accessibility, .allowed)
                permissionRow(.screenRecording, .allowed)
                LabeledContent {
                    HStack(spacing: 5) { Image(systemName: "checkmark.circle.fill").foregroundStyle(.green); Text("Connected") }
                } label: { Label { Text("Google Chrome") } icon: { BrowserGlyph(size: 20) } }
                LabeledContent {
                    Text("Ask").foregroundStyle(.secondary)
                } label: { Label { Text("Paste from Other Apps") } icon: { PermissionGlyph(symbol: "doc.on.clipboard.fill", tint: .gray, size: 20) } }
            }
            Section { HStack { Spacer(); Button("Open Setup…") {} } }
        }
    }
    func permissionRow(_ kind: PermissionKind, _ state: GrantState) -> some View {
        LabeledContent {
            HStack(spacing: 5) { Image(systemName: state.symbol).foregroundStyle(state.color); Text(state.label) }
        } label: {
            Label { Text(kind.title) } icon: { PermissionGlyph(symbol: kind.symbol, tint: kind.tint, size: 20) }
        }
    }
}

struct ClientsPane: View {
    var body: some View {
        Form {
            GroupedHeader(pane: .clients, text: "Connect the apps that run agents. This writes the MCP entry into each client's own settings; nothing else changes.")
            Section {
                client("Claude Code", "terminal.fill", .orange, connected: true)
                client("Claude Desktop", "bubble.left.and.text.bubble.right.fill", .orange, connected: true)
                client("Codex", "chevron.left.forwardslash.chevron.right", .gray, connected: false)
                client("Cursor", "cursorarrow.rays", .indigo, connected: false)
                client("VS Code", "curlybraces", .blue, connected: false)
            }
        }
    }
    func client(_ name: String, _ symbol: String, _ tint: Color, connected: Bool) -> some View {
        LabeledContent {
            if connected {
                HStack(spacing: 5) { Image(systemName: "checkmark.circle.fill").foregroundStyle(.green); Text("Connected").foregroundStyle(.secondary) }
            } else {
                Button("Connect") {}.controlSize(.small)
            }
        } label: {
            Label { Text(name) } icon: { PermissionGlyph(symbol: symbol, tint: tint, size: 20) }
        }
    }
}

struct AdvancedPane: View {
    @ObservedObject var settings: ProductSettings
    var body: some View {
        Form {
            Section {
                LabeledContent("Version") { Text("0.1.0 (3f2a9c1e)").foregroundStyle(.secondary).textSelection(.enabled) }
                LabeledContent("Diagnostics") {
                    HStack(spacing: 8) { Button("Run Doctor…") {}; Button("Reveal Logs") {} }
                }
            }
            Section {
                LabeledContent("End idle gateway sessions after") {
                    Stepper("\(Int(settings.gatewayIdleHours)) hours", value: $settings.gatewayIdleHours, in: 1...48)
                }
                Toggle("Show debug overlays (hit targets, cover checks)", isOn: $settings.debugOverlays)
                Toggle("Verbose logging", isOn: $settings.verboseLogging)
            } header: { Text("Developer") }
            Section {
                HStack { Spacer(); Button("Reset All Settings…", role: .destructive) {} }
            }
        }
    }
}
