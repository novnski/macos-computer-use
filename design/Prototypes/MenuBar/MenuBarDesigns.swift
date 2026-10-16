import AppKit
import SwiftUI

// 4A/4B/4C menu-bar items. Glyphs are template images (monochrome, they follow the menu bar's
// appearance); the active state animates by redrawing the image at ~12 fps only while agents work.

// MARK: 4A · Native menu, app-centric

/// The dart; active adds an orbiting arc at the tip (the cursor's "thinking" ring), paused adds
/// pause bars.
struct Glyph4A: View {
    let state: MenuBarState
    var phase: Double = 0.2
    var size: CGFloat = 16
    var body: some View {
        ZStack(alignment: .topLeading) {
            let dart = PolygonShape(polygon: PointerArt.dart)
            Group {
                if state == .active {
                    dart.fill(.primary)
                } else {
                    dart.stroke(.primary, style: StrokeStyle(lineWidth: size * 0.085, lineJoin: .round))
                }
            }
            .frame(width: size * 0.62, height: size * 0.86)
            .offset(x: size * 0.22, y: size * 0.12)
            if state == .active {
                // One dot orbiting the tip: the cursor's thinking motion at menu-bar scale.
                let angle = (phase * 2 - 0.75) * Double.pi
                Circle().fill(.primary)
                    .frame(width: size * 0.2, height: size * 0.2)
                    .offset(x: size * 0.22 + cos(angle) * size * 0.3 - size * 0.1, y: size * 0.14 + sin(angle) * size * 0.3 - size * 0.1)
            }
            if state == .paused {
                HStack(spacing: size * 0.07) {
                    Capsule().frame(width: size * 0.11, height: size * 0.36)
                    Capsule().frame(width: size * 0.11, height: size * 0.36)
                }
                .foregroundStyle(.primary)
                .offset(x: size * 0.70, y: size * 0.62)
            }
        }
        .frame(width: size * 1.05, height: size, alignment: .topLeading)
    }
}

enum Menu4A {
    static var entries: [MenuEntry] {
        [
            .header(title: "macOS Computer Use", subtitle: "2 agents working · ⌃⌥⌘. stops everything"),
            .separator,
            .section("In Use"),
            .item(MenuItemSpec(title: "Safari", appPath: Sample.path("Safari"), detail: "Claude · Typing…", submenu: true, highlighted: true, dot: Sample.sessions[0].color)),
            .item(MenuItemSpec(title: "TextEdit", appPath: Sample.path("TextEdit"), detail: "Codex · Clicking “Format”", submenu: true, dot: Sample.sessions[1].color)),
            .separator,
            .item(MenuItemSpec(title: "Pause Computer Use", symbol: "pause.circle")),
            .item(MenuItemSpec(title: "Stop All Computer Use", symbol: "stop.circle", shortcut: "⌃⌥⌘.")),
            .separator,
            .item(MenuItemSpec(title: "Activity Timeline…", symbol: "clock.arrow.circlepath")),
            .item(MenuItemSpec(title: "Settings…", symbol: "gearshape", shortcut: "⌘,")),
            .item(MenuItemSpec(title: "Permissions & Setup…", symbol: "lock.shield")),
            .separator,
            .item(MenuItemSpec(title: "Quit macOS Computer Use", shortcut: "⌘Q")),
        ]
    }
    static var submenu: [MenuEntry] {
        [
            .header(title: "Claude in Safari", subtitle: "Typing… · 4 min · 38 actions"),
            .separator,
            .item(MenuItemSpec(title: "Stop Using Safari", symbol: "hand.raised")),
            .item(MenuItemSpec(title: "Stop Claude", symbol: "stop.circle")),
            .item(MenuItemSpec(title: "Show in Timeline", symbol: "clock")),
        ]
    }
    static var paused: [MenuEntry] {
        [
            .header(title: "macOS Computer Use", subtitle: "Paused · agents can't act until you resume"),
            .separator,
            .item(MenuItemSpec(title: "Resume Computer Use", symbol: "play.circle", highlighted: true)),
            .item(MenuItemSpec(title: "Stop All Computer Use", symbol: "stop.circle", shortcut: "⌃⌥⌘.")),
            .separator,
            .item(MenuItemSpec(title: "Activity Timeline…", symbol: "clock.arrow.circlepath")),
            .item(MenuItemSpec(title: "Settings…", symbol: "gearshape", shortcut: "⌘,")),
        ]
    }
}

// MARK: 4B · Control Center panel

