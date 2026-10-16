import AppKit
import SwiftUI

// 6A/6B/6C: what opens when the user clicks the menu-bar icon. This is where activity lives now
// that the top-of-screen notices are off by default: the live state, each working agent in its
// cursor colour with the app it is using and for how long, Stop for each app, Stop All (⌃⌥⌘.),
// Pause/Resume, and links to Timeline, Settings and permission status.
//
// Performance (all three): nothing exists while closed. The menu or panel is built on open from the
// feedback state the worker already keeps (`Feedback.state`), durations tick from one 1 Hz timer
// scheduled in the common run-loop modes only while open, activity lines follow the existing
// feedback change notifications coalesced to 4 Hz, and everything is torn down on close. Agent
// actions never wait on this UI.

enum PanelLiveState: String { case idle, active, paused }

struct PanelApp: Identifiable {
    let name: String
    let activity: String
    let minutes: Int
    var id: String { name }
    var path: String { Sample.path(name) }
}

struct PanelSession: Identifiable {
    let client: String
    let color: Color
    let apps: [PanelApp]
    let minutes: Int
    var id: String { client }
}

struct PanelState {
    var live: PanelLiveState
    var sessions: [PanelSession]
    /// A permission that needs the user, shown instead of "all set".
    var attention: String? = nil
    /// The last session, shown while idle.
    var last: String? = nil

    static let sessions = [
        PanelSession(client: "Claude", color: Sample.sessions[0].color, apps: [PanelApp(name: "Safari", activity: "Typing…", minutes: 4), PanelApp(name: "Notes", activity: "Reading “Packing list”", minutes: 1)], minutes: 6),
        PanelSession(client: "Codex", color: Sample.sessions[1].color, apps: [PanelApp(name: "TextEdit", activity: "Clicking “Format”", minutes: 1)], minutes: 2),
    ]
    static let active = PanelState(live: .active, sessions: sessions)
    static let paused = PanelState(live: .paused, sessions: sessions)
    static let idle = PanelState(live: .idle, sessions: [], attention: "Screen Recording needs attention", last: "Claude used Safari and Notes for 6 min · ended 9:41")

    var summary: String {
        switch live {
        case .idle: return "No agents working"
        case .paused: return "Paused · agents can't act until you resume"
        case .active:
            let apps = sessions.flatMap(\.apps).map(\.name)
            return "\(sessions.count) agents · \(apps.count == 2 ? apps.joined(separator: " and ") : "\(apps.count) apps")"
        }
    }
}

/// Active / Paused / Idle as a coloured chip.
struct StateChip: View {
    let live: PanelLiveState
    var body: some View {
        let (label, color): (String, Color) = live == .active ? ("Active", .green) : live == .paused ? ("Paused", .orange) : ("Idle", .secondary)
        HStack(spacing: 4) {
            Circle().fill(color).frame(width: 6, height: 6)
            Text(label).font(.system(size: 11, weight: .semibold))
        }
        .padding(.horizontal, 7).padding(.vertical, 2)
        .background(Capsule().fill(color.opacity(0.14)))
    }
}

/// "All set" or the permission that needs attention; opens setup.
struct PermissionLine: View {
    let attention: String?
    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: attention == nil ? "checkmark.seal.fill" : "exclamationmark.triangle.fill")
                .foregroundStyle(attention == nil ? Color.green : Color.orange)
            Text(attention ?? "Permissions are all set").font(.system(size: 12))
            Spacer()
            Text(attention == nil ? "Setup…" : "Fix…").font(.system(size: 12)).foregroundStyle(.secondary)
        }
    }
}

// MARK: 6A · Richer native menu

