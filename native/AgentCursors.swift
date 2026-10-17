import AppKit
import QuartzCore

/// Per-session agent cursors (docs/features/activity.md). Each session draws its own click-through
/// panel with its own color and the client's name, ordered only above its own target window, and
/// idles with a "thinking" motion between actions. Reduce Motion removes glides, idle motion and
/// fades.
///
/// Nothing here delays input: an action only enqueues its cursor update, which runs on the main
/// queue after the reply. The thinking motion is a Core Animation layer animation (no main-thread
/// timer), and coverage and idle checks run on a background timer that exists only while a cursor
/// is shown and reaches the main thread only when something changed.

final class CursorPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

/// The 5B agent cursor (docs/features/interface.md): a dart tinted with the session colour, a
/// white rim and dark hairline that read on any background, and the client's name in a glass capsule
/// (a material on macOS 14/15). Drawing is static; thinking, press and ripple are layer animations.
final class CursorDrawing: NSView {
    var pressed = false { didSet { if pressed != oldValue { needsDisplay = true; if pressed { ripple() } } } }
    /// An action of this session is in flight.
    var busy = false { didSet { if busy != oldValue { needsDisplay = true; updateMotion() } } }
    /// The session's task is active between actions.
    var thinking = false { didSet { if thinking != oldValue { needsDisplay = true; updateMotion() } } }
    /// False under Reduce Motion: no bob, breathing or ripple; a static ring.
    var animated = true { didSet { if animated != oldValue { updateMotion() } } }
    var ripples = true
    var color: NSColor = .white { didSet { if color != oldValue { needsDisplay = true; labelView.dot.layer?.backgroundColor = color.cgColor } } }
    var label = "" { didSet { if label != oldValue { labelView.text.stringValue = label; labelView.isHidden = label.isEmpty; layoutLabel() } } }
    /// 0.75…1.75 (Settings > Appearance > Size).
    var scale: CGFloat = 1 { didSet { if scale != oldValue { needsDisplay = true; layoutLabel() } } }
    static let labelFont = NSFont.systemFont(ofSize: 11, weight: .semibold)
    /// The hotspot (the dart's tip) inside the view, y-down.
    static let tip = CGPoint(x: 9, y: 7)
    private let labelView = CursorLabelView()

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        labelView.isHidden = true
        addSubview(labelView)
    }
    required init?(coder: NSCoder) { nil }
    override var isFlipped: Bool { true }

    private var dartHeight: CGFloat { 24 * scale }
    private var dartRect: CGRect {
        let d = dartHeight
        let size = CGSize(width: d * 0.72, height: d)
        let vertex = PointerArt.dart.point(PointerArt.dart.points[0], in: CGRect(origin: .zero, size: size))
        return CGRect(origin: CGPoint(x: CursorDrawing.tip.x - vertex.x, y: CursorDrawing.tip.y - vertex.y), size: size)
    }
    private var labelOrigin: CGPoint { CGPoint(x: CursorDrawing.tip.x + dartHeight * 0.62, y: CursorDrawing.tip.y + dartHeight * 0.8) }
    /// The panel size for a label at a scale.
    static func size(for label: String, scale: CGFloat) -> NSSize {
        let d = 24 * scale
        let dart = NSSize(width: tip.x + d * 0.8 + 8, height: tip.y + d + 8)
        guard !label.isEmpty else { return NSSize(width: max(54, dart.width), height: max(54, dart.height)) }
        let text = ceil((label as NSString).size(withAttributes: [.font: labelFont]).width)
        return NSSize(width: max(54, tip.x + d * 0.62 + text + 30), height: max(54, tip.y + d * 0.8 + 21 + 6))
    }
    static func width(for label: String) -> CGFloat { size(for: label, scale: 1).width }
    private func layoutLabel() {
        let text = ceil((label as NSString).size(withAttributes: [.font: CursorDrawing.labelFont]).width)
        labelView.frame = NSRect(origin: labelOrigin, size: NSSize(width: text + 28, height: 21))
        labelView.needsLayout = true
    }

    /// The thinking motion: the render server breathes and bobs the layer; the main thread only
    /// adds or removes the animations when the state changes.
    var moving: Bool { layer?.animation(forKey: "thinking.bob") != nil }
    func updateMotion() {
        guard let layer = layer else { return }
        let wanted = thinking && animated && window?.isVisible == true
        guard wanted != moving else { return }
        if wanted {
            let bob = CABasicAnimation(keyPath: "transform.translation.y")
            bob.fromValue = 0; bob.toValue = 1.5
            let breathe = CABasicAnimation(keyPath: "opacity")
            breathe.fromValue = 1; breathe.toValue = 0.78
            for animation in [bob, breathe] {
                animation.duration = 0.8
                animation.autoreverses = true
                animation.repeatCount = .infinity
                animation.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            }
            layer.add(bob, forKey: "thinking.bob")
            layer.add(breathe, forKey: "thinking.breathe")
        } else {
            layer.removeAnimation(forKey: "thinking.bob")
            layer.removeAnimation(forKey: "thinking.breathe")
        }
    }
    /// One ring from the tip on press, removed by Core Animation when it ends.
    private func ripple() {
        guard ripples, animated, let layer = layer else { return }
        let ring = CAShapeLayer()
        let radius = dartHeight * 0.9
        ring.frame = CGRect(x: CursorDrawing.tip.x - radius, y: CursorDrawing.tip.y - radius, width: radius * 2, height: radius * 2)
        ring.path = CGPath(ellipseIn: CGRect(origin: .zero, size: ring.frame.size), transform: nil)
        ring.fillColor = nil
        ring.strokeColor = color.cgColor
        ring.lineWidth = 2
        ring.opacity = 0
        layer.addSublayer(ring)
        CATransaction.begin()
        CATransaction.setCompletionBlock { ring.removeFromSuperlayer() }
        let scale = CABasicAnimation(keyPath: "transform.scale")
        scale.fromValue = 0.25; scale.toValue = 1
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 0.85; fade.toValue = 0
        let group = CAAnimationGroup()
        group.animations = [scale, fade]
        group.duration = 0.38
        group.timingFunction = CAMediaTimingFunction(name: .easeOut)
        ring.add(group, forKey: "ripple")
        CATransaction.commit()
    }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.clear.setFill()
        dirtyRect.fill(using: .copy)
        guard let context = NSGraphicsContext.current?.cgContext else { return }
        let tip = CursorDrawing.tip
        if busy || thinking {
            // Acting: a stronger ring. Thinking: a lighter one (the layer animation breathes it).
            let r = dartHeight * 0.55
            color.withAlphaComponent(busy ? 0.55 : 0.45).setStroke()
            let halo = NSBezierPath(ovalIn: NSRect(x: tip.x - r + 2, y: tip.y - r + 2, width: r * 2, height: r * 2))
            halo.lineWidth = 2
            halo.stroke()
        }
        context.saveGState()
        if pressed {
            context.translateBy(x: tip.x, y: tip.y)
            context.scaleBy(x: 0.86, y: 0.86)
            context.translateBy(x: -tip.x, y: -tip.y)
        }
        let path = PointerArt.dart.path(in: dartRect)
        let fill = pressed ? (color.blended(withFraction: 0.25, of: .black) ?? color) : color
        // Tinted body with a coloured glow and a soft drop shadow.
        context.saveGState()
        context.setShadow(offset: CGSize(width: 0, height: -2), blur: 5, color: color.withAlphaComponent(0.45).cgColor)
        context.addPath(path)
        context.setFillColor(fill.cgColor)
        context.fillPath()
        context.restoreGState()
        context.saveGState()
        context.addPath(path)
        context.clip()
        let light = (fill.blended(withFraction: 0.35, of: .white) ?? fill).withAlphaComponent(0.95)
        if let gradient = CGGradient(colorsSpace: CGColorSpace(name: CGColorSpace.sRGB), colors: [light.cgColor, fill.cgColor] as CFArray, locations: [0, 1]) {
            let box = path.boundingBox
            context.drawLinearGradient(gradient, start: CGPoint(x: box.minX, y: box.minY), end: CGPoint(x: box.maxX, y: box.maxY), options: [])
        }
        context.restoreGState()
        // A white rim and a dark hairline keep any session colour readable on any background.
        context.addPath(path)
        context.setStrokeColor(NSColor.white.withAlphaComponent(0.96).cgColor)
        context.setLineWidth(2.2)
        context.setLineJoin(.round)
        context.strokePath()
        context.addPath(path.copy(strokingWithWidth: 2.2, lineCap: .round, lineJoin: .round, miterLimit: 4))
        context.setStrokeColor(NSColor.black.withAlphaComponent(0.55).cgColor)
        context.setLineWidth(0.6)
        context.strokePath()
        context.restoreGState()
    }
    static func textColor(on color: NSColor) -> NSColor { InterfacePalette.readableText(on: color) }
}

