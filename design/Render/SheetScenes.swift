import AppKit
import SwiftUI

/// One contact sheet per element: A, B and C side by side with their rationale, then rows of
/// variants (dark, macOS 14/15, motion).
struct DesignSummary {
    let id: String
    let name: String
    let rationale: String
}

enum Gallery {
    static let elements: [(number: Int, title: String, designs: [DesignSummary], rows: [(label: String, files: [String])])] = [
        (1, "App icon", [
            DesignSummary(id: "1A", name: "Agent Cursor", rationale: "The agent cursor as a glass object with its mint thinking ring, on vivid blue. Bold and simple; reads at 16 px."),
            DesignSummary(id: "1B", name: "Window & Click", rationale: "A light utility icon: frosted window, classic arrow pressing a button, blue ripple. Literally 'operates your apps'."),
            DesignSummary(id: "1C", name: "Path", rationale: "Pro-tool graphite: the cursor and the curved path it travelled as a glowing glass tube with three action beats."),
        ], [("Default · Dark · Tinted · Clear · 14/15 fallback", ["1A-icon", "1B-icon", "1C-icon"])]),
        (2, "Setup", [
            DesignSummary(id: "2A", name: "Guided", rationale: "One permission per page: a large lit glyph, one sentence, one button. Grant morphs to a check and slides on (Setup Assistant style)."),
            DesignSummary(id: "2B", name: "Checklist", rationale: "Today's single window, refined into System Settings rows. The active row expands with drag-in help and collapses on grant."),
            DesignSummary(id: "2C", name: "Storyboard", rationale: "Steps in a glass sidebar; each permission shows a looping scene of what it enables (press, capture one window, drive a tab)."),
        ], [("macOS 26/27 · light", ["2A-fresh-tahoe-light", "2B-waiting-tahoe-light", "2C-fresh-tahoe-light"]),
            ("macOS 26/27 · dark", ["2A-waiting-tahoe-dark", "2B-ready-tahoe-dark", "2C-waiting-tahoe-dark"]),
            ("macOS 14/15", ["2A-fresh-legacy-light", "2B-waiting-legacy-light", "2C-browser-legacy-light"])]),
        (3, "Settings", [
            DesignSummary(id: "3A", name: "System Settings", rationale: "Coloured glyph sidebar, search, a live status card, grouped panes with headers. Eight panes incl. Permissions and Clients; notifications are one row in General."),
            DesignSummary(id: "3B", name: "Classic Preferences", rationale: "Toolbar tabs that resize the window (NSTabViewController), right-aligned 'Label:' columns. Dense, native, nothing to learn."),
            DesignSummary(id: "3C", name: "Live Preview", rationale: "A preview stage redraws the cursors as you change them; drop zones and chips for blocks; Activity leads with numbers."),
        ], [("macOS 26/27 · light", ["3A-cursor-tahoe-light", "3B-cursor-tahoe-light", "3C-appearance-tahoe-light"]),
            ("macOS 26/27 · dark", ["3A-blockedApps-tahoe-dark", "3B-blocked-tahoe-dark", "3C-blocked-tahoe-dark"]),
            ("macOS 14/15 · General with the Notifications row", ["3A-general-legacy-light", "3B-general-legacy-light", "3C-general-legacy-light"])]),
        (4, "Menu-bar icon", [
            DesignSummary(id: "4A", name: "Dart", rationale: "Outline when idle, filled with a dot orbiting the tip while agents work, pause bars when paused. Echoes the agent cursor."),
            DesignSummary(id: "4B", name: "Disc", rationale: "A disc with the dart cut out; a ring pulses outward while active; pause bars when paused. Reads like a system status icon."),
            DesignSummary(id: "4C", name: "Dart and Count", rationale: "Shows how many agents are working; nothing in the menu bar while idle; says Paused when paused. The most informative."),
        ], [("In the menu bar · macOS 26/27 light", ["4A-bar-tahoe-light", "4B-bar-tahoe-light", "4C-bar-tahoe-light"]),
            ("Dark", ["4A-bar-tahoe-dark", "4B-bar-tahoe-dark", "4C-bar-tahoe-dark"]),
            ("macOS 14/15", ["4A-bar-legacy-light", "4B-bar-legacy-light", "4C-bar-legacy-light"]),
            ("Glyph states, large and actual size (motion is a GPU layer animation, only while active)", ["4A-tahoe-glyphs", "4B-tahoe-glyphs", "4C-tahoe-glyphs"])]),
        (5, "Agent cursor", [
            DesignSummary(id: "5A", name: "Classic Arrow", rationale: "The Mac arrow in the session colour with a white rim and a flag label. Thinking: a comet orbits the tip. Click: dip and ripple."),
            DesignSummary(id: "5B", name: "Glass Dart", rationale: "A tinted Liquid Glass dart with a glass name capsule. Thinking: a highlight sweeps the glass and the label breathes dots."),
            DesignSummary(id: "5C", name: "Name Tag", rationale: "Compact dart with a multiplayer-style tag: the most legible with several sessions. Draws its path as fading dots."),
        ], [("Three sessions · light (moving, clicking, thinking)", ["5A-closeup-tahoe-light", "5B-closeup-tahoe-light", "5C-closeup-tahoe-light"]),
            ("Dark", ["5A-closeup-tahoe-dark", "5B-closeup-tahoe-dark", "5C-closeup-tahoe-dark"]),
            ("Contrast on five backgrounds", ["5A-backgrounds-tahoe-light", "5B-backgrounds-tahoe-light", "5C-backgrounds-tahoe-light"])]),
        (6, "Menu-bar panel", [
            DesignSummary(id: "6A", name: "Richer Native Menu", rationale: "A real NSMenu: agents in their colour with time, each app's live action and time, Stop Using <App> in its submenu. Keyboard and VoiceOver for free, identical on 14/15; captures input while open."),
            DesignSummary(id: "6B", name: "Glass Panel", rationale: "A Control Center-style panel: agent cards with per-app Stop, big Pause/Resume, Stop All ⌃⌥⌘., Timeline/Settings/Setup. Non-modal and richest; keyboard focus, VoiceOver and dismissal must be built."),
            DesignSummary(id: "6C", name: "Control Center Menu", rationale: "The Wi-Fi menu pattern: a Pause switch in the header, agents as round-avatar rows; the hovered agent expands to list its apps with Stop. Native feel on 26/27; custom rows need focus work."),
        ], [("Active · macOS 26/27 light", ["6A-active-close-tahoe-light", "6B-active-close-tahoe-light", "6C-active-close-tahoe-light"]),
            ("Paused · dark", ["6A-paused-close-tahoe-dark", "6B-paused-close-tahoe-dark", "6C-paused-close-tahoe-dark"]),
            ("Idle, a permission needs attention", ["6A-idle-close-tahoe-light", "6B-idle-close-tahoe-light", "6C-idle-close-tahoe-light"]),
            ("macOS 14/15 · active", ["6A-active-close-legacy-light", "6B-active-close-legacy-light", "6C-active-close-legacy-light"])]),
        (7, "Timeline", [
            DesignSummary(id: "7A", name: "Console Table", rationale: "Today's table refined like Console: toolbar search and filters, session colours, app icons, an inspector for the selection."),
            DesignSummary(id: "7B", name: "Sessions & Story", rationale: "Sessions by day in a sidebar; the selection reads as a story on a rail, with thumbnails inline when they are on."),
            DesignSummary(id: "7C", name: "Overview", rationale: "Screen Time-style: actions per hour by agent, most-used apps, sessions, latest actions; the full list one click away."),
        ], [("macOS 26/27 · light", ["7A-window-tahoe-light", "7B-window-tahoe-light", "7C-window-tahoe-light"]),
            ("macOS 26/27 · dark", ["7A-window-tahoe-dark", "7B-window-tahoe-dark", "7C-window-tahoe-dark"]),
            ("macOS 14/15", ["7A-window-legacy-light", "7B-window-legacy-light", "7C-window-legacy-light"])]),
    ]
}