/// A real NSMenu, app by app under each agent: the agent's colour and time as a small section
/// label, then each app with its live action and time; its submenu has Stop Using <App>.
///
/// Trade-offs: standard items keep arrow-key navigation, type-to-select, Return/Esc and VoiceOver
/// for free and look right on 14/15 without extra work. The few custom views (header, agent labels,
/// permission line) draw their own highlight and accessibility label. While open, a menu tracks
/// all input and runs the run loop in event-tracking mode, so its timer must be in the common modes;
/// a click anywhere closes it, so Stop sits one level down in a submenu. macOS 27 does not draw
/// menu-item images, so app rows are views with the real app icon.
enum Menu6A {
    static func entries(_ state: PanelState) -> [MenuEntry] {
        var entries: [MenuEntry] = [.custom(AnyView(Header6A(state: state)), height: 50), .separator]
        if state.live == .idle {
            entries += [
                .section("Last Session"),
                .item(MenuItemSpec(title: "Claude", detail: "Safari and Notes · 6 min · ended 9:41", dot: Sample.sessions[0].color)),
                .separator,
                .item(MenuItemSpec(title: "Pause Computer Use", symbol: "pause.circle")),
                .item(MenuItemSpec(title: "Stop All Computer Use", symbol: "stop.circle", shortcut: "⌃⌥⌘.", enabled: false)),
            ]
        } else {
            for (index, session) in state.sessions.enumerated() {
                entries.append(.custom(AnyView(AgentLabel6A(session: session, paused: state.live == .paused)), height: 22))
                for (appIndex, app) in session.apps.enumerated() {
                    entries.append(.item(MenuItemSpec(title: app.name, appPath: app.path, detail: state.live == .paused ? "Paused · \(app.minutes) min" : "\(app.activity) · \(app.minutes) min", submenu: true, enabled: true, highlighted: state.live == .active && index == 0 && appIndex == 0)))
                }
            }
            entries += [
                .separator,
                state.live == .paused
                    ? .item(MenuItemSpec(title: "Resume Computer Use", symbol: "play.circle", highlighted: true))
                    : .item(MenuItemSpec(title: "Pause Computer Use", symbol: "pause.circle")),
                .item(MenuItemSpec(title: "Stop All Computer Use", symbol: "stop.circle", shortcut: "⌃⌥⌘.")),
            ]
        }
        entries += [
            .separator,
            .item(MenuItemSpec(title: "Activity Timeline…", symbol: "clock.arrow.circlepath")),
            .item(MenuItemSpec(title: "Settings…", symbol: "gearshape", shortcut: "⌘,")),
            .custom(AnyView(PermissionLine(attention: state.attention).padding(.horizontal, 9)), height: 28),
        ]
        return entries
    }

    static let appSubmenu: [MenuEntry] = [
        .header(title: "Safari", subtitle: "Claude · Typing… · 4 min · 38 actions"),
        .separator,
        .item(MenuItemSpec(title: "Stop Using Safari", symbol: "hand.raised")),
        .item(MenuItemSpec(title: "Show in Timeline", symbol: "clock")),
    ]
}

struct Header6A: View {
    let state: PanelState
    var body: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text("macOS Computer Use").font(.system(size: 13, weight: .semibold))
                    StateChip(live: state.live)
                }
                Text(state.summary).font(.system(size: 11)).foregroundStyle(.secondary)
            }
            Spacer()
        }
        .padding(.horizontal, 9)
    }
}

struct AgentLabel6A: View {
    let session: PanelSession
    var paused = false
    var body: some View {
        HStack(spacing: 6) {
            Circle().fill(session.color).frame(width: 8, height: 8)
            Text(session.client).font(.system(size: 11, weight: .semibold))
            Spacer()
            Text(paused ? "paused" : "\(session.minutes) min").font(.system(size: 11).monospacedDigit()).foregroundStyle(.secondary)
        }
        .foregroundStyle(.secondary)
        .padding(.horizontal, 9)
    }
}

// MARK: 6B · Glass panel

/// A panel hanging from the icon, like Control Center: one card per agent with each app it is
/// using, its action and time and its own Stop; a large Pause/Resume; Stop All with the shortcut;
/// Timeline, Settings and setup status along the bottom.
///
/// Trade-offs: non-modal. It doesn't capture input, so the user keeps working and agents keep
/// acting while it is open, and it can show live detail no menu can. It costs real work to feel
/// native: a non-activating NSPanel that becomes key only when clicked (never stealing focus from
/// the user's app), Tab and arrow focus with Esc to close, VoiceOver labels and grouping, closing on
/// outside clicks and Space changes. On 14/15 it uses the popover material, which looks at home.
struct Panel6B: View {
    let state: PanelState
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                Image(nsImage: ProductIcon.image).resizable().interpolation(.high).frame(width: 30, height: 30)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text("Computer Use").font(.system(size: 13, weight: .semibold))
                        StateChip(live: state.live)
                    }
                    Text(state.summary).font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1)
                }
                Spacer()
                PauseButton6B(paused: state.live == .paused)
            }
            if state.live == .idle {
                Idle6B(last: state.last ?? "")
            } else {
                ForEach(state.sessions) { session in Card6B(session: session, paused: state.live == .paused) }
                StopAll6B()
            }
            HStack(spacing: 8) {
                PanelButton6B(title: "Timeline", symbol: "clock.arrow.circlepath")
                PanelButton6B(title: "Settings", symbol: "gearshape")
                PanelButton6B(title: state.attention == nil ? "Setup" : "Fix Setup", symbol: state.attention == nil ? "checkmark.seal.fill" : "exclamationmark.triangle.fill", symbolColor: state.attention == nil ? .green : .orange)
            }
        }
        .padding(14)
        .frame(width: 360)
        .glassSurface(RoundedRectangle(cornerRadius: 22, style: .continuous), weight: .chrome, legacyMaterial: .regularMaterial)
    }
}

