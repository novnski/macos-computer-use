import AppKit
import SwiftUI

extension Scenes {
    /// A window on the desktop with a margin, for every appearance.
    @MainActor static func windowShot(_ ctx: SceneContext, _ name: String, spec: Render.WindowSpec, margin: CGFloat = 56, reduceMotion: Bool = false, appearances: [(name: NSAppearance.Name, label: String, dark: Bool)]? = nil, _ view: @escaping () -> AnyView) {
        for a in appearances ?? ctx.appearances() {
            let image = windowImage(spec: spec, appearance: a.name, dark: a.dark, margin: margin, reduceMotion: reduceMotion, view())
            Render.writePNG(image, ctx.url(name, a.label))
        }
    }

    @MainActor static func windowImage(spec: Render.WindowSpec, appearance: NSAppearance.Name, dark: Bool, margin: CGFloat, reduceMotion: Bool = false, _ view: AnyView) -> CGImage {
        let window = Render.window(spec, appearance: appearance, reduceMotion: reduceMotion, content: view)
        let size = CGSize(width: window.size.width + margin * 2, height: window.size.height + margin * 2 + 16)
        return Render.desktop(size: size, dark: dark, windows: [.init(window: window, origin: CGPoint(x: margin, y: margin * 0.7))])
    }

    /// A floating panel (HUD, helper) on the desktop.
    @MainActor static func panelShot(_ ctx: SceneContext, _ name: String, size: CGSize, _ view: @escaping () -> AnyView) {
        for a in ctx.appearances() {
            let desk = Render.desktop(size: size, dark: a.dark, windows: [])
            let image = Render.overlay(desktop: desk, size: size, appearance: a.name, content: AnyView(view().frame(width: size.width, height: size.height)))
            Render.writePNG(image, ctx.url(name, a.label))
        }
    }

    /// Frames of a phase-driven window: a strip PNG and an APNG, light appearance, Liquid Glass.
    @MainActor static func motion(_ ctx: SceneContext, _ name: String, spec: Render.WindowSpec, frames: Int, fps: Double = 10, columns: Int = 5, scale: CGFloat = 0.5, reduceMotion: Bool = false, _ view: @escaping (Double) -> AnyView) {
        var images: [CGImage] = []
        var labels: [String] = []
        for i in 0..<frames {
            let t = Double(i) / Double(frames - 1)
            images.append(windowImage(spec: spec, appearance: .aqua, dark: false, margin: 28, reduceMotion: reduceMotion, view(t)))
            labels.append(String(format: "t = %.2f", t))
        }
        let suffix = reduceMotion ? "-reduced" : ""
        Render.writeAPNG(images.map { downscale($0, 0.5) }, fps: fps, ctx.url(name + suffix, "motion", ext: "apng.png"))
        let small = images.map { downscale($0, scale) }
        Render.writePNG(Render.strip(small, labels: labels, columns: columns, background: NSColor(white: 0.95, alpha: 1)), ctx.url(name + suffix, "strip"))
    }

    static func downscale(_ image: CGImage, _ factor: CGFloat) -> CGImage {
        let w = Int(CGFloat(image.width) * factor), h = Int(CGFloat(image.height) * factor)
        let context = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        context.interpolationQuality = .high
        context.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
        return context.makeImage()!
    }

    static let setupSpec2A = Render.WindowSpec(size: CGSize(width: 520, height: 580), titleVisible: false, transparentTitlebar: true, resizable: false, miniaturizable: false)
    static let setupSpec2B = Render.WindowSpec(size: CGSize(width: 600, height: 560), titleVisible: false, transparentTitlebar: true, resizable: false, miniaturizable: false)
    static let setupSpec2C = Render.WindowSpec(size: CGSize(width: 780, height: 520), titleVisible: false, transparentTitlebar: true, resizable: false, miniaturizable: false)

    static let setup2A = SceneEntry(id: "2A") { ctx in
        windowShot(ctx, "2A-fresh", spec: setupSpec2A) { AnyView(Setup2A(state: .fresh)) }
        windowShot(ctx, "2A-waiting", spec: setupSpec2A) { AnyView(Setup2A(state: .halfway)) }
        windowShot(ctx, "2A-browser", spec: setupSpec2A) { AnyView(Setup2A(state: .browserStep)) }
        windowShot(ctx, "2A-ready", spec: setupSpec2A) { AnyView(Setup2A(state: .ready)) }
        panelShot(ctx, "2A-helper", size: CGSize(width: 440, height: 190)) { AnyView(SetupHelper2A(kind: .screenRecording).padding(40)) }
        if ctx.generation == .liquidGlass {
            let start = SetupState(accessibility: .waiting, step: 0)
            motion(ctx, "2A", spec: setupSpec2A, frames: 10) { t in AnyView(Setup2A(state: start, transition: t)) }
            motion(ctx, "2A", spec: setupSpec2A, frames: 10, reduceMotion: true) { t in AnyView(Setup2A(state: start, transition: t, reduceMotion: true)) }
        }
    }

    static let setup2B = SceneEntry(id: "2B") { ctx in
        windowShot(ctx, "2B-fresh", spec: setupSpec2B) { AnyView(Setup2B(state: .fresh)) }
        windowShot(ctx, "2B-waiting", spec: setupSpec2B) { AnyView(Setup2B(state: .halfway)) }
        windowShot(ctx, "2B-ready", spec: setupSpec2B) { AnyView(Setup2B(state: .ready)) }
        panelShot(ctx, "2B-helper", size: CGSize(width: 400, height: 230)) { AnyView(SetupHelper2B(kind: .screenRecording).padding(40)) }
        if ctx.generation == .liquidGlass {
            motion(ctx, "2B", spec: setupSpec2B, frames: 10) { t in AnyView(Setup2B(state: .halfway, transition: t)) }
            motion(ctx, "2B", spec: setupSpec2B, frames: 10, reduceMotion: true) { t in AnyView(Setup2B(state: .halfway, transition: t, reduceMotion: true)) }
        }
    }

    static let setup2C = SceneEntry(id: "2C") { ctx in
        windowShot(ctx, "2C-fresh", spec: setupSpec2C) { AnyView(Setup2C(state: .fresh)) }
        windowShot(ctx, "2C-waiting", spec: setupSpec2C) { AnyView(Setup2C(state: .halfway, phase: 0.7)) }
        windowShot(ctx, "2C-browser", spec: setupSpec2C) { AnyView(Setup2C(state: .browserStep, phase: 0.8)) }
        windowShot(ctx, "2C-ready", spec: setupSpec2C) { AnyView(Setup2C(state: .ready)) }
        panelShot(ctx, "2C-helper", size: CGSize(width: 340, height: 270)) { AnyView(SetupHelper2C(kind: .screenRecording).padding(40)) }
        if ctx.generation == .liquidGlass {
            motion(ctx, "2C", spec: setupSpec2C, frames: 12, columns: 4, scale: 0.42) { t in AnyView(Setup2C(state: .fresh, phase: t)) }
            motion(ctx, "2C-capture", spec: setupSpec2C, frames: 8, columns: 4, scale: 0.42) { t in AnyView(Setup2C(state: .halfway, phase: t)) }
            motion(ctx, "2C", spec: setupSpec2C, frames: 2, columns: 2, scale: 0.42, reduceMotion: true) { _ in AnyView(Setup2C(state: .fresh, reduceMotion: true)) }
        }
    }
}
