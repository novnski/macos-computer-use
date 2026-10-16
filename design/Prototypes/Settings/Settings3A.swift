import AppKit
import SwiftUI

// 3A · System Settings. A sidebar of coloured glyph rows grouped like System Settings, a search
// field, a status card for what agents are doing now, and grouped-form panes with a large header.
// Liquid Glass: the sidebar is the floating glass pane of NavigationSplitView and the toolbar holds
// glass back/forward buttons; 14/15: the classic full-height sidebar and unified toolbar.
//
// Window: 780 × 580, resizable (min 680 × 460), opened from the menu's Settings… (⌘,).

struct Settings3A: View {
    @ObservedObject var settings: ProductSettings
    @State var selection: SettingsPane
    @Environment(\.glassSnapshotPass) private var pass

    var body: some View {
        if case .live = pass {
            NavigationSplitView {
                List(selection: Binding($selection)) {
                    Settings3AStatusCard()
                    ForEach(Array(SettingsPane.groups.enumerated()), id: \.offset) { _, group in
                        Section { ForEach(group) { pane in Settings3ARow(pane: pane, selected: false).tag(pane) } }
                    }
                }
                .listStyle(.sidebar)
                .searchable(text: .constant(""), placement: .sidebar)
                .navigationSplitViewColumnWidth(min: 200, ideal: 220, max: 260)
            } detail: {
                PaneView(pane: selection, settings: settings)
                    .navigationTitle(selection.title)
            }
        } else {
            // Offscreen replica of the split view (the renderer cannot draw the glass sidebar).
            HStack(spacing: 0) {
                Settings3ASidebar(selection: selection)
                    .frame(width: 224)
                    .frame(maxHeight: .infinity)
                    .modifier(SidebarPane())
                VStack(spacing: 0) {
                    Settings3ADetailHeader(title: selection.title)
                    PaneView(pane: selection, settings: settings)
                        .scrollContentBackground(.hidden)
                }
            }
            .background(Color(nsColor: .windowBackgroundColor))
            .ignoresSafeArea()
        }
    }
}

private struct Settings3ASidebar: View {
    let selection: SettingsPane
    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                Text("Search").foregroundStyle(.tertiary)
                Spacer()
            }
            .font(.system(size: 13))
            .padding(.horizontal, 8).frame(height: 28)
            .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.primary.opacity(0.06)))
            .padding(.bottom, 10)
            Settings3AStatusCard().padding(.bottom, 8)
            ForEach(Array(SettingsPane.groups.enumerated()), id: \.offset) { index, group in
                ForEach(group) { pane in Settings3ARow(pane: pane, selected: pane == selection) }
                if index < SettingsPane.groups.count - 1 { Spacer().frame(height: 10) }
            }
            Spacer()
        }
        .padding(.horizontal, 10)
    }
}

/// What agents are doing right now, at the top of the sidebar (where System Settings shows the
/// Apple Account).
struct Settings3AStatusCard: View {
    var body: some View {
        HStack(spacing: 10) {
            Image(nsImage: ProductIcon.image).resizable().interpolation(.high).frame(width: 36, height: 36)
            VStack(alignment: .leading, spacing: 1) {
                Text("macOS Computer Use").font(.system(size: 13, weight: .semibold))
                HStack(spacing: 4) {
                    Circle().fill(Color.green).frame(width: 6, height: 6)
                    Text("2 agents working").font(.system(size: 11)).foregroundStyle(.secondary)
                }
            }
        }
        .padding(.horizontal, 6).padding(.vertical, 4)
    }
}

struct Settings3ARow: View {
    let pane: SettingsPane
    let selected: Bool
    @Environment(\.designGeneration) private var generation
    var body: some View {
        let legacySelected = selected && generation == .legacy
        HStack(spacing: 8) {
            PaneGlyph(pane: pane, size: 22)
            Text(pane.title).font(.system(size: 13)).foregroundStyle(legacySelected ? Color.white : Color.primary)
            Spacer()
        }
        .padding(.horizontal, 6).frame(height: 30)
        .background(RoundedRectangle(cornerRadius: generation == .liquidGlass ? 10 : 6, style: .continuous)
            .fill(selected ? (generation == .liquidGlass ? Color.primary.opacity(0.10) : Color.accentColor) : .clear))
    }
}

private struct Settings3ADetailHeader: View {
    let title: String
    @Environment(\.designGeneration) private var generation
    var body: some View {
        HStack(spacing: 10) {
            HStack(spacing: 0) {
                Image(systemName: "chevron.left").frame(width: 30)
                Divider().frame(height: 16).opacity(generation == .liquidGlass ? 0.6 : 0)
                Image(systemName: "chevron.right").frame(width: 30).foregroundStyle(.tertiary)
            }
            .font(.system(size: 13, weight: .semibold))
            .frame(height: 30)
            .modifier(HeaderButtonChrome())
            Text(title).font(.system(size: generation == .liquidGlass ? 15 : 13, weight: .bold))
            Spacer()
        }
        .padding(.horizontal, 14)
        .frame(height: 52)
    }
}

private struct HeaderButtonChrome: ViewModifier {
    @Environment(\.designGeneration) private var generation
    func body(content: Content) -> some View {
        if generation == .liquidGlass {
            content.glassSurface(Capsule(), weight: .regular)
        } else {
            content.foregroundStyle(.secondary)
        }
    }
}
