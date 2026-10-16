import AppKit

/// Per-session agent cursors (docs/features/activity.md). Each session draws its own click-through
/// panel with its own color and the client's name, ordered only above its own target window, and
/// idles with a "thinking" motion between actions. Reduce Motion removes path animation, idle
/// motion and fades.

final class CursorPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

final class CursorDrawing: NSView {
    var pressed = false { didSet { needsDisplay = true } }
    /// An action of this session is in flight.
    var busy = false { didSet { needsDisplay = true } }
    /// The session's task is active between actions.
    var thinking = false { didSet { needsDisplay = true } }
    /// False under Reduce Motion: no bob, a static ring.
    var animated = true { didSet { needsDisplay = true } }
    var phase: CGFloat = 0 { didSet { if thinking && animated { needsDisplay = true } } }
    var color: NSColor = .white { didSet { needsDisplay = true } }
    var label = "" { didSet { needsDisplay = true } }
    static let labelFont = NSFont.systemFont(ofSize: 11, weight: .semibold)
    static func width(for label: String) -> CGFloat {
        label.isEmpty ? 54 : max(54, 30 + ceil((label as NSString).size(withAttributes: [.font: labelFont]).width) + 18)
    }
    override var isFlipped: Bool { true }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.clear.setFill()
        dirtyRect.fill(using: .copy)
        let bob = thinking && animated ? sin(phase * 2 * .pi) * 1.5 : 0
        if busy || thinking {
            // Acting: a steady ring. Thinking: a ring that breathes (static under Reduce Motion).
            let pulse = thinking && animated ? 0.3 + 0.25 * (1 + sin(phase * 2 * .pi)) / 2 : 0.45
            color.withAlphaComponent(busy ? 0.55 : pulse).setStroke()
            let halo = NSBezierPath(ovalIn: NSRect(x: 2, y: bob, width: 24, height: 24))
            halo.lineWidth = 2
            halo.stroke()
        }
        NSGraphicsContext.saveGraphicsState()
        let shadow = NSShadow()
        shadow.shadowColor = .black.withAlphaComponent(0.35)
        shadow.shadowBlurRadius = 4
        shadow.shadowOffset = NSSize(width: 0, height: 2)
        shadow.set()
        let path = NSBezierPath()
        let scale: CGFloat = pressed ? 0.86 : 1
        // Normalized geometry recovered from AgentCursor.path, with provenance
        // recorded in docs/REVERSE-ENGINEERING.md. Runtime is independent.
        func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: 9 + x * 31 * scale, y: 7 + bob + y * 31 * scale) }
        path.move(to: p(0.00599, 0.15864))
        path.curve(to: p(0.15158, 0.00627), controlPoint1: p(-0.02364, 0.06456), controlPoint2: p(0.06169, -0.02474))
        path.line(to: p(0.87634, 0.25652))
        path.curve(to: p(0.88794, 0.48095), controlPoint1: p(0.97594, 0.29096), controlPoint2: p(0.9834, 0.43547))
        path.line(to: p(0.59343, 0.62108))
        path.line(to: p(0.45955, 0.92925))
        path.curve(to: p(0.2451, 0.91717), controlPoint1: p(0.41611, 1.02925), controlPoint2: p(0.27801, 1.02146))
        path.line(to: p(0.00599, 0.15864))
        path.close()
        (pressed ? color.blended(withFraction: 0.3, of: .black) ?? color : color).setFill()
        path.fill()
        NSGraphicsContext.restoreGraphicsState()
        // A white inner line and a dark outline keep any session color readable on any background.
        NSColor.white.withAlphaComponent(0.95).setStroke()
        path.lineWidth = 2.6
        path.lineJoinStyle = .round
        path.stroke()
        NSColor.black.withAlphaComponent(0.8).setStroke()
        path.lineWidth = 0.9
        path.stroke()
        guard !label.isEmpty else { return }
        let attributes: [NSAttributedString.Key: Any] = [.font: CursorDrawing.labelFont, .foregroundColor: CursorDrawing.textColor(on: color)]
        let size = (label as NSString).size(withAttributes: attributes)
        let pill = NSRect(x: 30, y: 30 + bob, width: ceil(size.width) + 14, height: 18)
        color.setFill()
        NSBezierPath(roundedRect: pill, xRadius: 9, yRadius: 9).fill()
        NSColor.white.withAlphaComponent(0.9).setStroke()
        let edge = NSBezierPath(roundedRect: pill.insetBy(dx: 0.5, dy: 0.5), xRadius: 8.5, yRadius: 8.5)
        edge.lineWidth = 1
        edge.stroke()
        (label as NSString).draw(at: CGPoint(x: pill.minX + 7, y: pill.minY + (pill.height - size.height) / 2), withAttributes: attributes)
    }
    static func textColor(on color: NSColor) -> NSColor {
        guard let rgb = color.usingColorSpace(.sRGB) else { return .white }
        let luminance = 0.2126 * rgb.redComponent + 0.7152 * rgb.greenComponent + 0.0722 * rgb.blueComponent
        return luminance > 0.6 ? .black : .white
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
    var lastMoveSteps = 0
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
    func setLabel(_ label: String) {
        guard drawing.label != label else { return }
        drawing.label = label
        let width = CursorDrawing.width(for: label)
        var frame = panel.frame
        frame.size.width = width
        panel.setFrame(frame, display: false)
        drawing.frame = NSRect(x: 0, y: 0, width: width, height: 54)
    }
}

