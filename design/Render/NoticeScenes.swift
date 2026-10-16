import AppKit
import SwiftUI

extension Scenes {
    static let noticeCanvas = CGSize(width: 960, height: 560)
    static let noticeWindowOrigin = CGPoint(x: 200, y: 130)
    static let noticeWindowSize = CGSize(width: 560, height: 380)

    @MainActor static func noticeDesktop(_ a: (name: NSAppearance.Name, label: String, dark: Bool), second: Bool = false) -> CGImage {
        let window = Render.window(.init(size: noticeWindowSize, title: "", titleVisible: false, transparentTitlebar: true), appearance: a.name, content: AnyView(DemoDocument()))
        var placed = [Render.Placed(window: window, origin: noticeWindowOrigin)]
        if second {
            let other = Render.window(.init(size: CGSize(width: 300, height: 220), title: "", titleVisible: false, transparentTitlebar: true), appearance: a.name, content: AnyView(DemoDocument()))
            placed.insert(.init(window: other, origin: CGPoint(x: 600, y: 300)), at: 0)
        }
        return Render.desktop(size: noticeCanvas, dark: a.dark, windows: placed)
    }

    /// The notice of `design` placed where it lives on screen.
    @ViewBuilder static func placedNotice(_ design: String, _ content: NoticeContent, appear: Double = 1, reduceMotion: Bool = false, index: Int = 0) -> some View {
        let w = noticeCanvas.width
        switch design {
        case "6A":
            Notice6A(content: content, appear: appear, reduceMotion: reduceMotion)
                .frame(width: w).offset(y: 38 + CGFloat(index) * 52)
        case "6B":
            Notice6B(content: content, appear: appear, reduceMotion: reduceMotion)
                .offset(x: w - 370 - 14, y: 40 + CGFloat(index) * 78)
        default:
            let origin = index == 0 ? noticeWindowOrigin : CGPoint(x: 600, y: 300)
            let size = index == 0 ? noticeWindowSize : CGSize(width: 300, height: 220)
            ZStack(alignment: .topLeading) {
                WindowOutline(color: content.kind == .finished ? .green : content.color, strength: content.kind == .finished ? 0.5 * appear : appear)
                    .frame(width: size.width + 6, height: size.height + 6)
                    .offset(x: origin.x - 3, y: origin.y - 3)
                Notice6C(content: content, appear: appear, reduceMotion: reduceMotion)
                    .frame(width: size.width)
                    .offset(x: origin.x, y: origin.y - 14)
            }
        }
    }

    static func noticeScenes(_ design: String) -> SceneEntry {
        SceneEntry(id: design) { ctx in
            for a in ctx.appearances() {
                let desk = noticeDesktop(a)
                let bar = MenuBarStripMock(width: noticeCanvas.width, open: false) { Glyph4A(state: .active) }
                for (name, content) in [("started", NoticeContent.started), ("finished", NoticeContent.finished)] {
                    let image = Render.overlay(desktop: desk, size: noticeCanvas, appearance: a.name, content: AnyView(
                        ZStack(alignment: .topLeading) { bar; placedNotice(design, content) }))
                    Render.writePNG(image, ctx.url("\(design)-\(name)", a.label))
                }
                let two = noticeDesktop(a, second: true)
                let stacked = Render.overlay(desktop: two, size: noticeCanvas, appearance: a.name, content: AnyView(
                    ZStack(alignment: .topLeading) { bar; placedNotice(design, .started, index: 0); placedNotice(design, .startedCodex, index: 1) }))
                Render.writePNG(stacked, ctx.url("\(design)-stacked", a.label))
            }
            guard ctx.generation == .liquidGlass else { return }
            let a = ctx.appearances()[0]
            let desk = noticeDesktop(a)
            let crop: CGRect
            switch design {
            case "6A": crop = CGRect(x: 230, y: 0, width: 500, height: 110)
            case "6B": crop = CGRect(x: 560, y: 20, width: 400, height: 110)
            default: crop = CGRect(x: 170, y: 90, width: 620, height: 130)
            }
            for reduce in [false, true] {
                var frames: [CGImage] = []
                var labels: [String] = []
                let count = reduce ? 4 : 10
                for i in 0..<count {
                    let t = Double(i) / Double(count - 1)
                    let image = Render.overlay(desktop: desk, size: noticeCanvas, appearance: a.name, reduceMotion: reduce, content: AnyView(
                        ZStack(alignment: .topLeading) {
                            MenuBarStripMock(width: noticeCanvas.width, open: false) { Glyph4A(state: .active) }
                            placedNotice(design, .started, appear: t, reduceMotion: reduce)
                        }))
                    frames.append(Render.crop(image, crop))
                    labels.append(String(format: "t = %.2f", t))
                }
                let suffix = reduce ? "-reduced" : ""
                Render.writeAPNG(frames.map { downscale($0, 0.5) }, fps: 15, ctx.url("\(design)\(suffix)", "motion", ext: "apng.png"))
                Render.writePNG(Render.strip(frames.map { downscale($0, 0.5) }, labels: labels, columns: reduce ? 4 : 5, background: NSColor(white: 0.95, alpha: 1)), ctx.url("\(design)\(suffix)", "strip"))
            }
        }
    }
}
