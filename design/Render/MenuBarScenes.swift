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

extension Scenes {
    @MainActor static func menuShot(_ ctx: SceneContext, _ name: String, size: CGSize, menuWidth: CGFloat, glyph: AnyView, menu: AnyView, submenu: AnyView? = nil, submenuY: CGFloat = 70) {
        for a in ctx.appearances() {
            // A dimmed app window behind, so menus are seen over real content.
            let behind = Render.window(.init(size: CGSize(width: 520, height: 300), title: "Notes"), appearance: a.name, content: AnyView(Color(nsColor: .textBackgroundColor)))
            let desk = Render.desktop(size: size, dark: a.dark, windows: [.init(window: behind, origin: CGPoint(x: 60, y: 110))])
            let image = Render.overlay(desktop: desk, size: size, appearance: a.name, content: AnyView(
                MenuBarScene(width: size.width, height: size.height, menuWidth: menuWidth, glyph: glyph, menu: menu, submenu: submenu, submenuY: submenuY)))
            Render.writePNG(image, ctx.url(name, a.label))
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

    static let menu4A = SceneEntry(id: "4A") { ctx in
        menuShot(ctx, "4A-menu", size: CGSize(width: 960, height: 560), menuWidth: 300, glyph: AnyView(Glyph4A(state: .active)),
                 menu: AnyView(MenuMock(entries: Menu4A.entries)), submenu: AnyView(MenuMock(entries: Menu4A.submenu, width: 256)), submenuY: 84)
        menuShot(ctx, "4A-paused", size: CGSize(width: 960, height: 360), menuWidth: 300, glyph: AnyView(Glyph4A(state: .paused)), menu: AnyView(MenuMock(entries: Menu4A.paused)))
        if ctx.generation == .liquidGlass {
            glyphSheet(ctx, "4A") { state, size in AnyView(Glyph4A(state: state, size: size)) }
            glyphMotion(ctx, "4A-glyph", frames: 8) { t in AnyView(Glyph4A(state: .active, phase: t)) }
        }
    }

    static let menu4B = SceneEntry(id: "4B") { ctx in
        menuShot(ctx, "4B-menu", size: CGSize(width: 960, height: 560), menuWidth: 340, glyph: AnyView(Glyph4B(state: .active)), menu: AnyView(Panel4B()))
        menuShot(ctx, "4B-paused", size: CGSize(width: 960, height: 560), menuWidth: 340, glyph: AnyView(Glyph4B(state: .paused)), menu: AnyView(Panel4B(paused: true)))
        if ctx.generation == .liquidGlass {
            glyphSheet(ctx, "4B") { state, size in AnyView(Glyph4B(state: state, size: size)) }
            glyphMotion(ctx, "4B-glyph", frames: 8) { t in AnyView(Glyph4B(state: .active, phase: t)) }
        }
    }

    static let menu4C = SceneEntry(id: "4C") { ctx in
        menuShot(ctx, "4C-menu", size: CGSize(width: 960, height: 520), menuWidth: 300, glyph: AnyView(Glyph4C(state: .active)), menu: AnyView(MenuMock(entries: Menu4C.entries)))
        if ctx.generation == .liquidGlass {
            glyphSheet(ctx, "4C") { state, size in AnyView(Glyph4C(state: state, size: size)) }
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
                    Text(state.rawValue.capitalized + (state == .idle ? "" : "")).font(.system(size: 11, weight: .medium)).opacity(0.7)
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