final class AgentCursors {
    private(set) var cursors: [String: AgentCursor] = [:]
    private var timer: Timer?
    private var lastCheck = Date.distantPast
    private var primary: (color: NSColor, source: String)?
    /// A cursor idle this long between actions fades out until the session acts again.
    static let idleLimit: TimeInterval = 30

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

    // MARK: Colors

    private static let palette: [NSColor] = [.systemBlue, .systemPink, .systemGreen, .systemOrange, .systemPurple, .systemTeal, .systemRed, .systemYellow, .systemIndigo, .systemBrown]
    /// Index 0 is the first session's color (wallpaper-derived, else the user's accent color); the
    /// others come from the palette. Each live cursor holds a distinct index.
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
    private func color(_ index: Int) -> (NSColor, String) {
        if index == 0 { return primaryColor }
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
        cursor.drawing.animated = !reduceMotion
        cursors[session] = cursor
        return cursor
    }
    func move(session: String, label: String, to point: CGPoint, above windowId: Int?, pid: pid_t?, pressed: Bool, check: () throws -> Void) throws {
        let cursor = self.cursor(session)
        cursor.setLabel(label)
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
        let start = cursor.position ?? point
        let top = NSScreen.screens.first?.frame.maxY ?? 0
        cursor.drawing.pressed = pressed
        // Ordered directly above the target, a window covering the target also covers the cursor.
        cursor.panel.alphaValue = 1
        cursor.panel.order(.above, relativeTo: windowId)
        let steps = reduceMotion ? 1 : 12
        // A slight arc, as a hand moves, instead of a straight line.
        let dx = point.x - start.x, dy = point.y - start.y
        let control = CGPoint(x: start.x + dx / 2 - dy * 0.12, y: start.y + dy / 2 + dx * 0.12)
        for step in 1...steps {
            try check()
            let t = Double(step) / Double(steps)
            let eased = t * t * (3 - 2 * t)
            let u = 1 - eased
            let location = CGPoint(x: u * u * start.x + 2 * u * eased * control.x + eased * eased * point.x,
                                   y: u * u * start.y + 2 * u * eased * control.y + eased * eased * point.y)
            cursor.panel.setFrameOrigin(CGPoint(x: location.x - 9, y: top - location.y - 47))
            if steps > 1 { RunLoop.current.run(until: Date().addingTimeInterval(0.008)) }
        }
        cursor.position = point
        cursor.lastMoveSteps = steps
        updateCoverage(cursor, animate: false)
        ensureTimer()
    }
    func press(session: String, check: () throws -> Void) throws {
        try check()
        guard let cursor = cursors[session] else { return }
        cursor.drawing.pressed = true
        RunLoop.current.run(until: Date().addingTimeInterval(0.08))
        cursor.drawing.pressed = false
    }
    /// Acting while a frame of the session is in flight, thinking between actions of an active task.
    func refresh(busy: Set<String>, active: Set<String>) {
        for (session, cursor) in cursors {
            cursor.drawing.busy = busy.contains(session)
            cursor.drawing.thinking = !busy.contains(session) && active.contains(session)
            if busy.contains(session) { cursor.lastAction = Date() }
        }
        ensureTimer()
    }
    func hide(_ cursor: AgentCursor) {
        cursor.panel.orderOut(nil)
        cursor.covered = false
    }
    func hideAll() { for cursor in cursors.values { hide(cursor) } }
    func hide(session: String) { cursors[session].map(hide) }
    func hide(pids: Set<pid_t>) { for cursor in cursors.values where cursor.targetPid.map(pids.contains) == true { hide(cursor) } }
    /// The session's task ended: its cursor goes away and its color is free again.
    func remove(session: String) {
        guard let cursor = cursors.removeValue(forKey: session) else { return }
        hide(cursor)
        cursor.panel.close()
    }
    func target(session: String, pid: pid_t) -> Int? {
        guard let cursor = cursors[session], cursor.targetPid == pid, cursor.shown else { return nil }
        return cursor.targetWindow
    }

