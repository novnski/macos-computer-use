import AppKit
import SwiftUI

extension Scenes {
    static let settingsSpec3A = Render.WindowSpec(size: CGSize(width: 780, height: 580), titleVisible: false, transparentTitlebar: true, toolbarRadius: true)
    static let settingsSpec3C = Render.WindowSpec(size: CGSize(width: 860, height: 660), titleVisible: false, transparentTitlebar: true, toolbarRadius: true)

    static let settings3A = SceneEntry(id: "3A") { ctx in
        for pane in SettingsPane.allCases {
            let key = ["general", "cursor", "blockedApps", "activity"].contains(pane.rawValue)
            let appearances = key || ctx.generation == .liquidGlass ? ctx.appearances() : Array(ctx.appearances().prefix(1))
            windowShot(ctx, "3A-\(pane.rawValue)", spec: settingsSpec3A, margin: 40, appearances: appearances) {
                AnyView(Settings3A(settings: .sample, selection: pane))
            }
        }
    }

    static let settings3B = SceneEntry(id: "3B") { ctx in
        for tab in Settings3BTab.allCases {
            for a in ctx.appearances() {
                let window = Render.window(appearance: a.name, toolbar: true) { state in
                    let tabs = Settings3BController.makeTabController(settings: .sample, selected: tab) { view in
                        AnyView(SnapshotRoot(state: state, content: view, generation: Render.generation))
                    }
                    let window = SnapshotWindow(contentRect: NSRect(origin: .zero, size: tab.size), styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
                    window.contentViewController = tabs
                    window.toolbarStyle = .preference
                    window.toolbar?.displayMode = .iconAndLabel
                    return window
                }
                let margin: CGFloat = 40
                let size = CGSize(width: window.size.width + margin * 2, height: window.size.height + margin * 2 + 16)
                let image = Render.desktop(size: size, dark: a.dark, windows: [.init(window: window, origin: CGPoint(x: margin, y: margin * 0.7))])
                Render.writePNG(image, ctx.url("3B-\(tab.rawValue)", a.label))
            }
        }
    }

    static let settings3C = SceneEntry(id: "3C") { ctx in
        for page in [Settings3CPage.appearance, .blocked, .activity, .general] {
            windowShot(ctx, "3C-\(page.rawValue)", spec: settingsSpec3C, margin: 40) {
                AnyView(Settings3C(settings: .sample, page: page))
            }
        }
    }
}
