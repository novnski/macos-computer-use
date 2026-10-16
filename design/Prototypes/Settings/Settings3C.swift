import AppKit
import SwiftUI

// 3C · Live preview. Five pages under a segmented control in the toolbar. Appearance opens on a
// preview stage: a small desktop where the agent cursors and the notice redraw as you change style,
// size, colour, labels and notice position, so every choice is seen rather than read. Blocked uses
// drop zones and suggestion chips; Activity leads with this week's numbers.
//
// Window: 860 × 640, resizable; toolbar holds the page picker (glass segmented control on 26+).

enum Settings3CPage: String, CaseIterable, Identifiable {
    case general, appearance, blocked, activity, advanced
    var id: String { rawValue }
    var title: String { rawValue.capitalized }
}

struct Settings3C: View {
    @ObservedObject var settings: ProductSettings
    var page: Settings3CPage
    @Environment(\.glassSnapshotPass) private var pass

    var body: some View {
        VStack(spacing: 0) {
            if case .live = pass {} else {
                // The live window puts this picker in the toolbar's principal slot.
                Settings3CPicker(page: page).frame(height: 52).frame(maxWidth: .infinity)
            }
            ScrollView {
                Group {
                    switch page {
                    case .appearance: Appearance3C(settings: settings)
                    case .blocked: Blocked3C(settings: settings)
                    case .activity: Activity3C(settings: settings)
                    case .general, .advanced: General3C(settings: settings)
                    }
                }
                .padding(.horizontal, 22)
                .padding(.bottom, 22)
            }
        }
        .background(Color(nsColor: .windowBackgroundColor))
        .ignoresSafeArea()
        .toolbar { ToolbarItem(placement: .principal) { Settings3CPicker(page: page) } }
    }
}

private struct Settings3CPicker: View {
    let page: Settings3CPage
    var body: some View {
        Picker("", selection: .constant(page)) {
            ForEach(Settings3CPage.allCases) { Text($0.title).tag($0) }
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        .frame(width: 440)
    }
}

/// A rounded card holding a group of controls.
struct Card<Content: View>: View {
    let title: String
    var symbol: String? = nil
    @ViewBuilder var content: Content
    @Environment(\.designGeneration) private var generation
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 6) {
                if let symbol { Image(systemName: symbol).foregroundStyle(.secondary) }
                Text(title).font(.system(size: 13, weight: .semibold))
            }
            content
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .background(RoundedRectangle(cornerRadius: generation == .liquidGlass ? 18 : 10, style: .continuous)
            .fill(generation == .liquidGlass ? Color.primary.opacity(scheme == .dark ? 0.06 : 0.035) : Color(nsColor: .controlBackgroundColor).opacity(scheme == .dark ? 0.55 : 1)))
        .overlay(RoundedRectangle(cornerRadius: generation == .liquidGlass ? 18 : 10, style: .continuous).strokeBorder(Color.primary.opacity(generation == .liquidGlass ? 0.04 : 0.1), lineWidth: 0.5))
    }
}

struct Row3C<Trailing: View>: View {
    let title: String
    @ViewBuilder var trailing: Trailing
    var body: some View {
        HStack { Text(title).font(.system(size: 12.5)); Spacer(); trailing }
    }
}

// MARK: Appearance

