import AppKit
import SwiftUI

private struct ItemAnchorKey: PreferenceKey {
    static let defaultValue: Anchor<CGRect>? = nil
    static func reduce(value: inout Anchor<CGRect>?, nextValue: () -> Anchor<CGRect>?) { value = value ?? nextValue() }
}

/// The menu bar with the status item open and its menu (or panel) hanging below it.
struct MenuBarScene<Glyph: View>: View {
    let width: CGFloat
    let height: CGFloat
    let menuWidth: CGFloat
    let glyph: Glyph
    let menu: AnyView
    var submenu: AnyView? = nil
    var submenuY: CGFloat = 70
    var body: some View {
        ZStack(alignment: .topLeading) {
            MenuBarStripMock(width: width) { glyph.anchorPreference(key: ItemAnchorKey.self, value: .bounds) { $0 } }
        }
        .frame(width: width, height: height, alignment: .topLeading)
        .overlayPreferenceValue(ItemAnchorKey.self) { anchor in
            GeometryReader { proxy in
                if let anchor {
                    let rect = proxy[anchor]
                    let x = min(rect.minX - 12, width - menuWidth - 10)
                    menu.offset(x: x, y: rect.maxY + 8)
                    if let submenu { submenu.offset(x: x - 262, y: rect.maxY + 8 + submenuY) }
                }
            }
        }
    }
}

/// Three closed menu bars, one per state, for an icon design.
struct GlyphBars: View {
    let width: CGFloat
    let glyph: (MenuBarState) -> AnyView
    var body: some View {
        VStack(spacing: 0) {
            ForEach(MenuBarState.allCases, id: \.self) { state in
                ZStack {
                    MenuBarStripMock(width: width, open: false) { glyph(state) }
                    Text(state.rawValue.capitalized).font(.system(size: 12, weight: .semibold)).padding(.horizontal, 10).padding(.vertical, 3)
                        .glassSurface(Capsule(), weight: .clear, legacyMaterial: .thinMaterial)
                        .offset(x: 40)
                }
                .frame(height: 44)
            }
        }
    }
}

extension Scenes {
    @MainActor static func menuShot(_ ctx: SceneContext, _ name: String, size: CGSize, menuWidth: CGFloat, glyph: AnyView, menu: AnyView, submenu: AnyView? = nil, submenuY: CGFloat = 70, closeup: CGRect? = nil) {
        for a in ctx.appearances() {
            // A plain app window behind, so menus are seen over real content.
            let behind = Render.window(.init(size: CGSize(width: 520, height: 300), title: "Notes"), appearance: a.name, content: AnyView(Color(nsColor: .textBackgroundColor)))
            let desk = Render.desktop(size: size, dark: a.dark, windows: [.init(window: behind, origin: CGPoint(x: 60, y: 110))])
            let image = Render.overlay(desktop: desk, size: size, appearance: a.name, content: AnyView(
                MenuBarScene(width: size.width, height: size.height, menuWidth: menuWidth, glyph: glyph, menu: menu, submenu: submenu, submenuY: submenuY)))
            Render.writePNG(image, ctx.url(name, a.label))
            if let closeup { Render.writePNG(Render.crop(image, closeup), ctx.url("\(name)-close", a.label)) }
        }
    }

    /// Idle / active / paused glyphs, large and at actual size, on light and dark menu bars.
    @MainActor static func glyphSheet(_ ctx: SceneContext, _ name: String, _ glyph: @escaping (MenuBarState, CGFloat) -> AnyView) {
        let size = CGSize(width: 900, height: 250)
        let image = Render.view(size: size, appearance: .aqua, content: AnyView(GlyphSheet(glyph: glyph)))
        Render.writePNG(image, ctx.url(name, "glyphs"))
    }

    @MainActor static func glyphMotion(_ ctx: SceneContext, _ name: String, frames: Int, _ glyph: @escaping (Double) -> AnyView) {
        var images: [CGImage] = []
        for i in 0..<frames {
            let t = Double(i) / Double(frames)
            images.append(Render.view(size: CGSize(width: 120, height: 90), appearance: .aqua, content: AnyView(
                glyph(t).scaleEffect(4).frame(width: 120, height: 90).background(Color(white: 0.96)))))
        }
        Render.writeAPNG(images, fps: 12, ctx.url(name, "motion", ext: "apng.png"))
        Render.writePNG(Render.strip(images, labels: (0..<frames).map { String(format: "%.2f", Double($0) / Double(frames)) }, columns: frames, background: NSColor(white: 0.96, alpha: 1)), ctx.url(name, "strip"))
    }