struct PauseButton6B: View {
    let paused: Bool
    var body: some View {
        VStack(spacing: 2) {
            Image(systemName: paused ? "play.fill" : "pause.fill")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(paused ? Color.white : Color.primary)
                .frame(width: 36, height: 36)
                .background(Circle().fill(paused ? Color.accentColor : Color.primary.opacity(0.10)))
            Text(paused ? "Resume" : "Pause").font(.system(size: 9.5, weight: .medium)).foregroundStyle(.secondary)
        }
    }
}

struct Card6B: View {
    let session: PanelSession
    var paused = false
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                SessionAvatar(color: session.color, size: 22)
                Text(session.client).font(.system(size: 13, weight: .semibold))
                Spacer()
                Text(paused ? "Paused" : "for \(session.minutes) min").font(.system(size: 11).monospacedDigit()).foregroundStyle(.secondary)
            }
            ForEach(session.apps) { app in
                HStack(spacing: 8) {
                    AppIconView(path: app.path, size: 20)
                    VStack(alignment: .leading, spacing: 0) {
                        Text(app.name).font(.system(size: 12.5, weight: .medium))
                        Text(paused ? "Paused" : "\(app.activity) · \(app.minutes) min").font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1)
                    }
                    Spacer()
                    Text("Stop").font(.system(size: 11, weight: .medium))
                        .padding(.horizontal, 9).frame(height: 22)
                        .background(Capsule().fill(Color.primary.opacity(0.08)))
                }
                .padding(.leading, 30)
            }
        }
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(Color.primary.opacity(0.06)))
        .opacity(paused ? 0.75 : 1)
    }
}

struct StopAll6B: View {
    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "stop.fill").font(.system(size: 11, weight: .bold))
            Text("Stop All Computer Use").font(.system(size: 12.5, weight: .semibold))
            Spacer()
            Text("⌃⌥⌘.").font(.system(size: 12, weight: .medium)).opacity(0.8)
        }
        .foregroundStyle(.white)
        .padding(.horizontal, 12).frame(height: 32)
        .background(Capsule().fill(Color.red.opacity(0.88)))
    }
}

struct Idle6B: View {
    let last: String
    var body: some View {
        VStack(spacing: 8) {
            ZStack {
                Circle().strokeBorder(Color.secondary.opacity(0.35), style: StrokeStyle(lineWidth: 1.5, dash: [4, 3])).frame(width: 46, height: 46)
                PolygonShape(polygon: PointerArt.dart, centered: true).fill(Color.secondary.opacity(0.6)).frame(width: 14, height: 19)
            }
            Text("No agents are working").font(.system(size: 13, weight: .semibold))
            Text(last).font(.system(size: 11.5)).foregroundStyle(.secondary).multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 12)
        .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(Color.primary.opacity(0.05)))
    }
}

struct PanelButton6B: View {
    let title: String
    let symbol: String
    var symbolColor: Color? = nil
    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: symbol).font(.system(size: 11, weight: .semibold)).foregroundStyle(symbolColor ?? .primary)
            Text(title).font(.system(size: 12, weight: .medium))
        }
        .frame(maxWidth: .infinity).frame(height: 30)
        .background(Capsule().fill(Color.primary.opacity(0.08)))
    }
}

// MARK: 6C · Control Center menu

