import AppKit
import SwiftUI

// Menus as data: one description builds the product's NSMenu and draws the offscreen mock (the
// system draws real menus, which cannot be rendered offscreen).

enum MenuBarState: String, CaseIterable { case idle, active, paused }

struct MenuItemSpec {
    var title: String
    var symbol: String? = nil
    var appPath: String? = nil
    var detail: String? = nil
    var shortcut: String? = nil
    var submenu = false
    var destructive = false
    var enabled = true
    /// The row under the pointer in the mock.
    var highlighted = false
    var dot: Color? = nil
}

enum MenuEntry {
    case header(title: String, subtitle: String)
    case section(String)
    case item(MenuItemSpec)
    case separator
    case custom(AnyView, height: CGFloat)
}

enum MenuBuilder {
    /// The product menu. Item actions are wired by the caller through `target`/`action` lookups.
    @MainActor static func menu(_ entries: [MenuEntry], target: AnyObject? = nil, action: Selector? = nil) -> NSMenu {
        let menu = NSMenu()
        menu.autoenablesItems = false
        for entry in entries {
            switch entry {
            case .header(let title, let subtitle):
                let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
                if #available(macOS 14.4, *) { item.subtitle = subtitle }
                item.isEnabled = false
                menu.addItem(item)
            case .section(let title):
                menu.addItem(NSMenuItem.sectionHeader(title: title))
            case .separator:
                menu.addItem(.separator())
            case .custom(let view, let height):
                let item = NSMenuItem()
                let host = NSHostingView(rootView: view)
                host.frame = NSRect(x: 0, y: 0, width: 300, height: height)
                item.view = host
                menu.addItem(item)
            case .item(let spec):
                let item = NSMenuItem(title: spec.title, action: action, keyEquivalent: "")
                item.target = target
                item.isEnabled = spec.enabled
                if let symbol = spec.symbol { item.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil) }
                if let path = spec.appPath { let icon = NSWorkspace.shared.icon(forFile: path); icon.size = NSSize(width: 16, height: 16); item.image = icon }
                if #available(macOS 14.4, *), let detail = spec.detail { item.subtitle = detail }
                if spec.submenu { item.submenu = NSMenu() }
                menu.addItem(item)
            }
        }
        return menu
    }
}

/// The offscreen mock of a menu in each generation's chrome.
struct MenuMock: View {
    let entries: [MenuEntry]
    var width: CGFloat = 300
    @Environment(\.designGeneration) private var generation

    var body: some View {
        let radius: CGFloat = generation == .liquidGlass ? 14 : 7
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(entries.enumerated()), id: \.offset) { _, entry in row(entry) }
        }
        .padding(.vertical, 5)
        .padding(.horizontal, 5)
        .frame(width: width)
        .glassSurface(RoundedRectangle(cornerRadius: radius, style: .continuous), weight: .chrome, legacyMaterial: .regularMaterial)
    }

    @ViewBuilder func row(_ entry: MenuEntry) -> some View {
        switch entry {
        case .header(let title, let subtitle):
            VStack(alignment: .leading, spacing: 1) {
                Text(title).font(.system(size: 13, weight: .semibold))
                Text(subtitle).font(.system(size: 11)).foregroundStyle(.secondary)
            }
            .padding(.horizontal, 9).padding(.vertical, 5)
        case .section(let title):
            Text(title).font(.system(size: 11, weight: .semibold)).foregroundStyle(.secondary).padding(.horizontal, 9).padding(.top, 6).padding(.bottom, 2)
        case .separator:
            Rectangle().fill(Color.primary.opacity(0.12)).frame(height: 1).padding(.horizontal, 9).padding(.vertical, 5)
        case .custom(let view, let height):
            view.frame(height: height)
        case .item(let spec):
            MenuRowMock(spec: spec)
        }
    }
}

struct MenuRowMock: View {
    let spec: MenuItemSpec
    @Environment(\.designGeneration) private var generation
    var body: some View {
        let lit = spec.highlighted
        HStack(spacing: 7) {
            if let path = spec.appPath {
                AppIconView(path: path, size: spec.detail == nil ? 16 : 22)
            } else if let symbol = spec.symbol {
                Image(systemName: symbol).font(.system(size: 12.5)).frame(width: 16)
                    .foregroundStyle(lit ? Color.white : (spec.destructive ? Color.red : Color.primary.opacity(0.85)))
            }
            VStack(alignment: .leading, spacing: 0) {
                Text(spec.title).font(.system(size: 13))
                if let detail = spec.detail {
                    HStack(spacing: 4) {
                        if let dot = spec.dot { Circle().fill(dot).frame(width: 6, height: 6) }
                        Text(detail).font(.system(size: 11)).foregroundStyle(lit ? Color.white.opacity(0.85) : .secondary)
                    }
                }
            }
            Spacer(minLength: 12)
            if let shortcut = spec.shortcut { Text(shortcut).font(.system(size: 12.5)).foregroundStyle(lit ? Color.white.opacity(0.8) : .secondary) }
            if spec.submenu { Image(systemName: "chevron.right").font(.system(size: 10, weight: .semibold)).foregroundStyle(lit ? Color.white : .secondary) }
        }
        .foregroundStyle(lit ? Color.white : (spec.enabled ? (spec.destructive ? Color.red : Color.primary) : Color.secondary))
        .padding(.horizontal, 9)
        .frame(height: spec.detail == nil ? (generation == .liquidGlass ? 26 : 22) : 38)
        .background(RoundedRectangle(cornerRadius: generation == .liquidGlass ? 8 : 4, style: .continuous).fill(lit ? Color.accentColor : .clear))
    }
}

/// The menu bar across the top of the mock desktop, with this app's status item at `itemX`.
struct MenuBarStripMock<Item: View>: View {
    let width: CGFloat
    var open = true
    @ViewBuilder var item: Item
    @Environment(\.designGeneration) private var generation
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let height: CGFloat = generation == .liquidGlass ? 30 : 25
        HStack(spacing: 18) {
            Image(systemName: "apple.logo").font(.system(size: 14))
            Text("Finder").font(.system(size: 13, weight: .bold))
            ForEach(["File", "Edit", "View", "Go", "Window", "Help"], id: \.self) { Text($0).font(.system(size: 13)) }
            Spacer()
            item
                .padding(.horizontal, 7).frame(height: height - 6)
                .background(open ? AnyView(highlight) : AnyView(Color.clear))
            Image(systemName: "wifi").font(.system(size: 13, weight: .medium))
            Image(systemName: "battery.75percent").font(.system(size: 15))
            Image(systemName: "switch.2").font(.system(size: 13))
            Text("Fri 17 Oct  9:41").font(.system(size: 13))
        }
        .foregroundStyle(scheme == .dark || generation == .liquidGlass && scheme == .dark ? Color.white : Color.black)
        .padding(.horizontal, 16)
        .frame(width: width, height: height)
        .background(barBackground)
    }

    @ViewBuilder var highlight: some View {
        if generation == .liquidGlass {
            Capsule().fill(Color.primary.opacity(0.14))
        } else {
            RoundedRectangle(cornerRadius: 4).fill(Color.primary.opacity(0.16))
        }
    }

    @ViewBuilder var barBackground: some View {
        if generation == .liquidGlass {
            // The macOS 26 menu bar is transparent over the wallpaper.
            LinearGradient(colors: [Color.black.opacity(scheme == .dark ? 0.18 : 0.0), .clear], startPoint: .top, endPoint: .bottom)
        } else {
            Rectangle().fill(scheme == .dark ? Color(white: 0.12).opacity(0.75) : Color.white.opacity(0.72))
        }
    }
}