    static func iconScenes(_ design: String, _ glyph: @escaping (MenuBarState, CGFloat, Double) -> AnyView, motion: Bool) -> SceneEntry {
        SceneEntry(id: design) { ctx in
            let size = CGSize(width: 960, height: 132)
            for a in ctx.appearances() {
                let desk = Render.desktop(size: size, dark: a.dark, windows: [])
                let image = Render.overlay(desktop: desk, size: size, appearance: a.name, content: AnyView(
                    GlyphBars(width: size.width) { state in glyph(state, 16, 0.2) }))
                Render.writePNG(Render.crop(image, CGRect(x: 480, y: 0, width: 480, height: 132)), ctx.url("\(design)-bar", a.label))
            }
            guard ctx.generation == .liquidGlass else { return }
            glyphSheet(ctx, design) { state, size in glyph(state, size, 0.2) }
            if motion { glyphMotion(ctx, "\(design)-glyph", frames: 8) { t in glyph(.active, 16, t) } }
        }
    }

    static let icon4A = iconScenes("4A", { state, size, phase in AnyView(Glyph4A(state: state, phase: phase, size: size)) }, motion: true)
    static let icon4B = iconScenes("4B", { state, size, phase in AnyView(Glyph4B(state: state, phase: phase, size: size)) }, motion: true)
    static let icon4C = iconScenes("4C", { state, size, _ in AnyView(Glyph4C(state: state, size: size)) }, motion: false)

    static func panelScenes(_ design: String) -> SceneEntry {
        SceneEntry(id: design) { ctx in
            let states: [(String, PanelState, MenuBarState)] = [("active", .active, .active), ("paused", .paused, .paused), ("idle", .idle, .idle)]
            for (name, state, glyphState) in states {
                let glyph = AnyView(Glyph4A(state: glyphState))
                switch design {
                case "6A":
                    menuShot(ctx, "6A-\(name)", size: CGSize(width: 960, height: 600), menuWidth: 300, glyph: glyph,
                             menu: AnyView(MenuMock(entries: Menu6A.entries(state))),
                             submenu: name == "active" ? AnyView(MenuMock(entries: Menu6A.appSubmenu, width: 256)) : nil, submenuY: 76,
                             closeup: CGRect(x: 380, y: 0, width: 580, height: 480))
                case "6B":
                    menuShot(ctx, "6B-\(name)", size: CGSize(width: 960, height: 600), menuWidth: 360, glyph: glyph, menu: AnyView(Panel6B(state: state)),
                             closeup: CGRect(x: 520, y: 0, width: 440, height: 480))
                default:
                    menuShot(ctx, "6C-\(name)", size: CGSize(width: 960, height: 560), menuWidth: 320, glyph: glyph, menu: AnyView(MenuMock(entries: Menu6C.entries(state), width: 320)),
                             closeup: CGRect(x: 560, y: 0, width: 400, height: 420))
                }
            }
        }
    }
}

private struct GlyphSheet: View {
    let glyph: (MenuBarState, CGFloat) -> AnyView
    var body: some View {
        VStack(spacing: 0) {
            band(dark: false)
            band(dark: true)
        }
        .frame(width: 900, height: 250)
    }
    func band(dark: Bool) -> some View {
        HStack(spacing: 0) {
            ForEach(MenuBarState.allCases, id: \.self) { state in
                VStack(spacing: 8) {
                    HStack(spacing: 22) {
                        glyph(state, 16).fixedSize().scaleEffect(3).frame(width: 170, height: 56)
                        glyph(state, 16).fixedSize()
                    }
                    Text(state.rawValue.capitalized).font(.system(size: 11, weight: .medium)).opacity(0.7)
                }
                .frame(maxWidth: .infinity)
            }
        }
        .foregroundStyle(dark ? Color.white : Color.black)
        .environment(\.colorScheme, dark ? .dark : .light)
        .frame(height: 125)
        .background(dark ? Color(red: 0.12, green: 0.12, blue: 0.2) : Color(red: 0.86, green: 0.90, blue: 0.98))
    }
}