struct Appearance3C: View {
    @ObservedObject var settings: ProductSettings
    var body: some View {
        VStack(spacing: 16) {
            PreviewStage(settings: settings).frame(height: 232)
            HStack(alignment: .top, spacing: 16) {
                Card(title: "Cursor", symbol: "cursorarrow") {
                    Picker("", selection: $settings.cursorStyle) {
                        ForEach(CursorStyle.allCases) { Text($0.title).tag($0) }
                    }
                    .pickerStyle(.segmented).labelsHidden()
                    Row3C(title: "Size") { Slider(value: $settings.cursorSize, in: 0.75...1.75).frame(width: 170) }
                    Row3C(title: "Color") {
                        Picker("", selection: $settings.cursorColor) { ForEach(CursorColorMode.allCases) { Text($0.title).tag($0) } }.labelsHidden().frame(width: 150)
                    }
                    HStack { Spacer(); ColorSwatches(mode: settings.cursorColor) }
                    Row3C(title: "Label") {
                        Picker("", selection: $settings.labels) { ForEach(LabelContent.allCases) { Text($0.title).tag($0) } }.labelsHidden().frame(width: 150)
                    }
                    Divider()
                    Toggle("Thinking animation", isOn: $settings.thinking)
                    Toggle("Click ripples", isOn: $settings.clickRipples)
                    Toggle("Path while moving", isOn: $settings.trail)
                }
                Card(title: "Notices", symbol: "bell.badge") {
                    Toggle("Show notices", isOn: $settings.noticesEnabled)
                    Row3C(title: "Position") { PositionButtons(selection: $settings.noticePosition) }
                    Row3C(title: "Stays for") {
                        HStack(spacing: 6) {
                            Slider(value: $settings.noticeDuration, in: 2...10, step: 1).frame(width: 120)
                            Text("\(Int(settings.noticeDuration)) s").monospacedDigit().foregroundStyle(.secondary)
                        }
                    }
                    Divider()
                    Text("Show a notice when an agent…").font(.system(size: 11.5)).foregroundStyle(.secondary)
                    ForEach(NoticeEvent.allCases) { event in
                        Toggle(event.title, isOn: .member($settings.noticeEvents, event)).toggleStyle(.checkbox)
                    }
                    Divider()
                    Toggle("Announce with VoiceOver", isOn: $settings.announce)
                }
            }
        }
        .toggleStyle(.switch)
        .controlSize(.small)
        .font(.system(size: 12.5))
    }
}

/// Four small buttons that draw each notice position on a tiny screen.
struct PositionButtons: View {
    @Binding var selection: NoticePosition
    var body: some View {
        HStack(spacing: 6) {
            ForEach(NoticePosition.allCases) { position in
                let selected = selection == position
                ZStack(alignment: .topLeading) {
                    RoundedRectangle(cornerRadius: 4).fill(Color.primary.opacity(0.08))
                    if position == .nearWindow { RoundedRectangle(cornerRadius: 2).fill(Color.primary.opacity(0.18)).frame(width: 18, height: 12).offset(x: 6, y: 8) }
                    Capsule().fill(selected ? Color.accentColor : Color.primary.opacity(0.45)).frame(width: 12, height: 4).offset(spot(position))
                }
                .frame(width: 34, height: 24)
                .overlay(RoundedRectangle(cornerRadius: 4).strokeBorder(selected ? Color.accentColor : .clear, lineWidth: 2))
            }
        }
    }
    func spot(_ position: NoticePosition) -> CGSize {
        switch position {
        case .topCenter: return CGSize(width: 11, height: 3)
        case .topRight: return CGSize(width: 19, height: 3)
        case .bottomCenter: return CGSize(width: 11, height: 17)
        case .nearWindow: return CGSize(width: 9, height: 10)
        }
    }
}

