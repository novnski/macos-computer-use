import AppKit
import SwiftUI

// 3B · Classic preferences. The Mac's own settings shape (Safari, Mail, Xcode): toolbar tabs with
// symbols, a compact window that resizes to each tab with an animation, and right-aligned column
// forms. Blocked apps and websites share one tab. Native and dense; nothing to learn.
//
// Built with NSTabViewController (tabStyle .toolbar, window toolbarStyle .preference), each tab an
// NSHostingController with the pane below; the system animates the resize between tabs.

enum Settings3BTab: String, CaseIterable {
    case general, cursor, notices, blocked, activity, advanced
    var label: String {
        switch self {
        case .general: return "General"
        case .cursor: return "Cursor"
        case .notices: return "Notices"
        case .blocked: return "Blocked"
        case .activity: return "Activity"
        case .advanced: return "Advanced"
        }
    }
    var symbol: String {
        switch self {
        case .general: return "gearshape"
        case .cursor: return "cursorarrow"
        case .notices: return "bell.badge"
        case .blocked: return "hand.raised"
        case .activity: return "clock.arrow.circlepath"
        case .advanced: return "wrench.and.screwdriver"
        }
    }
    var size: CGSize {
        switch self {
        case .general: return CGSize(width: 620, height: 430)
        case .cursor: return CGSize(width: 620, height: 400)
        case .notices: return CGSize(width: 620, height: 430)
        case .blocked: return CGSize(width: 620, height: 500)
        case .activity: return CGSize(width: 620, height: 290)
        case .advanced: return CGSize(width: 620, height: 300)
        }
    }
}

struct Settings3BPane: View {
    let tab: Settings3BTab
    @ObservedObject var settings: ProductSettings
    var body: some View {
        Group {
            switch tab {
            case .general: ClassicGeneral(settings: settings)
            case .cursor: ClassicCursor(settings: settings)
            case .notices: ClassicNotices(settings: settings)
            case .blocked: Blocked3BPane(settings: settings)
            case .activity: ClassicActivity(settings: settings)
            case .advanced: AdvancedPane(settings: settings)
            }
        }
        .environment(\.paneLayout, .columns)
        .modifier(PaneFormStyle(layout: .columns))
        .frame(width: tab.size.width, height: tab.size.height, alignment: .top)
    }
}

/// Apps and websites in one classic tab: two bordered lists with +/− under each.
struct Blocked3BPane: View {
    @ObservedObject var settings: ProductSettings
    @State private var passwordManagers = true
    @State private var finance = true
    var body: some View {
        Form {
            LabeledContent("Blocked apps:") {
                VStack(alignment: .leading, spacing: 6) {
                    ClassicList(rows: settings.blockedApps.map { AnyView(BlockedAppRow(app: $0)) }, height: 120)
                    AddRemoveBar()
                    Toggle("Password managers and Keychain Access", isOn: $passwordManagers)
                    Toggle("Banking, finance and crypto apps", isOn: $finance)
                }
            }
            LabeledContent("Blocked websites:") {
                VStack(alignment: .leading, spacing: 6) {
                    ClassicList(rows: settings.blockedSites.map { AnyView(BlockedSiteRow(site: $0)) }, height: 140, rowHeight: 34)
                    AddRemoveBar()
                }
            }
            LabeledContent("") {
                Text("Agents can never use blocked apps or sites. Requests are refused at once, without asking you, and the agent is told why.")
                    .font(.system(size: 11)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true).frame(width: 380, alignment: .leading)
            }
        }
    }
}

/// A bordered list box in the classic style.
struct ClassicList: View {
    let rows: [AnyView]
    var height: CGFloat = 120
    var rowHeight: CGFloat = 38
    @Environment(\.designGeneration) private var generation
    var body: some View {
        VStack(spacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.offset) { index, row in
                row.padding(.horizontal, 8).frame(height: rowHeight)
                    .background(index % 2 == 1 ? Color.primary.opacity(0.035) : .clear)
            }
            Spacer(minLength: 0)
        }
        .frame(width: 380, height: height, alignment: .top)
        .background(Color(nsColor: .controlBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: generation == .liquidGlass ? 10 : 4, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: generation == .liquidGlass ? 10 : 4, style: .continuous).strokeBorder(Color.primary.opacity(0.15), lineWidth: 0.5))
    }
}

/// The product's window controller for 3B.
final class Settings3BController {
    static func makeTabController(settings: ProductSettings, selected: Settings3BTab, wrap: (AnyView) -> AnyView = { $0 }) -> NSTabViewController {
        let tabs = NSTabViewController()
        tabs.tabStyle = .toolbar
        tabs.transitionOptions = [.crossfade, .allowUserInteraction]
        for tab in Settings3BTab.allCases {
            let controller = NSHostingController(rootView: wrap(AnyView(Settings3BPane(tab: tab, settings: settings))))
            controller.preferredContentSize = tab.size
            let item = NSTabViewItem(viewController: controller)
            item.label = tab.label
            item.image = NSImage(systemSymbolName: tab.symbol, accessibilityDescription: tab.label)
            tabs.addTabViewItem(item)
        }
        tabs.selectedTabViewItemIndex = Settings3BTab.allCases.firstIndex(of: selected) ?? 0
        return tabs
    }
}

// MARK: Classic panes: "Label:" on the left, controls stacked on the right.