/// The name capsule: real Liquid Glass on macOS 26+, a material on 14/15, with the session's dot.
/// Laid out by hand (no constraints): it changes only when the label does.
final class CursorLabelView: NSView {
    let text = NSTextField(labelWithString: "")
    let dot = NSView()
    private let background: NSView
    private let content = NSView()
    override init(frame: NSRect) {
        if #available(macOS 26.0, *) {
            let glass = NSGlassEffectView()
            glass.cornerRadius = 10.5
            background = glass
        } else {
            let material = NSVisualEffectView()
            material.material = .popover
            material.state = .active
            material.blendingMode = .behindWindow
            material.wantsLayer = true
            material.layer?.cornerRadius = 10.5
            material.layer?.masksToBounds = true
            background = material
        }
        super.init(frame: frame)
        text.font = CursorDrawing.labelFont
        text.textColor = .labelColor
        text.lineBreakMode = .byTruncatingTail
        dot.wantsLayer = true
        dot.layer?.cornerRadius = 3.5
        content.addSubview(dot)
        content.addSubview(text)
        if #available(macOS 26.0, *), let glass = background as? NSGlassEffectView { glass.contentView = content } else { background.addSubview(content) }
        addSubview(background)
        setAccessibilityElement(false)
    }
    required init?(coder: NSCoder) { nil }
    override func layout() {
        super.layout()
        background.frame = bounds
        content.frame = bounds
        dot.frame = NSRect(x: 8, y: (bounds.height - 7) / 2, width: 7, height: 7)
        text.sizeToFit()
        text.frame = NSRect(x: 20, y: (bounds.height - text.frame.height) / 2, width: min(text.frame.width, bounds.width - 26), height: text.frame.height)
    }
}

