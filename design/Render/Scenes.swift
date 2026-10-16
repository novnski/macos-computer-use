import AppKit
import SwiftUI

extension ProductIcon {
    /// Uses the rendered 1A icon (design/Icons/renders) when it exists.
    static func load() {
        let url = URL(fileURLWithPath: "design/Icons/renders/1A-Default.png")
        if let icon = NSImage(contentsOf: url) { image = icon }
    }
}

enum Scenes {
    static var all: [SceneEntry] {
        [smoke, iconDocuments, iconSheet, setup2A, setup2B, setup2C, settings3A, settings3B, settings3C, menu4A, menu4B, menu4C]
    }

    static let smoke = SceneEntry(id: "0-smoke") { ctx in
        for a in ctx.appearances() {
            let window = Render.window(.init(size: CGSize(width: 520, height: 360), title: "Smoke", toolbar: true), appearance: a.name, content: AnyView(SmokeView()))
            let size = CGSize(width: 680, height: 500)
            let desk = Render.desktop(size: size, dark: a.dark, windows: [.init(window: window, origin: CGPoint(x: 80, y: 70))])
            let final = Render.overlay(desktop: desk, size: size, appearance: a.name, content: AnyView(
                Text("Glass HUD").font(.system(size: 15, weight: .semibold)).padding(.horizontal, 18).padding(.vertical, 10)
                    .glassSurface(Capsule(), weight: .regular)
                    .offset(x: 260, y: 20)))
            Render.writePNG(final, ctx.url("0-smoke", a.label))
        }
    }
}

struct SmokeView: View {
    @State private var on = true
    var body: some View {
        Form {
            Section("General") {
                Toggle("Launch at login", isOn: $on)
                Toggle("Play sounds", isOn: $on)
            }
            Section {
                HStack {
                    Text("Glass inside window")
                    Spacer()
                    Text("Pill").padding(.horizontal, 12).padding(.vertical, 5).glassSurface(Capsule())
                }
            }
        }
        .formStyle(.grouped)
        .navigationTitle("Smoke")
        .toolbar { ToolbarItem { Button {} label: { Image(systemName: "plus") } } }
    }
}