/// The live preview: wallpaper, an app window, two agent cursors and the notice.
struct PreviewStage: View {
    @ObservedObject var settings: ProductSettings
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        GeometryReader { geometry in
            let w = geometry.size.width, h = geometry.size.height
            ZStack(alignment: .topLeading) {
                LinearGradient(colors: scheme == .dark ? [Color(red: 0.08, green: 0.10, blue: 0.28), Color(red: 0.30, green: 0.12, blue: 0.36)] : [Color(red: 0.60, green: 0.75, blue: 0.99), Color(red: 0.98, green: 0.80, blue: 0.80)], startPoint: .topLeading, endPoint: .bottomTrailing)
                Glow(color: Color(red: 1, green: 0.6, blue: 0.5).opacity(0.5), diameter: 360).offset(x: w * 0.55, y: -60)
                MiniWindow(title: "Notes") {
                    VStack(alignment: .leading, spacing: 7) {
                        RoundedRectangle(cornerRadius: 3).fill(Color.primary.opacity(0.18)).frame(width: 160, height: 9)
                        ForEach([250.0, 220, 260, 180], id: \.self) { lw in RoundedRectangle(cornerRadius: 3).fill(Color.primary.opacity(0.07)).frame(width: lw, height: 7) }
                    }
                    .padding(12)
                }
                .frame(width: 330, height: 150)
                .offset(x: w * 0.22, y: h * 0.26)
                let scale = CGFloat(settings.cursorSize)
                CursorSample(style: settings.cursorStyle, color: Sample.sessions[0].color, size: 24 * scale, label: label("Claude", "Notes"), thinking: settings.thinking)
                    .offset(x: w * 0.22 + 210, y: h * 0.26 + 64)
                CursorSample(style: settings.cursorStyle, color: Sample.sessions[1].color, size: 24 * scale, label: label("Codex", "Notes"))
                    .offset(x: w * 0.22 + 90, y: h * 0.26 + 104)
                if settings.noticesEnabled {
                    NoticePill(text: "Claude is using Notes", color: Sample.sessions[0].color)
                        .position(noticePoint(w: w, h: h))
                }
                Text("Preview").font(.system(size: 10.5, weight: .semibold)).padding(.horizontal, 8).padding(.vertical, 3)
                    .glassSurface(Capsule(), weight: .clear, legacyMaterial: .thinMaterial)
                    .offset(x: 12, y: h - 30)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(Color.primary.opacity(0.1), lineWidth: 0.5))
    }
    func label(_ client: String, _ app: String) -> String? {
        switch settings.labels {
        case .client: return client
        case .clientAndApp: return "\(client) · \(app)"
        case .hidden: return nil
        }
    }
    func noticePoint(w: CGFloat, h: CGFloat) -> CGPoint {
        switch settings.noticePosition {
        case .topCenter: return CGPoint(x: w / 2, y: 26)
        case .topRight: return CGPoint(x: w - 110, y: 26)
        case .bottomCenter: return CGPoint(x: w / 2, y: h - 26)
        case .nearWindow: return CGPoint(x: w * 0.22 + 165, y: h * 0.26 + 40)
        }
    }
}

/// A miniature presence notice for previews.
struct NoticePill: View {
    let text: String
    let color: Color
    var body: some View {
        HStack(spacing: 6) {
            Circle().fill(color).frame(width: 7, height: 7)
            Text(text).font(.system(size: 10.5, weight: .semibold)).foregroundStyle(.white)
            Text("⌃⌥⌘.").font(.system(size: 9.5, weight: .medium)).foregroundStyle(.white.opacity(0.6))
        }
        .padding(.horizontal, 10).padding(.vertical, 5)
        .background(Capsule().fill(Color.black.opacity(0.78)))
        .overlay(Capsule().strokeBorder(.white.opacity(0.18), lineWidth: 0.5))
        .fixedSize()
    }
}

// MARK: Blocked

struct Blocked3C: View {
    @ObservedObject var settings: ProductSettings
    var body: some View {
        VStack(spacing: 16) {
            HStack(spacing: 10) {
                Image(systemName: "hand.raised.fill").font(.system(size: 18)).foregroundStyle(.orange)
                Text("Agents can never use what's here. Requests are refused at once, without asking you, and the agent is told why.")
                    .font(.system(size: 12.5)).foregroundStyle(.secondary)
                Spacer()
            }
            .padding(.top, 6)
            HStack(alignment: .top, spacing: 16) {
                Card(title: "Apps", symbol: "app.badge") {
                    DropZone(text: "Drop apps here", symbol: "plus.app")
                    ForEach(settings.blockedApps) { app in
                        HStack(spacing: 10) {
                            AppIconView(path: app.path, size: 28)
                            Text(app.name).font(.system(size: 13))
                            Spacer()
                            Image(systemName: "xmark.circle.fill").foregroundStyle(.tertiary)
                        }
                    }
                }
                Card(title: "Websites", symbol: "globe") {
                    HStack {
                        TextField("", text: .constant(""), prompt: Text("example.com or *.example.com")).textFieldStyle(.roundedBorder)
                        Button("Block") {}.controlSize(.regular)
                    }
                    FlowChips(items: settings.blockedSites.map(\.pattern), removable: true)
                }
            }
            Card(title: "Suggestions", symbol: "sparkles") {
                FlowChips(items: ["Passwords", "Keychain Access", "Banking & finance apps", "Mail", "System Settings", "accounts.google.com", "*.paypal.com"], removable: false)
            }
        }
    }
}

