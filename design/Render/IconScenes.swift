import AppKit
import SwiftUI

extension Scenes {
    static let iconDocuments = SceneEntry(id: "1-icons", tahoeOnly: true) { _ in
        let icons = URL(fileURLWithPath: "design/Icons")
        for document in IconArt.all {
            try! document.write(to: icons)
            let legacy = icons.appendingPathComponent("legacy")
            try? FileManager.default.createDirectory(at: legacy, withIntermediateDirectories: true)
            Render.writePNG(LegacyIcon.render(document.id, pixels: 1024), legacy.appendingPathComponent("\(document.id)-legacy.png"))
            try! LegacyIcon.writeIconset(document.id, to: legacy.appendingPathComponent("\(document.id).iconset"))
        }
    }

    static let iconSheet = SceneEntry(id: "1-sheet", tahoeOnly: true) { ctx in
        for document in IconArt.all {
            let size = CGSize(width: 1240, height: 640)
            let light = Wallpaper.image(size: CGSize(width: size.width, height: size.height / 2), dark: false)
            let dark = Wallpaper.image(size: CGSize(width: size.width, height: size.height / 2), dark: true)
            let image = Render.view(size: size, appearance: .aqua, content: AnyView(IconSheet(id: document.id, light: light, dark: dark)))
            Render.writePNG(image, ctx.out.appendingPathComponent("\(document.id)-icon.png"))
        }
    }
}

private struct IconSheet: View {
    let id: String
    let light: CGImage
    let dark: CGImage

    func icon(_ rendition: String) -> NSImage {
        NSImage(contentsOfFile: "design/Icons/renders/\(id)-\(rendition).png") ?? NSImage()
    }
    var legacy: NSImage { NSImage(contentsOfFile: "design/Icons/legacy/\(id)-legacy.png") ?? NSImage() }

    var body: some View {
        VStack(spacing: 0) {
            row(background: light, foreground: .black, items: [("Default", icon("Default"), false), ("Tinted (light)", icon("TintedLight"), false), ("Clear (light)", icon("ClearLight"), false), ("macOS 14/15 fallback", legacy, true)], smalls: icon("Default"))
            row(background: dark, foreground: .white, items: [("Dark", icon("Dark"), false), ("Tinted (dark)", icon("TintedDark"), false), ("Clear (dark)", icon("ClearDark"), false), ("macOS 14/15 fallback", legacy, true)], smalls: icon("Dark"))
        }
        .frame(width: 1240, height: 640)
    }

    func row(background: CGImage, foreground: Color, items: [(String, NSImage, Bool)], smalls: NSImage) -> some View {
        ZStack {
            Image(decorative: background, scale: 2).resizable()
            HStack(alignment: .bottom, spacing: 34) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    VStack(spacing: 14) {
                        // The fallback PNG carries the 100 pt system margin; the glass renders fill their frame.
                        Image(nsImage: item.1).resizable().interpolation(.high)
                            .frame(width: item.2 ? 200 : 164, height: item.2 ? 200 : 164)
                            .frame(width: 200, height: 200)
                            .shadow(color: .black.opacity(item.2 ? 0 : 0.28), radius: 10, y: 6)
                        Text(item.0).font(.system(size: 13, weight: .medium)).foregroundStyle(foreground.opacity(0.85))
                    }
                }
                VStack(spacing: 14) {
                    HStack(alignment: .bottom, spacing: 16) {
                        ForEach([64.0, 32.0, 16.0], id: \.self) { px in
                            Image(nsImage: smalls).resizable().interpolation(.high).frame(width: px, height: px)
                        }
                    }
                    .frame(height: 200, alignment: .center)
                    Text("64 · 32 · 16 pt").font(.system(size: 13, weight: .medium)).foregroundStyle(foreground.opacity(0.85))
                }
            }
            .padding(.horizontal, 40)
        }
        .frame(width: 1240, height: 320)
        .clipped()
    }
}
