import AppKit
import SwiftUI

// 7A/7B/7C Timeline windows over the existing metadata-only store (native/Timeline.swift: time,
// session, client, app, method/operation, summary, outcome, error code, effect kind, duration,
// optional thumbnail). Clearing and export stay user-only, as today.

struct TimelineEntry: Identifiable {
    let id: Int
    let time: String
    let session: Int
    let app: String
    let operation: String
    let summary: String
    var error: String? = nil
    var duration: String
}

enum TimelineSample {
    static let entries: [TimelineEntry] = [
        .init(id: 1, time: "9:41:12", session: 0, app: "Safari", operation: "click", summary: "Opens the order confirmation", duration: "0.3 s"),
        .init(id: 2, time: "9:41:05", session: 1, app: "TextEdit", operation: "menu", summary: "Makes the heading bold", duration: "0.2 s"),
        .init(id: 3, time: "9:40:58", session: 0, app: "Safari", operation: "type_text", summary: "Fills in the shipping address", duration: "1.4 s"),
        .init(id: 4, time: "9:40:41", session: 2, app: "Notes", operation: "scroll", summary: "Scrolls to the packing list", duration: "0.4 s"),
        .init(id: 5, time: "9:40:33", session: 0, app: "Safari", operation: "click", summary: "Chooses the 9:40 flight", error: "element_not_found", duration: "0.9 s"),
        .init(id: 6, time: "9:40:20", session: 1, app: "TextEdit", operation: "set_value", summary: "Replaces the title with “Lisbon”", duration: "0.1 s"),
        .init(id: 7, time: "9:39:57", session: 0, app: "Safari", operation: "press_key", summary: "Submits the search", duration: "0.1 s"),
        .init(id: 8, time: "9:39:44", session: 0, app: "Safari", operation: "type_text", summary: "Searches for “flight to Lisbon”", duration: "1.1 s"),
        .init(id: 9, time: "9:39:31", session: 2, app: "Notes", operation: "start_app", summary: "Opens Notes", duration: "0.8 s"),
        .init(id: 10, time: "9:39:02", session: 1, app: "Passwords", operation: "observe", summary: "Reads the window", error: "blocked_by_user", duration: "0.0 s"),
        .init(id: 11, time: "9:38:50", session: 1, app: "TextEdit", operation: "start_app", summary: "Opens a new document", duration: "0.7 s"),
        .init(id: 12, time: "9:38:12", session: 0, app: "Safari", operation: "start_app", summary: "Opens Safari", duration: "0.6 s"),
    ]
}

/// The toolbar row the live window builds with `.toolbar { }` (search, filters, export); drawn in
/// content offscreen.
struct TimelineToolbar<Leading: View>: View {
    let title: String
    let subtitle: String
    @ViewBuilder var leading: Leading
    var body: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 0) {
                Text(title).font(.system(size: 14, weight: .bold))
                Text(subtitle).font(.system(size: 11)).foregroundStyle(.secondary)
            }
            .padding(.leading, 76)
            Spacer()
            leading
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                Text("Search").foregroundStyle(.tertiary)
                Spacer()
            }
            .font(.system(size: 13)).padding(.horizontal, 10).frame(width: 190, height: 30)
            .modifier(ToolbarControlChrome())
            Image(systemName: "square.and.arrow.up").font(.system(size: 14)).frame(width: 34, height: 30).modifier(ToolbarControlChrome())
        }
        .padding(.horizontal, 12)
        .frame(height: 52)
    }
}

struct ToolbarControlChrome: ViewModifier {
    @Environment(\.designGeneration) private var generation
    func body(content: Content) -> some View {
        if generation == .liquidGlass {
            content.glassSurface(Capsule(), weight: .regular)
        } else {
            content.background(RoundedRectangle(cornerRadius: 6).fill(Color.primary.opacity(0.06)))
        }
    }
}

struct OutcomeMark: View {
    let error: String?
    var body: some View {
        if let error {
            HStack(spacing: 4) {
                Image(systemName: error == "blocked_by_user" ? "hand.raised.fill" : "xmark.circle.fill").foregroundStyle(error == "blocked_by_user" ? .orange : .red)
                Text(error).font(.system(size: 11, design: .monospaced)).foregroundStyle(.secondary)
            }
        } else {
            Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
        }
    }
}