struct DropZone: View {
    let text: String
    let symbol: String
    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: symbol).font(.system(size: 15))
            Text(text).font(.system(size: 12))
        }
        .foregroundStyle(.secondary)
        .frame(maxWidth: .infinity).frame(height: 54)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Color.secondary.opacity(0.5), style: StrokeStyle(lineWidth: 1.2, dash: [5, 4])))
    }
}

/// Chips wrapping onto lines.
struct FlowChips: View {
    let items: [String]
    let removable: Bool
    var body: some View {
        FlowLayout(spacing: 6) {
            ForEach(items, id: \.self) { item in
                HStack(spacing: 4) {
                    Image(systemName: removable ? "hand.raised.fill" : "plus").font(.system(size: 9, weight: .bold)).foregroundStyle(removable ? .orange : .accentColor)
                    Text(item).font(.system(size: 12, design: item.contains(".") ? .monospaced : .default))
                    if removable { Image(systemName: "xmark").font(.system(size: 8, weight: .bold)).foregroundStyle(.tertiary) }
                }
                .padding(.horizontal, 9).padding(.vertical, 5)
                .background(Capsule().fill(Color.primary.opacity(0.07)))
            }
        }
    }
}

struct FlowLayout: Layout {
    var spacing: CGFloat = 6
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? 400
        var x: CGFloat = 0, y: CGFloat = 0, line: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(.unspecified)
            if x + size.width > width, x > 0 { x = 0; y += line + spacing; line = 0 }
            x += size.width + spacing
            line = max(line, size.height)
        }
        return CGSize(width: width, height: y + line)
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX, y = bounds.minY, line: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(.unspecified)
            if x + size.width > bounds.maxX, x > bounds.minX { x = bounds.minX; y += line + spacing; line = 0 }
            view.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + spacing
            line = max(line, size.height)
        }
    }
}

// MARK: Activity

struct Activity3C: View {
    @ObservedObject var settings: ProductSettings
    var body: some View {
        VStack(spacing: 16) {
            HStack(spacing: 12) {
                Stat(value: "1,284", label: "Actions this week", symbol: "hand.tap.fill", tint: .blue)
                Stat(value: "37", label: "Sessions", symbol: "person.2.fill", tint: .purple)
                Stat(value: "3", label: "Refused (blocked)", symbol: "hand.raised.fill", tint: .orange)
                Stat(value: "2.1 MB", label: "Stored on this Mac", symbol: "internaldrive.fill", tint: .gray)
            }
            .padding(.top, 6)
            Card(title: "This week", symbol: "chart.bar.fill") { WeekBars() }
            HStack(alignment: .top, spacing: 16) {
                Card(title: "History", symbol: "clock.arrow.circlepath") {
                    Toggle("Keep an activity history", isOn: $settings.historyEnabled)
                    Row3C(title: "Keep for") {
                        Picker("", selection: $settings.retention) { ForEach(Retention.allCases) { Text($0.title).tag($0) } }.labelsHidden().frame(width: 120)
                    }
                    Toggle("Save window thumbnails", isOn: $settings.thumbnails)
                    Toggle("Let agents keep the display on", isOn: $settings.displayAwake)
                }
                Card(title: "Your data", symbol: "lock.fill") {
                    Text("Only metadata is kept: time, app, action and the agent's one-line summary. Typed text, keys and clipboard contents are never stored.")
                        .font(.system(size: 12)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    HStack {
                        Button("Open Timeline…") {}
                        Button("Export…") {}
                        Spacer()
                        Button("Clear…", role: .destructive) {}
                    }
                }
            }
        }
        .toggleStyle(.switch)
        .controlSize(.small)
    }
}

struct Stat: View {
    let value: String
    let label: String
    let symbol: String
    let tint: Color
    var body: some View {
        Card(title: "") {
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(value).font(.system(size: 22, weight: .semibold, design: .rounded))
                    Text(label).font(.system(size: 11)).foregroundStyle(.secondary)
                }
                Spacer()
                Image(systemName: symbol).foregroundStyle(tint)
            }
            .padding(.top, -14)
        }
    }
}

