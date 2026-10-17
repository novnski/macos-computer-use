import AppKit
import QuartzCore

/// The menu-bar icon (design 4B): a disc with the agent dart. Idle: an outlined disc with the
/// dart; active: a filled disc with the dart cut out; paused: an outlined disc with pause bars.
/// Template images, so they follow the menu bar's appearance and tint.
enum MenuBarGlyph {
    enum State: String { case idle, active, paused }
    private static var cache: [State: NSImage] = [:]

    static func image(_ state: State) -> NSImage {
        if let image = cache[state] { return image }
        let size = NSSize(width: 19, height: 18)
        let image = NSImage(size: size, flipped: true) { rect in
            guard let context = NSGraphicsContext.current?.cgContext else { return false }
            let disc = CGRect(x: rect.midX - 7.5, y: rect.midY - 7.5, width: 15, height: 15)
            context.setFillColor(NSColor.black.cgColor)
            context.setStrokeColor(NSColor.black.cgColor)
            switch state {
            case .active:
                let path = CGMutablePath()
                path.addEllipse(in: disc)
                path.addPath(PointerArt.dart.path(in: disc.insetBy(dx: 4.1, dy: 3.6).offsetBy(dx: 0.4, dy: 0), anchorTopLeft: false))
                context.addPath(path)
                context.fillPath(using: .evenOdd)
            case .idle:
                context.setLineWidth(1.4)
                context.strokeEllipse(in: disc.insetBy(dx: 0.7, dy: 0.7))
                context.addPath(PointerArt.dart.path(in: disc.insetBy(dx: 4.6, dy: 4.1).offsetBy(dx: 0.4, dy: 0), anchorTopLeft: false))
                context.fillPath()
            case .paused:
                context.setLineWidth(1.4)
                context.strokeEllipse(in: disc.insetBy(dx: 0.7, dy: 0.7))
                for x in [disc.midX - 2.6, disc.midX + 0.9] {
                    context.addPath(CGPath(roundedRect: CGRect(x: x, y: disc.midY - 3, width: 1.7, height: 6), cornerWidth: 0.85, cornerHeight: 0.85, transform: nil))
                }
                context.fillPath()
            }
            return true
        }
        image.isTemplate = true
        image.accessibilityDescription = state == .paused ? "macOS Computer Use paused" : state == .active ? "macOS Computer Use active" : "macOS Computer Use"
        cache[state] = image
        return image
    }
}

/// The active pulse: one ring layer on the status-item button that the render server scales and
/// fades. Added when computer use becomes active, removed on idle, pause, Reduce Motion or when the
/// item hides; nothing runs on the main thread per frame.
final class MenuBarPulse {
    private let ring = CAShapeLayer()
    private(set) var running = false

    func update(button: NSStatusBarButton?, active: Bool, reduceMotion: Bool) {
        let wanted = active && !reduceMotion && button?.window != nil
        guard wanted != running else { return }
        if wanted, let button = button {
            button.wantsLayer = true
            guard let host = button.layer else { return }
            let bounds = host.bounds
            let disc = CGRect(x: bounds.midX - 7.5, y: bounds.midY - 7.5, width: 15, height: 15)
            ring.frame = bounds
            ring.path = CGPath(ellipseIn: disc, transform: nil)
            ring.fillColor = nil
            ring.lineWidth = 1.2
            var color = NSColor.labelColor.cgColor
            button.effectiveAppearance.performAsCurrentDrawingAppearance { color = NSColor.labelColor.cgColor }
            ring.strokeColor = color
            ring.opacity = 0
            host.addSublayer(ring)
            let scale = CABasicAnimation(keyPath: "transform.scale")
            scale.fromValue = 1; scale.toValue = 1.45
            let fade = CABasicAnimation(keyPath: "opacity")
            fade.fromValue = 0.55; fade.toValue = 0
            let group = CAAnimationGroup()
            group.animations = [scale, fade]
            group.duration = 1.6
            group.repeatCount = .infinity
            group.timingFunction = CAMediaTimingFunction(name: .easeOut)
            ring.add(group, forKey: "pulse")
            running = true
        } else {
            ring.removeAllAnimations()
            ring.removeFromSuperlayer()
            running = false
        }
    }
}