/// The pattern of macOS's own Wi-Fi and Bluetooth menus: a header with a switch (on = agents may
/// act, off = paused), agents as rows with round avatars in their cursor colour, the row under the
/// pointer expanding in place to list its apps with a Stop for each, then Stop All, links, and
/// permission chips along the bottom.
///
/// Trade-offs: it is an NSMenu with view-based rows, so it keeps menu behaviour users know (opens
/// on press, closes on click, Esc) and reads as part of macOS on 26/27. The switch and inline Stop
/// buttons are custom views that must handle keyboard focus and VoiceOver themselves; expanding rows
/// in a menu needs a menu rebuild while open (supported, but rows jump on 14/15, where the menu
/// lacks the 26+ expansion styling). Same tracking-mode and timer rules as 6A.
enum Menu6C {
    static func entries(_ state: PanelState) -> [MenuEntry] {
        var entries: [MenuEntry] = [.custom(AnyView(Header6C(state: state)), height: 46), .separator]
        if state.live == .idle {
            entries.append(.custom(AnyView(Text(state.last ?? "").font(.system(size: 11.5)).foregroundStyle(.secondary).padding(.horizontal, 9)), height: 34))
        } else {
            entries.append(.section("Agents"))
            for (index, session) in state.sessions.enumerated() {
                let expanded = index == 0 && state.live == .active
                entries.append(.custom(AnyView(AgentRow6C(session: session, expanded: expanded, paused: state.live == .paused)), height: expanded ? 44 + CGFloat(session.apps.count) * 30 : 44))
            }
            entries += [.separator, .custom(AnyView(StopAllRow6C()), height: 32)]
        }
        entries += [
            .separator,
            .item(MenuItemSpec(title: "Activity Timeline…")),
            .item(MenuItemSpec(title: "Computer Use Settings…", shortcut: "⌘,")),
            .separator,
            .custom(AnyView(SetupChips6C(attention: state.attention)), height: 30),
        ]
        return entries
    }
}

struct Header6C: View {
    let state: PanelState
    var body: some View {
        HStack {
            VStack(alignment: .leading, spacing: 1) {
                Text("Computer Use").font(.system(size: 13, weight: .bold))
                Text(state.summary).font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer()
            Toggle("", isOn: .constant(state.live != .paused)).toggleStyle(.switch).labelsHidden().controlSize(.small)
        }
        .padding(.horizontal, 9)
    }
}

struct AgentRow6C: View {
    let session: PanelSession
    let expanded: Bool
    var paused = false
    @Environment(\.designGeneration) private var generation
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 9) {
                SessionAvatar(color: session.color, size: 26)
                VStack(alignment: .leading, spacing: 0) {
                    Text(session.client).font(.system(size: 13, weight: .medium))
                    Text(paused ? "Paused" : "\(session.apps.map(\.name).joined(separator: ", ")) · \(session.minutes) min").font(.system(size: 11)).foregroundStyle(.secondary)
                }
                Spacer()
                HStack(spacing: -4) { ForEach(session.apps) { AppIconView(path: $0.path, size: 18) } }
                Image(systemName: expanded ? "chevron.down" : "chevron.right").font(.system(size: 10, weight: .semibold)).foregroundStyle(.secondary)
            }
            .frame(height: 40)
            if expanded {
                ForEach(session.apps) { app in
                    HStack(spacing: 8) {
                        AppIconView(path: app.path, size: 16)
                        Text(app.name).font(.system(size: 12))
                        Text("\(app.activity) · \(app.minutes) min").font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1)
                        Spacer()
                        Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
                    }
                    .padding(.leading, 35)
                    .frame(height: 30)
                }
            }
        }
        .padding(.horizontal, 9)
        .background(RoundedRectangle(cornerRadius: generation == .liquidGlass ? 10 : 5, style: .continuous).fill(expanded ? Color.primary.opacity(0.07) : .clear).padding(.horizontal, 2))
    }
}

struct StopAllRow6C: View {
    var body: some View {
        HStack(spacing: 9) {
            Image(systemName: "stop.fill").font(.system(size: 10, weight: .bold)).foregroundStyle(.white)
                .frame(width: 22, height: 22).background(Circle().fill(Color.red))
            Text("Stop All Computer Use").font(.system(size: 13))
            Spacer()
            Text("⌃⌥⌘.").font(.system(size: 12.5)).foregroundStyle(.secondary)
        }
        .padding(.horizontal, 11)
    }
}

struct SetupChips6C: View {
    let attention: String?
    var body: some View {
        HStack(spacing: 6) {
            chip("Accessibility", ok: true)
            chip("Screen Recording", ok: attention == nil)
            chip("Chrome", ok: true)
            Spacer()
        }
        .padding(.horizontal, 9)
    }
    func chip(_ title: String, ok: Bool) -> some View {
        HStack(spacing: 3) {
            Image(systemName: ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill").font(.system(size: 9.5)).foregroundStyle(ok ? Color.green : Color.orange)
            Text(title).font(.system(size: 10.5, weight: .medium))
        }
        .padding(.horizontal, 6).padding(.vertical, 2.5)
        .background(Capsule().fill(Color.primary.opacity(0.06)))
    }
}