struct ClassicGeneral: View {
    @ObservedObject var settings: ProductSettings
    var body: some View {
        Form {
            LabeledContent("Startup:") {
                VStack(alignment: .leading, spacing: 8) {
                    Toggle("Open at login", isOn: $settings.launchAtLogin)
                    Picker("Menu bar item:", selection: $settings.menuBarItem) { ForEach(MenuBarVisibility.allCases) { Text($0.title).tag($0) } }.fixedSize()
                }
            }
            Divider().padding(.vertical, 4)
            LabeledContent("Sounds:") {
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Toggle("Play", isOn: $settings.soundsEnabled)
                        Picker("", selection: $settings.soundName) { ForEach(["Tink", "Pop", "Glass", "Purr", "Submarine"], id: \.self) { Text($0).tag($0) } }.labelsHidden().fixedSize()
                        Text("when:").foregroundStyle(.secondary)
                    }
                    ForEach(SoundEvent.allCases) { event in Toggle(event.title, isOn: .member($settings.soundEvents, event)).padding(.leading, 18) }
                }
            }
            Divider().padding(.vertical, 4)
            LabeledContent("Bring apps forward:") {
                VStack(alignment: .leading, spacing: 4) {
                    Picker("", selection: $settings.foreground) { ForEach(ForegroundMode.allCases) { Text($0.title).tag($0) } }.pickerStyle(.radioGroup).labelsHidden()
                    Text("Some apps only take input in front. Agents otherwise stay in the background.").font(.system(size: 11)).foregroundStyle(.secondary)
                }
            }
            Divider().padding(.vertical, 4)
            LabeledContent("Stop all computer use:") {
                HStack(spacing: 8) { KeyCaps(keys: ["⌃", "⌥", "⌘", "."]); Button("Change…") {}.controlSize(.small) }
            }
        }
    }
}

struct ClassicCursor: View {
    @ObservedObject var settings: ProductSettings
    var body: some View {
        Form {
            LabeledContent("Style:") { CursorStylePicker(selection: $settings.cursorStyle) }
            LabeledContent("Size:") {
                HStack(spacing: 8) {
                    Text("Small").font(.system(size: 11)).foregroundStyle(.secondary)
                    Slider(value: $settings.cursorSize, in: 0.75...1.75).frame(width: 200)
                    Text("Large").font(.system(size: 11)).foregroundStyle(.secondary)
                }
            }
            Divider().padding(.vertical, 4)
            LabeledContent("Color:") {
                HStack(spacing: 10) {
                    Picker("", selection: $settings.cursorColor) { ForEach(CursorColorMode.allCases) { Text($0.title).tag($0) } }.labelsHidden().fixedSize()
                    ColorSwatches(mode: settings.cursorColor)
                }
            }
            LabeledContent("Label:") {
                Picker("", selection: $settings.labels) { ForEach(LabelContent.allCases) { Text($0.title).tag($0) } }.labelsHidden().fixedSize()
            }
            Divider().padding(.vertical, 4)
            LabeledContent("Motion:") {
                VStack(alignment: .leading, spacing: 6) {
                    Toggle("Thinking animation between actions", isOn: $settings.thinking)
                    Toggle("Click ripples", isOn: $settings.clickRipples)
                    Toggle("Show the path while moving", isOn: $settings.trail)
                }
            }
        }
    }
}

struct ClassicNotices: View {
    @ObservedObject var settings: ProductSettings
    var body: some View {
        Form {
            LabeledContent("Notices:") { Toggle("Show a notice when agents start and finish", isOn: $settings.noticesEnabled) }
            LabeledContent("Position:") {
                HStack(alignment: .top, spacing: 12) {
                    NoticePositionPicker(selection: $settings.noticePosition, width: 180)
                    Picker("", selection: $settings.noticePosition) { ForEach(NoticePosition.allCases) { Text($0.title).tag($0) } }.pickerStyle(.radioGroup).labelsHidden()
                }
            }
            LabeledContent("Stays for:") {
                HStack(spacing: 8) {
                    Slider(value: $settings.noticeDuration, in: 2...10, step: 1).frame(width: 160)
                    Text("\(Int(settings.noticeDuration)) seconds").monospacedDigit().foregroundStyle(.secondary)
                }
            }
            Divider().padding(.vertical, 4)
            LabeledContent("Show when an agent:") {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(NoticeEvent.allCases) { event in Toggle(event.title, isOn: .member($settings.noticeEvents, event)) }
                }
            }
            LabeledContent("Accessibility:") {
                VStack(alignment: .leading, spacing: 6) {
                    Toggle("Announce with VoiceOver", isOn: $settings.announce)
                    Toggle("Hide while sharing the screen", isOn: $settings.hideWhileSharing)
                }
            }
        }
    }
}

struct ClassicActivity: View {
    @ObservedObject var settings: ProductSettings
    var body: some View {
        Form {
            LabeledContent("History:") {
                VStack(alignment: .leading, spacing: 8) {
                    Toggle("Keep an activity history", isOn: $settings.historyEnabled)
                    Picker("Remove entries after:", selection: $settings.retention) { ForEach(Retention.allCases) { Text($0.title).tag($0) } }.fixedSize()
                    Text("1,284 actions · 2.1 MB on this Mac. Typed text, keys and clipboard contents are never stored.")
                        .font(.system(size: 11)).foregroundStyle(.secondary).frame(width: 360, alignment: .leading).fixedSize(horizontal: false, vertical: true)
                }
            }
            LabeledContent("Privacy:") {
                VStack(alignment: .leading, spacing: 6) {
                    Toggle("Save window thumbnails", isOn: $settings.thumbnails)
                    Toggle("Let agents keep the display on", isOn: $settings.displayAwake)
                }
            }
            Divider().padding(.vertical, 4)
            LabeledContent("") {
                HStack(spacing: 8) { Button("Open Timeline…") {}; Button("Export…") {}; Button("Clear History…") {} }
            }
        }
    }
}