/// The 6C header: "Computer Use" and the live state. It only shows the state: Accessibility,
/// VoiceOver and the keyboard press a view-based menu item without running its action, so Pause,
/// Stop and setup are standard items below it.
final class MenuHeaderView: NSView {
    let title = NSTextField(labelWithString: "Computer Use")
    let status = NSTextField(labelWithString: "")
    init() {
        super.init(frame: NSRect(x: 0, y: 0, width: 300, height: 46))
        title.font = .systemFont(ofSize: NSFont.systemFontSize, weight: .bold)
        status.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        status.textColor = .secondaryLabelColor
        status.lineBreakMode = .byTruncatingTail
        let text = NSStackView(views: [title, status]); text.orientation = .vertical; text.alignment = .leading; text.spacing = 1
        text.translatesAutoresizingMaskIntoConstraints = false
        addSubview(text)
        NSLayoutConstraint.activate([
            text.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 14), text.centerYAnchor.constraint(equalTo: centerYAnchor),
            text.trailingAnchor.constraint(lessThanOrEqualTo: trailingAnchor, constant: -14),
            widthAnchor.constraint(greaterThanOrEqualToConstant: 300), heightAnchor.constraint(equalToConstant: 46),
        ])
    }
    required init?(coder: NSCoder) { nil }
    func set(status text: String) { if status.stringValue != text { status.stringValue = text } }
}

/// An agent's row in the 6C menu: a round avatar in its cursor colour with the dart, its name, and
/// the apps it is using with the time since it started.
final class MenuAgentView: NSView {
    private let avatar = NSImageView()
    let title = NSTextField(labelWithString: "")
    let detail = NSTextField(labelWithString: "")
    init(color: NSColor) {
        super.init(frame: NSRect(x: 0, y: 0, width: 300, height: 40))
        avatar.image = MenuAgentView.avatar(color)
        title.font = .systemFont(ofSize: NSFont.systemFontSize, weight: .medium)
        detail.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        detail.textColor = .secondaryLabelColor
        for label in [title, detail] { label.lineBreakMode = .byTruncatingTail; label.maximumNumberOfLines = 1 }
        let text = NSStackView(views: [title, detail]); text.orientation = .vertical; text.alignment = .leading; text.spacing = 0
        for view in [avatar, text] { view.translatesAutoresizingMaskIntoConstraints = false; addSubview(view) }
        NSLayoutConstraint.activate([
            avatar.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 14), avatar.centerYAnchor.constraint(equalTo: centerYAnchor),
            avatar.widthAnchor.constraint(equalToConstant: 26), avatar.heightAnchor.constraint(equalToConstant: 26),
            text.leadingAnchor.constraint(equalTo: avatar.trailingAnchor, constant: 9), text.centerYAnchor.constraint(equalTo: centerYAnchor),
            text.trailingAnchor.constraint(lessThanOrEqualTo: trailingAnchor, constant: -14),
            widthAnchor.constraint(greaterThanOrEqualToConstant: 300), heightAnchor.constraint(equalToConstant: 40),
        ])
    }
    required init?(coder: NSCoder) { nil }
    static func avatar(_ color: NSColor) -> NSImage {
        NSImage(size: NSSize(width: 26, height: 26), flipped: true) { rect in
            color.setFill()
            NSBezierPath(ovalIn: rect).fill()
            guard let context = NSGraphicsContext.current?.cgContext else { return true }
            context.addPath(PointerArt.dart.path(in: rect.insetBy(dx: 8.4, dy: 6.6).offsetBy(dx: 0.6, dy: 0), anchorTopLeft: false))
            context.setFillColor(NSColor.white.cgColor)
            context.fillPath()
            return true
        }
    }
}