/// A disc with the dart knocked out; active pulses a ring outward, paused swaps in pause bars.
struct Glyph4B: View {
    let state: MenuBarState
    var phase: Double = 0.35
    var size: CGFloat = 16
    var body: some View {
        ZStack {
            if state == .active {
                Circle().stroke(.primary.opacity(0.5 * (1 - phase)), lineWidth: size * 0.07)
                    .frame(width: size * (0.82 + 0.36 * phase), height: size * (0.82 + 0.36 * phase))
                KnockoutDisc().fill(.primary, style: FillStyle(eoFill: true))
                    .frame(width: size * 0.82, height: size * 0.82)
            } else {
                Circle().stroke(.primary, lineWidth: size * 0.08).frame(width: size * 0.78, height: size * 0.78)
                if state == .paused {
                    HStack(spacing: size * 0.08) {
                        Capsule().frame(width: size * 0.1, height: size * 0.34)
                        Capsule().frame(width: size * 0.1, height: size * 0.34)
                    }
                    .foregroundStyle(.primary)
                } else {
                    PolygonShape(polygon: PointerArt.dart, centered: true).fill(.primary)
                        .frame(width: size * 0.32, height: size * 0.44).offset(x: size * 0.02)
                }
            }
        }
        .frame(width: size * 1.2, height: size)
    }
}

/// A disc with the dart cut out (even-odd), so the glyph stays a single template shape.
struct KnockoutDisc: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path(ellipseIn: rect)
        let dart = CGRect(x: rect.midX - rect.width * 0.20, y: rect.midY - rect.height * 0.29, width: rect.width * 0.44, height: rect.height * 0.58)
        path.addPath(Path(PointerArt.dart.path(in: dart, anchorTopLeft: false)))
        return path
    }
}

struct Panel4B: View {
    var paused = false
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                Image(nsImage: ProductIcon.image).resizable().interpolation(.high).frame(width: 30, height: 30)
                VStack(alignment: .leading, spacing: 1) {
                    Text("macOS Computer Use").font(.system(size: 13, weight: .semibold))
                    Text(paused ? "Paused" : "2 agents working").font(.system(size: 11)).foregroundStyle(paused ? .orange : .secondary)
                }
                Spacer()
                Image(systemName: paused ? "play.fill" : "pause.fill")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(paused ? Color.white : Color.primary)
                    .frame(width: 34, height: 34)
                    .background(Circle().fill(paused ? Color.accentColor : Color.primary.opacity(0.10)))
            }
            VStack(spacing: 8) {
                ForEach(Array(Sample.sessions.prefix(2))) { session in SessionCard4B(session: session, paused: paused) }
            }
            VStack(alignment: .leading, spacing: 7) {
                Text("Recent").font(.system(size: 11, weight: .semibold)).foregroundStyle(.secondary)
                RecentRow4B(time: "9:41", app: "Safari", text: "Opens the order confirmation")
                RecentRow4B(time: "9:40", app: "TextEdit", text: "Makes the heading bold")
                RecentRow4B(time: "9:38", app: "Safari", text: "Searches for “flight to Lisbon”")
            }
            HStack(spacing: 8) {
                PanelButton4B(title: "Timeline", symbol: "clock.arrow.circlepath")
                PanelButton4B(title: "Settings", symbol: "gearshape")
                PanelButton4B(title: "Stop All", symbol: "stop.fill", tint: .red)
            }
        }
        .padding(14)
        .frame(width: 340)
        .glassSurface(RoundedRectangle(cornerRadius: 22, style: .continuous), weight: .chrome, legacyMaterial: .regularMaterial)
    }
}

struct SessionCard4B: View {
    let session: SampleSession
    var paused = false
    var body: some View {
        HStack(spacing: 10) {
            ZStack {
                Circle().fill(session.color).frame(width: 30, height: 30)
                PolygonShape(polygon: PointerArt.dart, centered: true).fill(.white).frame(width: 11, height: 15).offset(x: 1)
            }
            VStack(alignment: .leading, spacing: 1) {
                Text(session.client).font(.system(size: 13, weight: .semibold))
                Text(paused ? "\(session.app) · Paused" : "\(session.app) · \(session.activity)").font(.system(size: 11.5)).foregroundStyle(.secondary)
            }
            Spacer()
            AppIconView(path: session.appPath, size: 26)
            Image(systemName: "xmark").font(.system(size: 10, weight: .bold)).foregroundStyle(.secondary)
                .frame(width: 22, height: 22).background(Circle().fill(Color.primary.opacity(0.08)))
        }
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(Color.primary.opacity(0.06)))
    }
}