    // MARK: Idle motion and coverage

    private func applyMotion() {
        let animated = !reduceMotion
        for cursor in cursors.values { cursor.drawing.animated = animated }
    }
    private func ensureTimer() {
        let needed = cursors.values.contains { $0.shown }
        if needed, timer == nil {
            let timer = Timer(timeInterval: 1.0 / 30, repeats: true) { [weak self] _ in self?.tick() }
            RunLoop.main.add(timer, forMode: .common)
            self.timer = timer
        } else if !needed {
            timer?.invalidate()
            timer = nil
        }
    }
    private func tick() {
        let now = Date()
        let animated = !reduceMotion
        for cursor in cursors.values where cursor.shown {
            cursor.drawing.animated = animated
            if cursor.drawing.thinking && animated {
                cursor.drawing.phase = CGFloat(now.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1.6) / 1.6)
            }
            if !cursor.drawing.busy, now.timeIntervalSince(cursor.lastAction) > AgentCursors.idleLimit {
                hide(cursor)
                cursor.idleHidden = true
            }
        }
        if now.timeIntervalSince(lastCheck) >= 0.25 {
            lastCheck = now
            for cursor in cursors.values where cursor.shown { updateCoverage(cursor, animate: true) }
        }
        ensureTimer()
    }
    /// Window metadata only (no capture): a normal-level window of another process above the
    /// target window at the cursor's tip covers it.
    static func covering(_ target: Int, at point: CGPoint) -> Int? {
        let above = CGWindowListCopyWindowInfo([.optionOnScreenAboveWindow, .excludeDesktopElements], CGWindowID(target)) as? [[String: Any]] ?? []
        for row in above {
            guard (row[kCGWindowLayer as String] as? Int) == 0, (row[kCGWindowOwnerPID as String] as? Int) != Int(getpid()),
                  (row[kCGWindowAlpha as String] as? Double ?? 1) > 0.01,
                  let bounds = (row[kCGWindowBounds as String] as? [String: Any]).flatMap({ CGRect(dictionaryRepresentation: $0 as CFDictionary) }),
                  bounds.contains(point) else { continue }
            return row[kCGWindowNumber as String] as? Int
        }
        return nil
    }
    private func updateCoverage(_ cursor: AgentCursor, animate: Bool) {
        guard let target = cursor.targetWindow, let point = cursor.position else { return }
        guard Feedback.isOnScreen(target) else { hide(cursor); return }
        // The target raised above the cursor (the user clicked it): order the cursor back above it.
        let above = CGWindowListCopyWindowInfo([.optionOnScreenAboveWindow], CGWindowID(target)) as? [[String: Any]] ?? []
        if !above.contains(where: { ($0[kCGWindowNumber as String] as? Int) == cursor.panel.windowNumber }) {
            cursor.panel.order(.above, relativeTo: target)
        }
        let covered = AgentCursors.covering(target, at: point) != nil
        let alpha: CGFloat = covered ? 0 : 1
        cursor.covered = covered
        guard cursor.panel.alphaValue != alpha else { return }
        if animate && !reduceMotion {
            NSAnimationContext.runAnimationGroup { context in
                context.duration = 0.18
                cursor.panel.animator().alphaValue = alpha
            }
        } else {
            cursor.panel.alphaValue = alpha
        }
    }

    // MARK: State

    static func hex(_ color: NSColor) -> String {
        guard let rgb = color.usingColorSpace(.sRGB) else { return "#000000" }
        return String(format: "#%02X%02X%02X", Int(round(rgb.redComponent * 255)), Int(round(rgb.greenComponent * 255)), Int(round(rgb.blueComponent * 255)))
    }
    func json() -> [[String: Any]] {
        cursors.values.sorted { $0.colorIndex < $1.colorIndex }.map { cursor in
            let motion = cursor.drawing.busy ? "acting" : cursor.drawing.thinking ? (cursor.drawing.animated ? "thinking" : "thinking_static") : "still"
            var row: [String: Any] = ["session": cursor.session, "label": cursor.drawing.label, "color": AgentCursors.hex(cursor.drawing.color), "colorSource": cursor.colorSource,
                                      "windowId": cursor.panel.windowNumber, "visible": cursor.shown, "alpha": Double(cursor.panel.alphaValue), "covered": cursor.covered,
                                      "idleHidden": cursor.idleHidden, "motion": motion, "lastMoveSteps": cursor.lastMoveSteps, "width": Double(cursor.panel.frame.width)]
            if let target = cursor.targetWindow { row["targetWindowId"] = target }
            if let pid = cursor.targetPid { row["targetPid"] = Int(pid) }
            return row
        }
    }
}