// MARK: 7A · Console table

/// The current table, refined like Console and Activity Monitor: a unified toolbar with search and
/// filters, sortable columns with the session colour and real app icons, and an inspector for the
/// selected action. Dense, scannable, keyboard-first.
struct Timeline7A: View {
    var selected = 5
    var body: some View {
        VStack(spacing: 0) {
            TimelineToolbar(title: "Activity Timeline", subtitle: "1,284 actions · last 30 days") {
                Picker("", selection: .constant(0)) { Text("All Sessions").tag(0) }.labelsHidden().frame(width: 130)
                Picker("", selection: .constant(0)) { Text("All Apps").tag(0) }.labelsHidden().frame(width: 110)
                Picker("", selection: .constant(0)) { Text("All").tag(0); Text("Failed").tag(1) }.pickerStyle(.segmented).labelsHidden().frame(width: 110)
            }
            Divider()
            HStack(spacing: 0) {
                VStack(spacing: 0) {
                    TableHeader7A()
                    ForEach(Array(TimelineSample.entries.enumerated()), id: \.offset) { index, entry in
                        TableRow7A(entry: entry, striped: index % 2 == 1, selected: entry.id == selected)
                    }
                    Spacer(minLength: 0)
                    Divider()
                    HStack {
                        Text("Kept for 30 days in ~/Library/Application Support/macos-computer-use/activity").font(.system(size: 11)).foregroundStyle(.secondary)
                        Spacer()
                        Button("Clear History…") {}.controlSize(.small)
                    }
                    .padding(.horizontal, 12).frame(height: 34)
                }
                Divider()
                Inspector7A(entry: TimelineSample.entries.first { $0.id == selected }!).frame(width: 250)
            }
        }
        .background(Color(nsColor: .windowBackgroundColor))
        .ignoresSafeArea()
    }
}

private struct TableHeader7A: View {
    var body: some View {
        HStack(spacing: 0) {
            col("Time", 74); col("Client", 84); col("App", 108); col("Action", 82); col("Summary", nil); col("Result", 64); col("Took", 46)
        }
        .font(.system(size: 11, weight: .semibold)).foregroundStyle(.secondary)
        .padding(.horizontal, 10).frame(height: 26)
        .overlay(alignment: .bottom) { Divider() }
    }
    @ViewBuilder func col(_ title: String, _ width: CGFloat?) -> some View {
        if let width { Text(title).frame(width: width, alignment: .leading) } else { Text(title).frame(maxWidth: .infinity, alignment: .leading) }
    }
}

private struct TableRow7A: View {
    let entry: TimelineEntry
    let striped: Bool
    let selected: Bool
    var body: some View {
        let session = Sample.sessions[entry.session]
        HStack(spacing: 0) {
            Text(entry.time).font(.system(size: 12).monospacedDigit()).frame(width: 74, alignment: .leading)
            HStack(spacing: 5) { Circle().fill(session.color).frame(width: 7, height: 7); Text(session.client) }.frame(width: 84, alignment: .leading)
            HStack(spacing: 5) { AppIconView(path: Sample.path(entry.app), size: 16); Text(entry.app).lineLimit(1) }.frame(width: 108, alignment: .leading)
            Text(entry.operation).font(.system(size: 11.5, design: .monospaced)).foregroundStyle(selected ? Color.white.opacity(0.85) : .secondary).frame(width: 82, alignment: .leading)
            Text(entry.summary).lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
            Group {
                if entry.error == nil { Image(systemName: "checkmark.circle.fill").foregroundStyle(selected ? Color.white : .green) }
                else { Image(systemName: entry.error == "blocked_by_user" ? "hand.raised.fill" : "xmark.circle.fill").foregroundStyle(selected ? Color.white : (entry.error == "blocked_by_user" ? .orange : .red)) }
            }
            .frame(width: 64, alignment: .leading)
            Text(entry.duration).font(.system(size: 11.5).monospacedDigit()).foregroundStyle(selected ? Color.white.opacity(0.85) : .secondary).frame(width: 46, alignment: .leading)
        }
        .font(.system(size: 12.5))
        .foregroundStyle(selected ? Color.white : Color.primary)
        .padding(.horizontal, 10).frame(height: 28)
        .background(selected ? AnyShapeStyle(Color.accentColor) : AnyShapeStyle(striped ? Color.primary.opacity(0.035) : Color.clear))
        .clipShape(RoundedRectangle(cornerRadius: selected ? 6 : 0))
        .padding(.horizontal, selected ? 4 : 0)
    }
}