struct RecentRow4B: View {
    let time: String
    let app: String
    let text: String
    var body: some View {
        HStack(spacing: 8) {
            Text(time).font(.system(size: 11).monospacedDigit()).foregroundStyle(.secondary).frame(width: 30, alignment: .leading)
            AppIconView(path: Sample.path(app), size: 16)
            Text(text).font(.system(size: 12)).lineLimit(1)
            Spacer()
            Image(systemName: "checkmark").font(.system(size: 9, weight: .bold)).foregroundStyle(.green)
        }
    }
}

struct PanelButton4B: View {
    let title: String
    let symbol: String
    var tint: Color? = nil
    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: symbol).font(.system(size: 11, weight: .semibold))
            Text(title).font(.system(size: 12, weight: .medium))
        }
        .foregroundStyle(tint == nil ? Color.primary : Color.white)
        .frame(maxWidth: .infinity).frame(height: 30)
        .background(Capsule().fill(tint.map { AnyShapeStyle($0.opacity(0.9)) } ?? AnyShapeStyle(Color.primary.opacity(0.08))))
    }
}

// MARK: 4C · Session-centric menu with a count

/// The dart with the number of working sessions beside it; hidden while idle; paused shows a
/// slashed dart.
struct Glyph4C: View {
    let state: MenuBarState
    var count = 2
    var size: CGFloat = 16
    var body: some View {
        HStack(spacing: size * 0.18) {
            ZStack {
                PolygonShape(polygon: PointerArt.dart)
                    .fill(state == .active ? AnyShapeStyle(Color.primary) : AnyShapeStyle(Color.primary.opacity(0.0)))
                    .overlay(PolygonShape(polygon: PointerArt.dart).stroke(.primary.opacity(state == .idle ? 0.35 : state == .paused ? 1 : 0), style: StrokeStyle(lineWidth: size * 0.08, lineJoin: .round, dash: state == .idle ? [size * 0.15, size * 0.1] : [])))
                    .frame(width: size * 0.62, height: size * 0.86)
            }
            if state == .active {
                Text("\(count)").font(.system(size: size * 0.82, weight: .semibold, design: .rounded)).monospacedDigit()
            }
            if state == .paused {
                Text("Paused").font(.system(size: size * 0.72, weight: .semibold))
            }
        }
        .foregroundStyle(.primary)
        .frame(height: size)
    }
}

enum Menu4C {
    static var entries: [MenuEntry] {
        [
            .custom(AnyView(Header4C()), height: 52),
            .separator,
            .item(MenuItemSpec(title: "Claude", detail: "Safari · Typing… · 4 min", dot: Sample.sessions[0].color)),
            .item(MenuItemSpec(title: "Stop Claude", symbol: "stop.circle", highlighted: true)),
            .separator,
            .item(MenuItemSpec(title: "Codex", detail: "TextEdit · Clicking “Format” · 1 min", dot: Sample.sessions[1].color)),
            .item(MenuItemSpec(title: "Stop Codex", symbol: "stop.circle")),
            .separator,
            .custom(AnyView(Controls4C()), height: 44),
            .separator,
            .item(MenuItemSpec(title: "Timeline…", symbol: "clock.arrow.circlepath")),
            .item(MenuItemSpec(title: "Settings…", symbol: "gearshape", shortcut: "⌘,")),
        ]
    }
}

struct Header4C: View {
    var body: some View {
        HStack(spacing: 10) {
            HStack(spacing: -6) {
                ForEach(Array(Sample.sessions.prefix(2))) { session in
                    ZStack {
                        Circle().fill(session.color).frame(width: 26, height: 26)
                        Circle().strokeBorder(.white, lineWidth: 1.5).frame(width: 26, height: 26)
                        PolygonShape(polygon: PointerArt.dart, centered: true).fill(.white).frame(width: 9, height: 12).offset(x: 1)
                    }
                }
            }
            VStack(alignment: .leading, spacing: 1) {
                Text("2 agents working").font(.system(size: 13, weight: .semibold))
                Text("in Safari and TextEdit").font(.system(size: 11)).foregroundStyle(.secondary)
            }
            Spacer()
        }
        .padding(.horizontal, 9)
    }
}

struct Controls4C: View {
    var body: some View {
        HStack(spacing: 8) {
            Label("Pause All", systemImage: "pause.fill").font(.system(size: 12, weight: .medium))
                .frame(maxWidth: .infinity).frame(height: 28)
                .background(Capsule().fill(Color.primary.opacity(0.08)))
            Label("Stop All  ⌃⌥⌘.", systemImage: "stop.fill").font(.system(size: 12, weight: .medium)).foregroundStyle(.white)
                .frame(maxWidth: .infinity).frame(height: 28)
                .background(Capsule().fill(Color.red.opacity(0.9)))
        }
        .padding(.horizontal, 9)
    }
}