final class AgentCursor {
    let session: String
    let panel = CursorPanel(contentRect: NSRect(x: 0, y: 0, width: 54, height: 54), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    let drawing = CursorDrawing(frame: NSRect(x: 0, y: 0, width: 54, height: 54))
    var position: CGPoint?
    var targetWindow: Int?
    var targetPid: pid_t?
    var lastAction = Date()
    var covered = false
    var idleHidden = false
    /// "glide" (animated after the action) or "jump" (Reduce Motion, first appearance).
    var lastMove = "none"
    /// The soft shadow around the target window (created on first use).
    lazy var shadow = WindowShadow()
    /// Bounds seen while the target moves: the shadow returns once they hold still.
    var shadowPending: CGRect?
    let colorIndex: Int
    let colorSource: String
    init(session: String, colorIndex: Int, color: NSColor, colorSource: String) {
        self.session = session; self.colorIndex = colorIndex; self.colorSource = colorSource
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.ignoresMouseEvents = true
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        panel.contentView = drawing
        panel.level = .normal
        panel.title = "macOS Computer Use cursor"
        panel.setAccessibilityElement(false)
        drawing.color = color
    }
    var shown: Bool { panel.isVisible }
    func setLabel(_ label: String) { layout(label: label, scale: drawing.scale) }
    /// Resizes the panel for a label and scale, keeping the hotspot where it is.
    func layout(label: String, scale: CGFloat) {
        guard drawing.label != label || drawing.scale != scale || panel.frame.size != CursorDrawing.size(for: label, scale: scale) else { return }
        let size = CursorDrawing.size(for: label, scale: scale)
        let old = panel.frame
        drawing.label = label
        drawing.scale = scale
        // The tip sits at a fixed offset from the top-left: keep the top edge where it was.
        panel.setFrame(NSRect(x: old.minX, y: old.maxY - size.height, width: size.width, height: size.height), display: false)
        drawing.frame = NSRect(origin: .zero, size: size)
    }
}

final class AgentCursors {
    private(set) var cursors: [String: AgentCursor] = [:]
    private var primary: (color: NSColor, source: String)?
    /// A cursor idle this long between actions fades out until the session acts again.
    static let idleLimit: TimeInterval = 30
    // Background monitor: what it needs about each shown cursor, under a lock.
    private struct Watch { let session: String; let panel: Int; let target: Int; let point: CGPoint; let lastAction: Date; let covered: Bool
                           let shadowPanel: Int?; let shadowBounds: CGRect?; let shadowPending: CGRect? }
    private let watchLock = NSLock()
    private var watches: [String: Watch] = [:]
    private let monitorQueue = DispatchQueue(label: "dev.novnski.macos-computer-use.cursors", qos: .utility)
    private var monitor: DispatchSourceTimer?
    private var monitorInterval: Double = 0
    private var pendingState: (busy: Set<String>, active: Set<String>)?
    /// The sessions with an action in flight and with an active task (Feedback sets this), read when
    /// a cursor is placed after the reply: a cursor created then has missed every refresh.
    var state: () -> (busy: Set<String>, active: Set<String>) = { ([], []) }

