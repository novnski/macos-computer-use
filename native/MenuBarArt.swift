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

/// The 6C header: "Computer Use", the live state, and a switch that pauses and resumes. Its menu
/// item keeps the title "Pause computer use"/"Resume computer use" for Accessibility and tests.
final class MenuHeaderView: NSView {
    let title = NSTextField(labelWithString: "Computer Use")
    let status = NSTextField(labelWithString: "")
    let toggle = NSSwitch()
    var onToggle: (() -> Void)?
    init() {
        super.init(frame: NSRect(x: 0, y: 0, width: 300, height: 50))
        title.font = .systemFont(ofSize: NSFont.systemFontSize, weight: .bold)
        status.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        status.textColor = .secondaryLabelColor
        status.lineBreakMode = .byTruncatingTail
        toggle.controlSize = .small
        toggle.target = self
        toggle.action = #selector(switched)
        toggle.setAccessibilityLabel("Allow computer use")
        let text = NSStackView(views: [title, status]); text.orientation = .vertical; text.alignment = .leading; text.spacing = 1
        for view in [text, toggle] { view.translatesAutoresizingMaskIntoConstraints = false; addSubview(view) }
        NSLayoutConstraint.activate([
            text.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 14), text.centerYAnchor.constraint(equalTo: centerYAnchor),
            text.trailingAnchor.constraint(lessThanOrEqualTo: toggle.leadingAnchor, constant: -10),
            toggle.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -14), toggle.centerYAnchor.constraint(equalTo: centerYAnchor),
            widthAnchor.constraint(greaterThanOrEqualToConstant: 300), heightAnchor.constraint(equalToConstant: 50),
        ])
    }
    required init?(coder: NSCoder) { nil }
    @objc private func switched() { onToggle?() }
    func set(paused: Bool, status text: String) {
        toggle.state = paused ? .off : .on
        status.stringValue = text
    }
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

/// The permission chips along the bottom of the 6C menu; a click opens setup.
final class MenuPermissionView: NSView {
    private let stack = NSStackView()
    var onPress: (() -> Void)?
    init() {
        super.init(frame: NSRect(x: 0, y: 0, width: 300, height: 30))
        stack.orientation = .horizontal
        stack.spacing = 6
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 14), stack.centerYAnchor.constraint(equalTo: centerYAnchor),
            stack.trailingAnchor.constraint(lessThanOrEqualTo: trailingAnchor, constant: -14),
            heightAnchor.constraint(equalToConstant: 30),
        ])
    }
    required init?(coder: NSCoder) { nil }
    func set(_ chips: [(title: String, ok: Bool)]) {
        for view in stack.arrangedSubviews { stack.removeArrangedSubview(view); view.removeFromSuperview() }
        for chip in chips {
            let image = NSImageView(image: NSImage(systemSymbolName: chip.ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill", accessibilityDescription: nil) ?? NSImage())
            image.symbolConfiguration = .init(pointSize: 9.5, weight: .semibold)
            image.contentTintColor = chip.ok ? .systemGreen : .systemOrange
            let label = NSTextField(labelWithString: chip.title)
            label.font = .systemFont(ofSize: 10.5, weight: .medium)
            let pill = NSStackView(views: [image, label]); pill.spacing = 3
            pill.edgeInsets = NSEdgeInsets(top: 2, left: 6, bottom: 2, right: 7)
            pill.wantsLayer = true
            pill.layer?.cornerRadius = 9
            pill.layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(0.07).cgColor
            stack.addArrangedSubview(pill)
        }
        // The menu widens to fit every chip rather than truncating one.
        let width = max(300, ceil(stack.fittingSize.width) + 28)
        if frame.width != width { setFrameSize(NSSize(width: width, height: frame.height)) }
    }
    override func mouseUp(with event: NSEvent) {
        enclosingMenuItem?.menu?.cancelTracking()
        onPress?()
    }
    override func accessibilityPerformPress() -> Bool { onPress?(); return true }
}