struct WeekBars: View {
    let values: [[Double]] = [[40, 20, 8], [80, 35, 0], [55, 60, 12], [120, 30, 20], [90, 70, 6], [30, 10, 0], [64, 44, 18]]
    var body: some View {
        HStack(alignment: .bottom, spacing: 18) {
            ForEach(Array(values.enumerated()), id: \.offset) { index, day in
                VStack(spacing: 4) {
                    VStack(spacing: 1.5) {
                        ForEach(Array(day.enumerated().reversed()), id: \.offset) { session, value in
                            RoundedRectangle(cornerRadius: 3).fill(Sample.sessions[session].color).frame(width: 34, height: value * 0.62)
                        }
                    }
                    Text(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][index]).font(.system(size: 10)).foregroundStyle(.secondary)
                }
            }
            Spacer()
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Sample.sessions) { session in
                    HStack(spacing: 6) { Circle().fill(session.color).frame(width: 8, height: 8); Text(session.client).font(.system(size: 11.5)) }
                }
            }
        }
        .frame(height: 118, alignment: .bottom)
    }
}

// MARK: General

struct General3C: View {
    @ObservedObject var settings: ProductSettings
    var body: some View {
        VStack(spacing: 16) {
            HStack(alignment: .top, spacing: 16) {
                Card(title: "Startup", symbol: "power") {
                    Toggle("Open at login", isOn: $settings.launchAtLogin)
                    Row3C(title: "Menu bar item") {
                        Picker("", selection: $settings.menuBarItem) { ForEach(MenuBarVisibility.allCases) { Text($0.title).tag($0) } }.labelsHidden().frame(width: 200)
                    }
                    Row3C(title: "Stop everything") { KeyCaps(keys: ["⌃", "⌥", "⌘", "."]) }
                }
                Card(title: "Sounds", symbol: "speaker.wave.2.fill") {
                    Toggle("Play sounds", isOn: $settings.soundsEnabled)
                    Row3C(title: "Sound") {
                        Picker("", selection: $settings.soundName) { ForEach(["Tink", "Pop", "Glass"], id: \.self) { Text($0).tag($0) } }.labelsHidden().frame(width: 110)
                    }
                    ForEach(SoundEvent.allCases) { event in Toggle(event.title, isOn: .member($settings.soundEvents, event)).toggleStyle(.checkbox) }
                }
            }
            HStack(alignment: .top, spacing: 16) {
                Card(title: "Bring apps to the front", symbol: "macwindow.on.rectangle") {
                    Picker("", selection: $settings.foreground) { ForEach(ForegroundMode.allCases) { Text($0.title).tag($0) } }.pickerStyle(.segmented).labelsHidden()
                    Text("Agents work in the background; some apps only take input in front.").font(.system(size: 11.5)).foregroundStyle(.secondary)
                }
                Card(title: "Permissions", symbol: "lock.shield") {
                    ForEach([PermissionKind.accessibility, .screenRecording, .browser]) { kind in
                        HStack(spacing: 8) {
                            GlyphFor(kind: kind, size: 20)
                            Text(kind == .browser ? "Google Chrome" : kind.title).font(.system(size: 12.5))
                            Spacer()
                            Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
                        }
                    }
                }
            }
        }
        .toggleStyle(.switch)
        .controlSize(.small)
        .padding(.top, 6)
    }
}
