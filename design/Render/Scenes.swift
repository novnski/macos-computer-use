import AppKit
import SwiftUI

extension ProductIcon {
    /// Uses the rendered 1A icon (design/Icons/renders) when it exists.
    static func load() {
        let url = URL(fileURLWithPath: "design/Icons/renders/1A-Default.png")
        if let icon = NSImage(contentsOf: url) { image = icon }
    }
}

/// Every scene, in render order. Ids start with the element number and design letter.
enum Scenes {
    static var all: [SceneEntry] {
        [
            iconDocuments, iconSheet,
            setup2A, setup2B, setup2C,
            settings3A, settings3B, settings3C,
            menu4A, menu4B, menu4C,
            cursorScenes("5A"), cursorScenes("5B"), cursorScenes("5C"),
            noticeScenes("6A"), noticeScenes("6B"), noticeScenes("6C"),
            timeline7A, timeline7B, timeline7C,
            contactSheets,
        ]
    }
}