private struct Inspector7A: View {
    let entry: TimelineEntry
    var body: some View {
        let session = Sample.sessions[entry.session]
        VStack(alignment: .leading, spacing: 12) {
            ZStack {
                RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Color.primary.opacity(0.05))
                VStack(spacing: 6) {
                    Image(systemName: "photo").font(.system(size: 20)).foregroundStyle(.tertiary)
                    Text("Thumbnails are off").font(.system(size: 11)).foregroundStyle(.secondary)
                    Button("Turn On in Settings") {}.buttonStyle(.link).font(.system(size: 11))
                }
            }
            .frame(height: 130)
            Text(entry.summary).font(.system(size: 14, weight: .semibold)).fixedSize(horizontal: false, vertical: true)
            VStack(alignment: .leading, spacing: 7) {
                detail("Client", session.client, dot: session.color)
                detail("App", entry.app)
                detail("Action", entry.operation, mono: true)
                detail("Time", "Today, \(entry.time)")
                detail("Took", entry.duration)
            }
            HStack(alignment: .top) {
                Text("Result").font(.system(size: 11.5)).foregroundStyle(.secondary).frame(width: 54, alignment: .leading)
                OutcomeMark(error: entry.error)
            }
            if entry.error == "element_not_found" {
                Text("The agent asked for an element that wasn't on screen. Nothing was clicked.")
                    .font(.system(size: 11.5)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            Spacer()
        }
        .padding(14)
    }
    func detail(_ label: String, _ value: String, dot: Color? = nil, mono: Bool = false) -> some View {
        HStack(spacing: 6) {
            Text(label).font(.system(size: 11.5)).foregroundStyle(.secondary).frame(width: 54, alignment: .leading)
            if let dot { Circle().fill(dot).frame(width: 7, height: 7) }
            Text(value).font(.system(size: 12, design: mono ? .monospaced : .default))
        }
    }
}

// MARK: 7B · Sessions and story

/// Sessions down the side, grouped by day; the selected session reads as a story on a vertical
/// rail: each step's app, the agent's own one-line summary, its outcome and, when thumbnails are
/// on, a picture of the window at that step.
struct Timeline7B: View {
    var body: some View {
        HStack(spacing: 0) {
            Sessions7B().frame(width: 260).frame(maxHeight: .infinity).modifier(SidebarPane())
            VStack(spacing: 0) {
                TimelineToolbar(title: "Claude", subtitle: "Today 9:38 – 9:41 · Safari · 7 actions") {
                    Text("1 failed").font(.system(size: 11.5, weight: .medium)).foregroundStyle(.red)
                        .padding(.horizontal, 9).frame(height: 24).background(Capsule().fill(Color.red.opacity(0.12)))
                }
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(TimelineSample.entries.filter { $0.session == 0 }.enumerated()), id: \.offset) { index, entry in
                            Step7B(entry: entry, last: index == 6, thumbnail: index == 0 || index == 2)
                        }
                    }
                    .padding(.horizontal, 24).padding(.vertical, 10)
                }
            }
        }
        .background(Color(nsColor: .windowBackgroundColor))
        .ignoresSafeArea()
    }
}

private struct Sessions7B: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Today").font(.system(size: 11, weight: .semibold)).foregroundStyle(.secondary).padding(.horizontal, 10).padding(.top, 8)
            SessionRow7B(session: Sample.sessions[0], apps: ["Safari"], meta: "7 actions · 3 min", time: "9:41", selected: true)
            SessionRow7B(session: Sample.sessions[1], apps: ["TextEdit", "Passwords"], meta: "4 actions · 1 refused", time: "9:41", selected: false)
            SessionRow7B(session: Sample.sessions[2], apps: ["Notes"], meta: "2 actions · 1 min", time: "9:40", selected: false)
            Text("Yesterday").font(.system(size: 11, weight: .semibold)).foregroundStyle(.secondary).padding(.horizontal, 10).padding(.top, 12)
            SessionRow7B(session: Sample.sessions[0], apps: ["Mail", "Calendar"], meta: "31 actions · 12 min", time: "18:02", selected: false)
            SessionRow7B(session: Sample.sessions[1], apps: ["Finder"], meta: "9 actions · 2 min", time: "14:27", selected: false)
            Spacer()
        }
        .padding(.horizontal, 8)
    }
}