    init() {
        // The wallpaper's location is read here (AppKit, main thread); decoding it happens off the main
        // thread, and only for system wallpaper files.
        let wallpaper = NSScreen.main.flatMap { NSWorkspace.shared.desktopImageURL(for: $0) }
        DispatchQueue.global(qos: .utility).async {
            let color = wallpaper.flatMap(AgentCursors.wallpaperColor)
            DispatchQueue.main.async { if let color = color { self.primary = (color, "wallpaper") } }
        }
        NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil, queue: .main) { [weak self] _ in
            self?.applyMotion()
        }
    }
    var reduceMotion: Bool { ActivityLaunch.reduceMotionOverride || NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }
    var reduceMotionSource: String { ActivityLaunch.reduceMotionOverride ? "test_override" : "system" }
    /// The measurement mode keeps the plain cursor: no label, no thinking motion, no monitor.
    private var plain: Bool { ActivityLaunch.activityOff }

    // MARK: Colors

    private static let palette: [NSColor] = [.systemBlue, .systemPink, .systemGreen, .systemOrange, .systemPurple, .systemTeal, .systemRed, .systemYellow, .systemIndigo, .systemBrown]
    private var primaryColor: (NSColor, String) { primary ?? (NSColor.controlAccentColor.usingColorSpace(.sRGB) ?? .systemBlue, "accent") }
    /// Palette colors far enough from the first session's color to tell the cursors apart.
    private var distinctPalette: [NSColor] {
        guard let first = primaryColor.0.usingColorSpace(.sRGB) else { return AgentCursors.palette }
        let distinct = AgentCursors.palette.filter { color in
            guard let other = color.usingColorSpace(.sRGB) else { return true }
            let distance = pow(first.redComponent - other.redComponent, 2) + pow(first.greenComponent - other.greenComponent, 2) + pow(first.blueComponent - other.blueComponent, 2)
            return distance > 0.12
        }
        return distinct.isEmpty ? AgentCursors.palette : distinct
    }
    /// Index 0 is the first session's color (wallpaper-derived, else the user's accent color); the
    /// others come from the palette. Each live cursor holds a distinct index.
    private func color(_ index: Int) -> (NSColor, String) {
        switch UserSettings.shared.values.cursorColor {
        case "accent":
            if index == 0 { return (NSColor.controlAccentColor.usingColorSpace(.sRGB) ?? .systemBlue, "accent") }
        case "palette":
            return (AgentCursors.palette[index % AgentCursors.palette.count], "palette")
        default:
            if index == 0 { return primaryColor }
        }
        let palette = distinctPalette
        return (palette[(index - 1) % palette.count], "palette")
    }
    static func wallpaperColor(_ url: URL) -> NSColor? {
        // Only system wallpapers (built in or downloaded by macOS): a picture in the user's folders
        // could raise a Files and Folders prompt.
        let downloaded = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/com.apple.mobileAssetDesktop/").path
        guard url.path.hasPrefix("/System/") || url.path.hasPrefix("/Library/") || url.path.hasPrefix(downloaded),
              let source = CGImageSourceCreateWithURL(url as CFURL, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceThumbnailMaxPixelSize: 64] as CFDictionary) else { return nil }
        var pixel = [UInt8](repeating: 0, count: 4)
        guard let context = CGContext(data: &pixel, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        context.interpolationQuality = .medium
        context.draw(image, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        let average = NSColor(srgbRed: CGFloat(pixel[0]) / 255, green: CGFloat(pixel[1]) / 255, blue: CGFloat(pixel[2]) / 255, alpha: 1)
        // A grey wallpaper has no usable hue.
        guard average.saturationComponent > 0.12 else { return nil }
        return NSColor(hue: average.hueComponent, saturation: max(0.6, average.saturationComponent), brightness: 0.85, alpha: 1)
    }

    // MARK: Lifecycle

    func cursor(_ session: String) -> AgentCursor {
        if let cursor = cursors[session] { return cursor }
        let used = Set(cursors.values.map(\.colorIndex))
        let index = (0...).first { !used.contains($0) } ?? 0
        let (color, source) = color(index)
        let cursor = AgentCursor(session: session, colorIndex: index, color: color, colorSource: source)
        cursor.drawing.animated = !reduceMotion && !plain
        cursor.drawing.ripples = UserSettings.shared.values.clickRipples
        cursors[session] = cursor
        return cursor
    }
    /// The action thread checks Stop and pause, then returns; the cursor moves after the reply.
    func move(session: String, label: String, to point: CGPoint, above windowId: Int?, pid: pid_t?, pressed: Bool, check: () throws -> Void) throws {
        try check()
        DispatchQueue.main.async { self.place(session: session, label: label, at: point, above: windowId, pid: pid, pressed: pressed) }
    }
    private func origin(_ point: CGPoint, height: CGFloat) -> CGPoint {
        let top = NSScreen.screens.first?.frame.maxY ?? 0
        return CGPoint(x: point.x - CursorDrawing.tip.x, y: top - point.y - (height - CursorDrawing.tip.y))
    }
    /// A window's bounds from metadata only (top-left origin). Safe off the main thread.
    static func bounds(of window: Int) -> CGRect? {
        let rows = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(window)) as? [[String: Any]]
        return (rows?.first?[kCGWindowBounds as String] as? [String: Any]).flatMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) }
    }
    private func place(session: String, label: String, at point: CGPoint, above windowId: Int?, pid: pid_t?, pressed: Bool) {
        let cursor = self.cursor(session)
        let settings = UserSettings.shared.values
        cursor.layout(label: plain ? "" : label, scale: plain ? 1 : CGFloat(settings.cursorScale))
        cursor.drawing.ripples = settings.clickRipples
        cursor.lastAction = Date()
        cursor.idleHidden = false
        // The panel joins every Space, so it is drawn only above a target window the user can see
        // right now. A target on another Space (for example behind the user's full-screen video) or
        // without a known window gets no cursor instead of one drawn over whatever the user watches.
        guard let windowId = windowId, Feedback.isOnScreen(windowId) else {
            hide(cursor)
            cursor.position = point
            cursor.targetWindow = nil
            return
        }
        cursor.targetWindow = windowId
        cursor.targetPid = pid
        cursor.drawing.pressed = pressed
        let wasShown = cursor.shown
        // Ordered directly above the target, a window covering the target also covers the cursor.
        cursor.panel.alphaValue = 1
        cursor.covered = false
        cursor.panel.order(.above, relativeTo: windowId)
        let destination = NSRect(origin: origin(point, height: cursor.panel.frame.height), size: cursor.panel.frame.size)
        if reduceMotion || !wasShown || plain {
            cursor.panel.setFrame(destination, display: true)
            cursor.lastMove = "jump"
        } else {
            NSAnimationContext.runAnimationGroup { context in
                context.duration = 0.14
                context.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                cursor.panel.animator().setFrame(destination, display: true)
            }
            cursor.lastMove = "glide"
        }
        cursor.position = point
        let (busy, active) = state()
        cursor.drawing.busy = busy.contains(session)
        cursor.drawing.thinking = !plain && settings.cursorThinking && !busy.contains(session) && active.contains(session)
        cursor.drawing.updateMotion()
        placeShadow(cursor, settings: settings)
        watch(cursor)
    }
    /// The shadow sits directly below the target window, so whatever covers the window covers it.
    private func placeShadow(_ cursor: AgentCursor, settings: UserSettings.Values) {
        guard !plain, settings.windowShadow, let target = cursor.targetWindow else {
            cursor.shadow.hide()
            cursor.shadowPending = nil
            return
        }
        // Already shown for this window, or waiting for it to hold still: the monitor follows it, so
        // the next action reads no window metadata here.
        if cursor.shadow.target == target, cursor.shadow.visible || cursor.shadowPending != nil { return }
        guard let bounds = AgentCursors.bounds(of: target) else { cursor.shadow.hide(); return }
        cursor.shadowPending = nil
        cursor.shadow.show(below: target, bounds: bounds, color: cursor.drawing.color, animated: !reduceMotion)
    }
    func press(session: String, check: () throws -> Void) throws {
        try check()
        DispatchQueue.main.async {
            guard let cursor = self.cursors[session] else { return }
            cursor.drawing.pressed = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { cursor.drawing.pressed = false }
        }
    }
    /// Acting while a frame of the session is in flight, thinking between actions of an active task.
    /// Called on every feedback change: it only records the state and applies it after the reply.
    func refresh(busy: Set<String>, active: Set<String>) {
        guard !cursors.isEmpty else { return }
        let scheduled = pendingState != nil
        pendingState = (busy, active)
        guard !scheduled else { return }
        DispatchQueue.main.async {
            guard let (busy, active) = self.pendingState else { return }
            self.pendingState = nil
            for (session, cursor) in self.cursors {
                cursor.drawing.busy = busy.contains(session)
                cursor.drawing.thinking = !self.plain && UserSettings.shared.values.cursorThinking && !busy.contains(session) && active.contains(session)
                if busy.contains(session) { cursor.lastAction = Date() }
                self.watch(cursor)
            }
        }
    }
    func hide(_ cursor: AgentCursor) {
        cursor.panel.orderOut(nil)
        cursor.shadow.hide()
        cursor.shadowPending = nil
        cursor.covered = false
        cursor.drawing.updateMotion()
        watch(cursor)
    }
    func hideAll() { for cursor in cursors.values { hide(cursor) } }
    func hide(session: String) { cursors[session].map(hide) }
    func hide(pids: Set<pid_t>) { for cursor in cursors.values where cursor.targetPid.map(pids.contains) == true { hide(cursor) } }
    /// The session's task ended: its cursor goes away and its color is free again.
    func remove(session: String) {
        guard let cursor = cursors.removeValue(forKey: session) else { return }
        hide(cursor)
        cursor.panel.close()
        cursor.shadow.close()
        watchLock.lock(); watches.removeValue(forKey: session); watchLock.unlock()
    }
    func target(session: String, pid: pid_t) -> Int? {
        guard let cursor = cursors[session], cursor.targetPid == pid, cursor.shown else { return nil }
        return cursor.targetWindow
    }

    // MARK: Background coverage and idle checks

    private func applyMotion() {
        let animated = !reduceMotion && !plain
        for cursor in cursors.values { cursor.drawing.animated = animated }
    }
    /// Keeps the monitor's copy of a cursor current (main thread) and runs the monitor only while a
    /// cursor is shown.
    private func watch(_ cursor: AgentCursor) {
        watchLock.lock()
        if !plain, cursor.shown, let target = cursor.targetWindow, let point = cursor.position {
            let shadowed = cursor.shadow.visible || cursor.shadowPending != nil
            watches[cursor.session] = Watch(session: cursor.session, panel: cursor.panel.windowNumber, target: target, point: point, lastAction: cursor.lastAction, covered: cursor.covered,
                                            shadowPanel: shadowed ? cursor.shadow.panel.windowNumber : nil, shadowBounds: cursor.shadow.shownBounds, shadowPending: cursor.shadowPending)
        } else {
            watches.removeValue(forKey: cursor.session)
        }
        let needed = !watches.isEmpty
        // A shown shadow follows its window at 4 Hz; cursors alone are checked at 2 Hz.
        let interval = watches.values.contains { $0.shadowPanel != nil } ? 0.25 : 0.5
        watchLock.unlock()
        if needed, monitor == nil || monitorInterval != interval {
            monitor?.cancel()
            let timer = DispatchSource.makeTimerSource(queue: monitorQueue)
            timer.schedule(deadline: .now() + interval, repeating: interval, leeway: .milliseconds(50))
            timer.setEventHandler { [weak self] in self?.check() }
            timer.resume()
            monitor = timer
            monitorInterval = interval
        } else if !needed, let timer = monitor {
            timer.cancel()
            monitor = nil
        }
    }
    /// Window metadata only (no capture): a normal-level window of another process above the
    /// target window at the cursor's tip covers it. Safe off the main thread.
    static func covering(_ target: Int, at point: CGPoint) -> Int? {
        covering(above: CGWindowListCopyWindowInfo([.optionOnScreenAboveWindow, .excludeDesktopElements], CGWindowID(target)) as? [[String: Any]] ?? [], at: point)
    }
    /// The same over rows already read, front to back (the windows above the target).
    static func covering<Rows: Collection>(above: Rows, at point: CGPoint) -> Int? where Rows.Element == [String: Any] {
        for row in above {
            guard (row[kCGWindowLayer as String] as? Int) == 0, (row[kCGWindowOwnerPID as String] as? Int) != Int(getpid()),
                  (row[kCGWindowAlpha as String] as? Double ?? 1) > 0.01,
                  let bounds = (row[kCGWindowBounds as String] as? [String: Any]).flatMap({ CGRect(dictionaryRepresentation: $0 as CFDictionary) }),
                  bounds.contains(point) else { continue }
            return row[kCGWindowNumber as String] as? Int
        }
        return nil
    }
    private enum Change { case hide(idle: Bool), cover(Bool), reorder, shadowMoved(CGRect), shadowReorder }
    /// Runs on the monitor queue every 0.5 s while a cursor is shown (0.25 s while a shadow is).
    /// One window-list read per tick serves every cursor: the window server answers one request.
    private func check() {
        watchLock.lock()
        let current = Array(watches.values)
        watchLock.unlock()
        guard !current.isEmpty else { return }
        var changes: [(String, Int, Change)] = []
        let now = Date()
        let live = current.filter { now.timeIntervalSince($0.lastAction) <= AgentCursors.idleLimit }
        for watch in current where now.timeIntervalSince(watch.lastAction) > AgentCursors.idleLimit { changes.append((watch.session, watch.target, .hide(idle: true))) }
        // Front to back, on screen, without desktop elements.
        let rows = live.isEmpty ? [] : CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        let numbers = rows.map { $0[kCGWindowNumber as String] as? Int ?? 0 }
        for watch in live {
            guard let index = numbers.firstIndex(of: watch.target) else { changes.append((watch.session, watch.target, .hide(idle: false))); continue }
            let above = rows[..<index]
            if !numbers[..<index].contains(watch.panel) { changes.append((watch.session, watch.target, .reorder)) }
            let covered = AgentCursors.covering(above: above, at: watch.point) != nil
            if covered != watch.covered { changes.append((watch.session, watch.target, .cover(covered))) }
            if let shadow = watch.shadowPanel,
               let bounds = (rows[index][kCGWindowBounds as String] as? [String: Any]).flatMap({ CGRect(dictionaryRepresentation: $0 as CFDictionary) }) {
                if bounds != watch.shadowBounds || watch.shadowPending != nil {
                    changes.append((watch.session, watch.target, .shadowMoved(bounds)))
                } else if index + 1 >= numbers.count || numbers[index + 1] != shadow {
                    changes.append((watch.session, watch.target, .shadowReorder))
                }
            }
        }
        guard !changes.isEmpty else { return }
        DispatchQueue.main.async { self.apply(changes) }
    }
    private func apply(_ changes: [(String, Int, Change)]) {
        for (session, target, change) in changes {
            // The cursor may have moved on since the check: only act on the same target.
            guard let cursor = cursors[session], cursor.targetWindow == target, cursor.shown else { continue }
            switch change {
            case .hide(let idle):
                hide(cursor)
                cursor.idleHidden = idle
            case .reorder:
                // The user raised the target above the cursor: order the cursor back above it.
                cursor.panel.order(.above, relativeTo: target)
            case .shadowReorder:
                if cursor.shadow.visible { cursor.shadow.panel.order(.below, relativeTo: target) }
            case .shadowMoved(let bounds):
                // Moving or resizing: hide at once, return at the new frame once it holds still.
                if cursor.shadowPending == bounds {
                    cursor.shadowPending = nil
                    if UserSettings.shared.values.windowShadow { cursor.shadow.show(below: target, bounds: bounds, color: cursor.drawing.color, animated: !reduceMotion) }
                } else {
                    cursor.shadow.hide()
                    cursor.shadowPending = bounds
                }
                watch(cursor)
            case .cover(let covered):
                cursor.covered = covered
                let alpha: CGFloat = covered ? 0 : 1
                if reduceMotion { cursor.panel.alphaValue = alpha }
                else { NSAnimationContext.runAnimationGroup { $0.duration = 0.18; cursor.panel.animator().alphaValue = alpha } }
                watch(cursor)
            }
        }
    }

    // MARK: State

    static func hex(_ color: NSColor) -> String {
        guard let rgb = color.usingColorSpace(.sRGB) else { return "#000000" }
        return String(format: "#%02X%02X%02X", Int(round(rgb.redComponent * 255)), Int(round(rgb.greenComponent * 255)), Int(round(rgb.blueComponent * 255)))
    }
    func json() -> [[String: Any]] {
        cursors.values.sorted { $0.colorIndex < $1.colorIndex }.map { cursor in
            let motion = cursor.drawing.busy ? "acting" : cursor.drawing.thinking ? (cursor.drawing.moving ? "thinking" : "thinking_static") : "still"
            var row: [String: Any] = ["session": cursor.session, "label": cursor.drawing.label, "color": AgentCursors.hex(cursor.drawing.color), "colorSource": cursor.colorSource,
                                      "windowId": cursor.panel.windowNumber, "visible": cursor.shown, "alpha": Double(cursor.panel.alphaValue), "covered": cursor.covered,
                                      "idleHidden": cursor.idleHidden, "motion": motion, "lastMove": cursor.lastMove, "width": Double(cursor.panel.frame.width),
                                      "monitorRunning": monitor != nil]
            if let target = cursor.targetWindow { row["targetWindowId"] = target }
            if let pid = cursor.targetPid { row["targetPid"] = Int(pid) }
            row["scale"] = Double(cursor.drawing.scale)
            row["shadow"] = cursor.shadow.json()
            return row
        }
    }
}
