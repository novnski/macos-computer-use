import AppKit
import SwiftUI

/// The top of the Timeline window (design 7C): today's actions per hour stacked by client, the apps
/// agents used most, and the sessions. Computed from the window's in-memory entries when it reloads
/// (coalesced, as before); nothing runs while the window is closed.
final class TimelineOverviewModel: ObservableObject {
    struct Hour { let label: String; let counts: [String: Int] }
    struct App { let name: String; let path: String?; let count: Int }
    struct Session { let label: String; let client: String; let apps: String; let count: Int; let refused: Int }
    @Published private(set) var hours: [Hour] = []
    @Published private(set) var clients: [String] = []
    @Published private(set) var apps: [App] = []
    @Published private(set) var sessions: [Session] = []
    @Published private(set) var today = 0

    func makeView() -> NSView { NSHostingView(rootView: TimelineOverview(model: self)) }

    /// `entries`: newest first, as the window holds them.
    func update(_ entries: [[String: Any]]) {
        let calendar = Calendar.current
        let start = calendar.startOfDay(for: Date()).timeIntervalSince1970 * 1000
        var byHour: [Int: [String: Int]] = [:], clientTotals: [String: Int] = [:], appTotals: [String: (Int, String?)] = [:]
        var sessionRows: [String: (client: String, apps: [String], count: Int, refused: Int)] = [:], sessionOrder: [String] = []
        for entry in entries {
            let client = entry["client"] as? String ?? "MCP client"
            let app = entry["app"] as? String
            if let t = entry["t"] as? Double, t >= start {
                let hour = calendar.component(.hour, from: Date(timeIntervalSince1970: t / 1000))
                byHour[hour, default: [:]][client, default: 0] += 1
                clientTotals[client, default: 0] += 1
            }
            if let app = app {
                let path = (entry["bundleId"] as? String).flatMap { NSWorkspace.shared.urlForApplication(withBundleIdentifier: $0)?.path }
                appTotals[app] = ((appTotals[app]?.0 ?? 0) + 1, appTotals[app]?.1 ?? path)
            }
            if let session = entry["session"] as? String {
                if sessionRows[session] == nil { sessionOrder.append(session); sessionRows[session] = (client, [], 0, 0) }
                sessionRows[session]?.count += 1
                if let app = app, sessionRows[session]?.apps.contains(app) == false { sessionRows[session]?.apps.append(app) }
                if entry["error"] as? String == "consent_denied" { sessionRows[session]?.refused += 1 }
            }
        }
        let active = byHour.keys.sorted()
        let first = min(active.first ?? 9, max(0, (active.last ?? 9) - 9)), last = max(active.last ?? 17, first + 9)
        hours = (first...min(23, last)).map { Hour(label: "\($0)", counts: byHour[$0] ?? [:]) }
        clients = Array(clientTotals.sorted { $0.value > $1.value }.map(\.key).prefix(4))
        today = clientTotals.values.reduce(0, +)
        apps = appTotals.sorted { $0.value.0 > $1.value.0 }.prefix(4).map { App(name: $0.key, path: $0.value.1, count: $0.value.0) }
        sessions = sessionOrder.prefix(3).compactMap { id in
            sessionRows[id].map { Session(label: id, client: $0.client, apps: $0.apps.prefix(3).joined(separator: ", "), count: $0.count, refused: $0.refused) }
        }
    }
}

private let overviewColors: [Color] = [Color(nsColor: .systemBlue), Color(nsColor: .systemPurple), Color(nsColor: .systemGreen), Color(nsColor: .systemOrange)]

struct TimelineOverview: View {
    @ObservedObject var model: TimelineOverviewModel
    var body: some View {
        HStack(alignment: .top, spacing: 14) {
            InterfaceCard(title: "Today · \(model.today) actions", symbol: "chart.bar.fill") {
                let peak = max(1, model.hours.map { $0.counts.values.reduce(0, +) }.max() ?? 1)
                HStack(alignment: .bottom, spacing: 8) {
                    ForEach(Array(model.hours.enumerated()), id: \.offset) { _, hour in
                        VStack(spacing: 3) {
                            VStack(spacing: 1) {
                                ForEach(Array(model.clients.enumerated().reversed()), id: \.offset) { index, client in
                                    let count = hour.counts[client] ?? 0
                                    if count > 0 { RoundedRectangle(cornerRadius: 2.5).fill(overviewColors[index % overviewColors.count]).frame(width: 20, height: max(3, 84 * CGFloat(count) / CGFloat(peak))) }
                                }
                            }
                            Text(hour.label).font(.system(size: 9.5)).foregroundStyle(.secondary)
                        }
                    }
                }
                .frame(height: 104, alignment: .bottom)
                HStack(spacing: 10) {
                    ForEach(Array(model.clients.enumerated()), id: \.offset) { index, client in
                        HStack(spacing: 4) { Circle().fill(overviewColors[index % overviewColors.count]).frame(width: 7, height: 7); Text(client).font(.system(size: 11)) }
                    }
                }
            }
            .frame(minWidth: 330)
            InterfaceCard(title: "Most used apps", symbol: "square.grid.2x2.fill") {
                let peak = max(1, model.apps.first?.count ?? 1)
                ForEach(model.apps, id: \.name) { app in
                    HStack(spacing: 8) {
                        Image(nsImage: app.path.map { NSWorkspace.shared.icon(forFile: $0) } ?? NSImage(systemSymbolName: "app.dashed", accessibilityDescription: nil) ?? NSImage())
                            .resizable().frame(width: 18, height: 18)
                        Text(app.name).font(.system(size: 12)).frame(width: 84, alignment: .leading).lineLimit(1)
                        GeometryReader { g in Capsule().fill(Color.accentColor.opacity(0.75)).frame(width: g.size.width * CGFloat(app.count) / CGFloat(peak)) }.frame(height: 6)
                        Text("\(app.count)").font(.system(size: 11).monospacedDigit()).foregroundStyle(.secondary).frame(width: 34, alignment: .trailing)
                    }
                }
                if model.apps.isEmpty { Text("No actions yet").font(.system(size: 12)).foregroundStyle(.secondary) }
            }
            InterfaceCard(title: "Sessions", symbol: "person.2.fill") {
                ForEach(Array(model.sessions.enumerated()), id: \.offset) { index, session in
                    HStack(spacing: 8) {
                        SessionAvatar(color: overviewColors[(model.clients.firstIndex(of: session.client) ?? index) % overviewColors.count], size: 20)
                        VStack(alignment: .leading, spacing: 0) {
                            Text(session.client).font(.system(size: 12, weight: .semibold))
                            Text("\(session.apps) · \(session.count) actions\(session.refused > 0 ? " · \(session.refused) refused" : "")").font(.system(size: 10.5)).foregroundStyle(.secondary).lineLimit(1)
                        }
                    }
                }
                if model.sessions.isEmpty { Text("No sessions yet").font(.system(size: 12)).foregroundStyle(.secondary) }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("activity.overview")
    }
}