private struct SessionRow7B: View {
    let session: SampleSession
    let apps: [String]
    let meta: String
    let time: String
    let selected: Bool
    @Environment(\.designGeneration) private var generation
    var body: some View {
        HStack(spacing: 10) {
            SessionAvatar(color: session.color, size: 28)
            VStack(alignment: .leading, spacing: 2) {
                HStack {
                    Text(session.client).font(.system(size: 13, weight: .semibold))
                    Spacer()
                    Text(time).font(.system(size: 11)).foregroundStyle(.secondary)
                }
                HStack(spacing: 4) {
                    ForEach(apps, id: \.self) { AppIconView(path: Sample.path($0), size: 14) }
                    Text(meta).font(.system(size: 11)).foregroundStyle(.secondary)
                }
            }
        }
        .padding(8)
        .background(RoundedRectangle(cornerRadius: generation == .liquidGlass ? 12 : 6, style: .continuous).fill(selected ? Color.primary.opacity(0.09) : .clear))
    }
}

private struct Step7B: View {
    let entry: TimelineEntry
    let last: Bool
    let thumbnail: Bool
    var body: some View {
        HStack(alignment: .top, spacing: 14) {
            VStack(spacing: 0) {
                Circle().fill(entry.error == nil ? Sample.sessions[entry.session].color : Color.red).frame(width: 11, height: 11)
                    .overlay(Circle().strokeBorder(.white, lineWidth: 2)).padding(.top, 5)
                if !last { Rectangle().fill(Color.primary.opacity(0.12)).frame(width: 2).frame(maxHeight: .infinity) }
            }
            .frame(width: 12)
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    Text(entry.time).font(.system(size: 11.5).monospacedDigit()).foregroundStyle(.secondary)
                    AppIconView(path: Sample.path(entry.app), size: 16)
                    Text(entry.operation).font(.system(size: 10.5, design: .monospaced)).foregroundStyle(.secondary)
                        .padding(.horizontal, 6).padding(.vertical, 1.5).background(Capsule().fill(Color.primary.opacity(0.06)))
                    Spacer()
                    Text(entry.duration).font(.system(size: 11)).foregroundStyle(.tertiary)
                }
                Text(entry.summary).font(.system(size: 13.5, weight: .medium))
                if let error = entry.error {
                    OutcomeMark(error: error)
                }
                if thumbnail { Thumbnail7B(app: entry.app).padding(.top, 2) }
            }
            .padding(.bottom, 16)
        }
    }
}

/// A stand-in for a saved window thumbnail (low-resolution, target window only).
struct Thumbnail7B: View {
    let app: String
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        MiniWindow(title: app == "Safari" ? "Lisbon Flights — Safari" : app) {
            VStack(alignment: .leading, spacing: 6) {
                RoundedRectangle(cornerRadius: 3).fill(Color.primary.opacity(0.14)).frame(width: 150, height: 9)
                HStack(spacing: 6) {
                    ForEach(0..<3, id: \.self) { i in RoundedRectangle(cornerRadius: 5).fill(i == 1 ? Color.accentColor.opacity(0.35) : Color.primary.opacity(0.06)).frame(width: 74, height: 40) }
                }
            }
            .padding(10)
        }
        .frame(width: 260, height: 104)
    }
}

// MARK: 7C · Overview