extension Scenes {
    static let contactSheets = SceneEntry(id: "9-sheets", tahoeOnly: true) { ctx in
        for element in Gallery.elements {
            let width: CGFloat = 1500
            let view = ContactSheet(element: element, directory: ctx.out)
            let host = NSHostingView(rootView: view.frame(width: width))
            let height = host.fittingSize.height
            let image = Render.view(size: CGSize(width: width, height: height), appearance: .aqua, content: AnyView(view.frame(width: width, height: height)))
            Render.writePNG(image, ctx.out.appendingPathComponent("sheet-\(element.number).png"))
        }
    }
}

private struct ContactSheet: View {
    let element: (number: Int, title: String, designs: [DesignSummary], rows: [(label: String, files: [String])])
    let directory: URL
    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            Text("\(element.number) · \(element.title)").font(.system(size: 28, weight: .bold))
            HStack(alignment: .top, spacing: 24) {
                ForEach(element.designs, id: \.id) { design in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 8) {
                            Text(design.id).font(.system(size: 20, weight: .heavy, design: .rounded)).foregroundStyle(.white)
                                .padding(.horizontal, 9).padding(.vertical, 2).background(Capsule().fill(Color.accentColor))
                            Text(design.name).font(.system(size: 19, weight: .semibold))
                        }
                        Text(design.rationale).font(.system(size: 13.5)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    }
                    .frame(maxWidth: .infinity, alignment: .topLeading)
                }
            }
            ForEach(Array(element.rows.enumerated()), id: \.offset) { _, row in
                VStack(alignment: .leading, spacing: 8) {
                    Text(row.label.uppercased()).font(.system(size: 11.5, weight: .semibold)).foregroundStyle(.secondary)
                    HStack(alignment: .top, spacing: 24) {
                        ForEach(row.files, id: \.self) { file in
                            Group {
                                if let image = NSImage(contentsOf: directory.appendingPathComponent("\(file).png")) {
                                    Image(nsImage: image).resizable().interpolation(.high).aspectRatio(contentMode: .fit)
                                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                                } else {
                                    RoundedRectangle(cornerRadius: 10).fill(Color.gray.opacity(0.2)).frame(height: 120).overlay(Text(file).font(.caption))
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .top)
                        }
                    }
                }
            }
        }
        .padding(32)
        .background(Color(white: 0.965))
        .environment(\.colorScheme, .light)
    }
}
