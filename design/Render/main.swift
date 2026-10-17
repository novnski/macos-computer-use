import AppKit
import SwiftUI

// design/Render entry point: `design-render --out <dir> --generation tahoe|legacy [--only <prefix>]`.
// Run through design/render.ts, which builds both binaries and assembles the gallery.

struct SceneContext {
    let out: URL
    let generation: DesignGeneration
    let only: [String]
    var tag: String { generation == .liquidGlass ? "tahoe" : "legacy" }
    func url(_ id: String, _ variant: String, ext: String = "png") -> URL { out.appendingPathComponent("\(id)-\(tag)-\(variant).\(ext)") }
    func appearances() -> [(name: NSAppearance.Name, label: String, dark: Bool)] { [(.aqua, "light", false), (.darkAqua, "dark", true)] }
}

struct SceneEntry {
    let id: String
    /// Renders only for the Liquid Glass generation (icons, motion strips).
    var tahoeOnly = false
    let run: @MainActor (SceneContext) -> Void
}

var arguments = CommandLine.arguments.dropFirst()
var outPath = "design/gallery/img"
var generationArg = "tahoe"
var only: [String] = []
while let argument = arguments.popFirst() {
    switch argument {
    case "--out": outPath = arguments.popFirst() ?? outPath
    case "--generation": generationArg = arguments.popFirst() ?? generationArg
    case "--only": only = (arguments.popFirst() ?? "").split(separator: ",").map(String.init)
    default: break
    }
}

NSApplication.prepareForSnapshots()
let generation: DesignGeneration = generationArg == "legacy" ? .legacy : .liquidGlass
Render.generation = generation
let context = SceneContext(out: URL(fileURLWithPath: outPath), generation: generation, only: only)
MainActor.assumeIsolated {
    ProductIcon.load()
    for scene in Scenes.all where only.isEmpty || only.contains(where: { scene.id.hasPrefix($0) }) {
        if scene.tahoeOnly && generation == .legacy { continue }
        let started = Date()
        scene.run(context)
        print("rendered \(scene.id) [\(context.tag)] in \(String(format: "%.1f", Date().timeIntervalSince(started)))s")
    }
}
