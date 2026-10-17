import AppKit
import SwiftUI

extension Scenes {
    static func timelineScene(_ design: String, size: CGSize, _ view: @escaping () -> AnyView) -> SceneEntry {
        SceneEntry(id: design) { ctx in
            windowShot(ctx, "\(design)-window", spec: .init(size: size, titleVisible: false, transparentTitlebar: true, toolbarRadius: true), margin: 36, view)
        }
    }
    static let timeline7A = timelineScene("7A", size: CGSize(width: 1040, height: 600)) { AnyView(Timeline7A()) }
    static let timeline7B = timelineScene("7B", size: CGSize(width: 960, height: 620)) { AnyView(Timeline7B()) }
    static let timeline7C = timelineScene("7C", size: CGSize(width: 900, height: 680)) { AnyView(Timeline7C()) }
}