/// A Screen Time-style overview: actions per hour stacked by agent, the apps agents used most, and
/// the sessions, with the full list one click away. Answers "what did agents do today?" at a glance.
struct Timeline7C: View {
    var body: some View {
        VStack(spacing: 0) {
            TimelineToolbar(title: "Activity", subtitle: "Today") {
                Picker("", selection: .constant(0)) { Text("Day").tag(0); Text("Week").tag(1) }.pickerStyle(.segmented).labelsHidden().frame(width: 120)
            }
            ScrollView {
                VStack(spacing: 14) {
                    Card(title: "Actions by hour", symbol: "chart.bar.fill") { HourBars() }
                    HStack(alignment: .top, spacing: 14) {
                        Card(title: "Most used apps", symbol: "square.grid.2x2.fill") {
                            ForEach([("Safari", 412), ("TextEdit", 218), ("Mail", 131), ("Notes", 64)], id: \.0) { app, count in
                                HStack(spacing: 8) {
                                    AppIconView(path: Sample.path(app), size: 20)
                                    Text(app).font(.system(size: 12.5)).frame(width: 70, alignment: .leading)
                                    GeometryReader { g in Capsule().fill(Color.accentColor.opacity(0.75)).frame(width: g.size.width * CGFloat(count) / 412) }.frame(height: 7)
                                    Text("\(count)").font(.system(size: 11.5).monospacedDigit()).foregroundStyle(.secondary).frame(width: 30, alignment: .trailing)
                                }
                            }
                        }
                        Card(title: "Sessions", symbol: "person.2.fill") {
                            ForEach(Array(Sample.sessions.enumerated()), id: \.offset) { index, session in
                                HStack(spacing: 8) {
                                    SessionAvatar(color: session.color, size: 22)
                                    VStack(alignment: .leading, spacing: 0) {
                                        Text(session.client).font(.system(size: 12.5, weight: .semibold))
                                        Text(["Safari · 7 actions", "TextEdit · 4 actions · 1 refused", "Notes · 2 actions"][index]).font(.system(size: 11)).foregroundStyle(.secondary)
                                    }
                                    Spacer()
                                    Image(systemName: "chevron.right").font(.system(size: 10, weight: .semibold)).foregroundStyle(.tertiary)
                                }
                            }
                        }
                    }
                    Card(title: "Latest", symbol: "list.bullet") {
                        ForEach(TimelineSample.entries.prefix(4)) { entry in
                            HStack(spacing: 8) {
                                Text(entry.time).font(.system(size: 11.5).monospacedDigit()).foregroundStyle(.secondary).frame(width: 56, alignment: .leading)
                                Circle().fill(Sample.sessions[entry.session].color).frame(width: 7, height: 7)
                                AppIconView(path: Sample.path(entry.app), size: 16)
                                Text(entry.summary).font(.system(size: 12.5))
                                Spacer()
                                OutcomeMark(error: entry.error)
                            }
                        }
                        HStack { Spacer(); Button("Show All 1,284 Actions") {}.controlSize(.small) }
                    }
                }
                .padding(.horizontal, 20).padding(.bottom, 20)
            }
        }
        .background(Color(nsColor: .windowBackgroundColor))
        .ignoresSafeArea()
    }
}

struct HourBars: View {
    let hours: [(String, [Double])] = [("8", [4, 0, 0]), ("9", [38, 22, 9]), ("10", [52, 30, 0]), ("11", [20, 44, 12]), ("12", [6, 4, 0]), ("13", [0, 0, 0]), ("14", [28, 10, 18]), ("15", [61, 12, 7]), ("16", [34, 26, 0]), ("17", [12, 8, 4])]
    var body: some View {
        HStack(alignment: .bottom, spacing: 14) {
            ForEach(Array(hours.enumerated()), id: \.offset) { _, hour in
                VStack(spacing: 4) {
                    VStack(spacing: 1.5) {
                        ForEach(Array(hour.1.enumerated().reversed()), id: \.offset) { session, value in
                            if value > 0 { RoundedRectangle(cornerRadius: 3).fill(Sample.sessions[session].color).frame(width: 38, height: value * 1.25) }
                        }
                    }
                    Text(hour.0).font(.system(size: 10)).foregroundStyle(.secondary)
                }
            }
            Spacer()
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Sample.sessions) { session in
                    HStack(spacing: 6) { Circle().fill(session.color).frame(width: 8, height: 8); Text(session.client).font(.system(size: 11.5)) }
                }
            }
        }
        .frame(height: 130, alignment: .bottom)
    }
}
