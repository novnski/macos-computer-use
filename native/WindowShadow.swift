import AppKit
import QuartzCore

/// A soft shadow in the session's colour around the window an agent is using (the user's request:
/// a shadow, not a border, that belongs to the app's window). Its click-through panel is ordered
/// directly below the target window, so every window above the target also covers the shadow and
/// the shadow never draws over the target. AgentCursors moves it with the window: a move or resize
/// hides it until the window holds still, a lost order is restored, and it hides with the cursor
/// when the window leaves the screen, the task ends or the cursor idles. The shadow is a static
/// layer path composited by the window server; nothing animates while it is shown.
final class WindowShadow {
    static let margin: CGFloat = 40
    private var created: CursorPanel?
    private(set) var target: Int?
    private(set) var shownBounds: CGRect?

    var panel: CursorPanel {
        if let panel = created { return panel }
        let panel = CursorPanel(contentRect: NSRect(x: 0, y: 0, width: 10, height: 10), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true)
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.ignoresMouseEvents = true
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        panel.level = .normal
        panel.title = "macOS Computer Use window shadow"
        // A decoration, not content: sharing state "none" in the window list. The E2E screen watcher
        // (e2e/prompt-watch.ts) reads no titles and tells it from a setup window by this.
        panel.sharingType = .none
        panel.setAccessibilityElement(false)
        let view = NSView()
        view.wantsLayer = true
        view.layer?.masksToBounds = false
        panel.contentView = view
        created = panel
        return panel
    }
    var visible: Bool { created?.isVisible ?? false }

    /// `bounds`: the target's frame from the window list (top-left origin).
    func show(below window: Int, bounds: CGRect, color: NSColor, animated: Bool) {
        let margin = WindowShadow.margin
        let top = NSScreen.screens.first?.frame.maxY ?? 0
        let frame = NSRect(x: bounds.minX - margin, y: top - bounds.maxY - margin, width: bounds.width + margin * 2, height: bounds.height + margin * 2)
        let panel = self.panel
        let wasVisible = panel.isVisible
        panel.setFrame(frame, display: false)
        if let layer = panel.contentView?.layer {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            let radius: CGFloat = DesignGeneration.current == .liquidGlass ? 14 : 10
            layer.shadowPath = CGPath(roundedRect: CGRect(x: margin, y: margin, width: bounds.width, height: bounds.height), cornerWidth: radius, cornerHeight: radius, transform: nil)
            layer.shadowColor = color.cgColor
            layer.shadowOpacity = 0.6
            layer.shadowRadius = 16
            layer.shadowOffset = .zero
            CATransaction.commit()
        }
        panel.order(.below, relativeTo: window)
        target = window
        shownBounds = bounds
        if animated && !wasVisible {
            panel.alphaValue = 0
            NSAnimationContext.runAnimationGroup { $0.duration = 0.18; panel.animator().alphaValue = 1 }
        } else {
            panel.alphaValue = 1
        }
    }

    func hide() {
        created?.orderOut(nil)
        shownBounds = nil
    }

    func close() { created?.close(); created = nil; target = nil; shownBounds = nil }

    /// For feedback and E2E: whether it is shown, where, and whether it sits directly below its window.
    func json() -> [String: Any] {
        guard let panel = created, panel.isVisible, let target = target else { return ["visible": false] }
        let below = CGWindowListCopyWindowInfo([.optionOnScreenBelowWindow, .excludeDesktopElements], CGWindowID(target)) as? [[String: Any]] ?? []
        var row: [String: Any] = ["visible": true, "windowId": panel.windowNumber, "targetWindowId": target,
                                  "directlyBelowTarget": (below.first?[kCGWindowNumber as String] as? Int) == panel.windowNumber, "alpha": Double(panel.alphaValue)]
        if let bounds = shownBounds { row["targetBounds"] = [bounds.minX, bounds.minY, bounds.width, bounds.height] }
        return row
    }
}
