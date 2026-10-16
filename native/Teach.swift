import AppKit

/// Teach mode overlays (docs/features/teach.md): a tooltip anchored to an element frame or a
/// window region, with Next and Exit, in a panel that can never become key or main, so the
/// user's app keeps its focus. The driver (src/teach.ts) shows a step, then polls for the user's
/// answer; each poll renews a lease, and an overlay whose driver went away closes itself.
/// All state lives on the main thread.
final class TeachPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

/// Answers the first click although the worker is never the active app.
final class TeachButton: NSButton {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

final class TeachHighlightView: NSView {
    override func draw(_ dirtyRect: NSRect) {
        let path = NSBezierPath(roundedRect: bounds.insetBy(dx: 2, dy: 2), xRadius: 6, yRadius: 6)
        path.lineWidth = 3
        NSColor.controlAccentColor.withAlphaComponent(0.95).setStroke()
        path.stroke()
        NSColor.controlAccentColor.withAlphaComponent(0.08).setFill()
        path.fill()
    }
}

final class TeachOverlay: NSObject {
    let id = UUID().uuidString
    let session: String
    let kind: String
    let anchor: CGRect
    let started = Date()
    let deadline: Date
    var lease = Date().addingTimeInterval(Teach.leaseSeconds)
    var outcome: String?
    var outcomeAt: Date?
    let tooltip: TeachPanel
    let highlight: TeachPanel?
    var nextButton: TeachButton!
    var exitButton: TeachButton!

    init(session: String, kind: String, anchor: CGRect, timeout: TimeInterval, highlightAnchor: Bool) {
        self.session = session; self.kind = kind; self.anchor = anchor
        deadline = Date().addingTimeInterval(timeout)
        tooltip = TeachPanel(contentRect: NSRect(x: 0, y: 0, width: 340, height: 120), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        highlight = highlightAnchor ? TeachPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false) : nil
        super.init()
        for panel in [tooltip, highlight].compactMap({ $0 }) {
            panel.isReleasedWhenClosed = false
            panel.hidesOnDeactivate = false
            panel.level = .floating
            panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
            panel.isOpaque = false
            panel.backgroundColor = .clear
        }
        highlight?.ignoresMouseEvents = true
        highlight?.hasShadow = false
        highlight?.contentView = TeachHighlightView()
        highlight?.title = "macOS Computer Use Teach Highlight"
        tooltip.hasShadow = true
        tooltip.title = kind == "demonstration" ? "macOS Computer Use Demonstration" : "macOS Computer Use Teach"
    }

    @objc func pressNext() { finish("next") }
    @objc func pressExit() { finish("exit") }
    func finish(_ value: String) {
        guard outcome == nil else { return }
        outcome = value; outcomeAt = Date()
        close()
    }
    func close() {
        tooltip.orderOut(nil); highlight?.orderOut(nil)
    }

    func build(title: String, body: String, preview: String, step: String, nextLabel: String, exitLabel: String) {
        func text(_ value: String, size: CGFloat, weight: NSFont.Weight = .regular, color: NSColor = .labelColor) -> NSTextField {
            let field = NSTextField(wrappingLabelWithString: value)
            field.font = .systemFont(ofSize: size, weight: weight)
            field.textColor = color
            field.preferredMaxLayoutWidth = 308
            field.isSelectable = false
            return field
        }
        var rows: [NSView] = []
        if !step.isEmpty { rows.append(text(step, size: 11, weight: .medium, color: .secondaryLabelColor)) }
        if !title.isEmpty { rows.append(text(title, size: 14, weight: .semibold)) }
        rows.append(text(body, size: 13))
        if !preview.isEmpty { rows.append(text("Next: \(preview)", size: 12, color: .secondaryLabelColor)) }
        exitButton = TeachButton(title: exitLabel, target: self, action: #selector(pressExit))
        exitButton.bezelStyle = .push
        exitButton.setAccessibilityIdentifier("macos-computer-use.teach.exit")
        nextButton = TeachButton(title: nextLabel, target: self, action: #selector(pressNext))
        nextButton.bezelStyle = .push
        nextButton.bezelColor = .controlAccentColor
        nextButton.setAccessibilityIdentifier("macos-computer-use.teach.next")
        let spacer = NSView()
        spacer.setContentHuggingPriority(.defaultLow, for: .horizontal)
        let buttons = NSStackView(views: [spacer, exitButton, nextButton])
        buttons.orientation = .horizontal
        buttons.spacing = 8
        rows.append(buttons)
        let stack = NSStackView(views: rows)
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 8
        stack.edgeInsets = NSEdgeInsets(top: 14, left: 16, bottom: 14, right: 16)
        stack.translatesAutoresizingMaskIntoConstraints = false
        buttons.translatesAutoresizingMaskIntoConstraints = false
        let card = NSVisualEffectView()
        card.material = .popover
        card.state = .active
        card.wantsLayer = true
        card.layer?.cornerRadius = 12
        card.layer?.masksToBounds = true
        card.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: card.leadingAnchor), stack.trailingAnchor.constraint(equalTo: card.trailingAnchor),
            stack.topAnchor.constraint(equalTo: card.topAnchor), stack.bottomAnchor.constraint(equalTo: card.bottomAnchor),
            stack.widthAnchor.constraint(equalToConstant: 340),
            buttons.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -32),
        ])
        tooltip.contentView = card
        card.layoutSubtreeIfNeeded()
        tooltip.setContentSize(NSSize(width: 340, height: ceil(card.fittingSize.height)))
    }
}

enum Teach {
    static let leaseSeconds: TimeInterval = 5
    private static var overlays: [String: TeachOverlay] = [:]
    private static var timer: Timer?

    /// Global top-left (AX/CG) rect to AppKit's bottom-left screen space.
    static func cocoa(_ rect: CGRect) -> NSRect {
        let primary = NSScreen.screens.first?.frame.height ?? 0
        return NSRect(x: rect.minX, y: primary - rect.maxY, width: rect.width, height: rect.height)
    }
    static func global(_ rect: NSRect) -> CGRect {
        let primary = NSScreen.screens.first?.frame.height ?? 0
        return CGRect(x: rect.minX, y: primary - rect.maxY, width: rect.width, height: rect.height)
    }
    static func rect(_ value: Any?) -> CGRect? {
        guard let row = value as? [String: Any], let x = row["x"] as? Double, let y = row["y"] as? Double,
              let width = row["width"] as? Double, let height = row["height"] as? Double,
              [x, y, width, height].allSatisfy({ $0.isFinite }) else { return nil }
        return CGRect(x: x, y: y, width: width, height: height)
    }
    static func windowOnScreen(_ windowId: Int?) -> Bool? {
        guard let windowId = windowId, windowId > 0,
              let rows = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(windowId)) as? [[String: Any]],
              let row = rows.first else { return nil }
        return row[kCGWindowIsOnscreen as String] as? Bool ?? false
    }

    /// Below, above, right or left of the anchor: the first placement that fits the display.
    static func place(_ size: NSSize, near anchor: NSRect, on screen: NSScreen) -> (NSRect, String) {
        let area = screen.visibleFrame
        let gap: CGFloat = 12
        let centeredX = min(max(anchor.midX - size.width / 2, area.minX + 8), area.maxX - size.width - 8)
        let centeredY = min(max(anchor.midY - size.height / 2, area.minY + 8), area.maxY - size.height - 8)
        let options: [(String, NSRect)] = [
            ("below", NSRect(x: centeredX, y: anchor.minY - gap - size.height, width: size.width, height: size.height)),
            ("above", NSRect(x: centeredX, y: anchor.maxY + gap, width: size.width, height: size.height)),
            ("right", NSRect(x: anchor.maxX + gap, y: centeredY, width: size.width, height: size.height)),
            ("left", NSRect(x: anchor.minX - gap - size.width, y: centeredY, width: size.width, height: size.height)),
        ]
        for (name, frame) in options where area.contains(frame) { return (frame, name) }
        let fallback = NSRect(x: centeredX, y: min(max(anchor.minY - gap - size.height, area.minY + 8), area.maxY - size.height - 8), width: size.width, height: size.height)
        return (fallback, "clamped")
    }

    static func handle(_ method: String, _ input: [String: Any], worker: Worker) throws -> [String: Any] {
        ensureTimer()
        switch method {
        case "teach_show": return try show(input, worker: worker)
        case "teach_poll": return try poll(input, worker: worker)
        case "teach_close":
            guard let id = input["teachId"] as? String, let overlay = overlays[id], overlay.session == worker.sessionID else { return ["closed": false] }
            overlay.finish("closed")
            overlays.removeValue(forKey: id)
            return ["closed": true]
        default: try fail("unknown_method", "Unknown teach method")
        }
    }

    static func show(_ input: [String: Any], worker: Worker) throws -> [String: Any] {
        let explanation = (input["explanation"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !explanation.isEmpty, explanation.count <= 2000 else { try fail("invalid_teach_step", "explanation must be 1–2000 characters") }
        let title = input["title"] as? String ?? ""
        let preview = input["nextPreview"] as? String ?? ""
        guard title.count <= 2000, preview.count <= 2000 else { try fail("invalid_teach_step", "title and nextPreview must be at most 2000 characters") }
        guard let anchor = rect(input["anchor"]), anchor.width >= 1, anchor.height >= 1 else { try fail("teach_anchor_not_found", "The anchor has no frame of positive size") }
        let kind = input["kind"] as? String == "demonstration" ? "demonstration" : "teach"
        if let busy = overlays.values.first(where: { $0.session == worker.sessionID && $0.outcome == nil && $0.kind == kind }) {
            try fail("teach_busy", "A \(kind) overlay (\(busy.id)) is already shown in this session; wait for the user or close it first")
        }
        let cocoaAnchor = cocoa(anchor)
        guard let screen = NSScreen.screens.max(by: { $0.frame.intersection(cocoaAnchor).width * $0.frame.intersection(cocoaAnchor).height < $1.frame.intersection(cocoaAnchor).width * $1.frame.intersection(cocoaAnchor).height }),
              screen.frame.intersects(cocoaAnchor) else {
            try fail("teach_anchor_offscreen", "The anchor is not on any display")
        }
        let timeout = min(max((input["timeoutMs"] as? Double ?? 600_000) / 1000, 1), 3600)
        let overlay = TeachOverlay(session: worker.sessionID, kind: kind, anchor: anchor, timeout: timeout, highlightAnchor: input["highlight"] as? Bool ?? true)
        let step = input["step"] as? String ?? ""
        overlay.build(title: title, body: explanation, preview: preview, step: step,
                      nextLabel: input["nextLabel"] as? String ?? "Next", exitLabel: input["exitLabel"] as? String ?? "Exit")
        let (frame, placement) = place(overlay.tooltip.frame.size, near: cocoaAnchor, on: screen)
        overlay.tooltip.setFrame(frame, display: true)
        if let highlight = overlay.highlight {
            highlight.setFrame(cocoaAnchor.insetBy(dx: -4, dy: -4), display: true)
            highlight.orderFrontRegardless()
        }
        overlay.tooltip.orderFrontRegardless()
        overlay.tooltip.displayIfNeeded()
        overlays[overlay.id] = overlay
        let frontmost = NSWorkspace.shared.frontmostApplication
        func buttonFrame(_ button: NSButton) -> [String: Double] {
            rectJSON(global(overlay.tooltip.convertToScreen(button.convert(button.bounds, to: nil))))
        }
        var result: [String: Any] = [
            "teachId": overlay.id, "kind": kind, "placement": placement,
            "anchor": rectJSON(anchor),
            "panel": ["frame": rectJSON(global(overlay.tooltip.frame)), "windowNumber": overlay.tooltip.windowNumber],
            "buttons": ["next": buttonFrame(overlay.nextButton), "exit": buttonFrame(overlay.exitButton)],
            "display": screen.localizedName,
            "workerIsActive": NSApp.isActive, "panelIsKey": overlay.tooltip.isKeyWindow,
            "frontmostPid": Int(frontmost?.processIdentifier ?? 0),
            "timeoutMs": Int(timeout * 1000),
        ]
        if let highlight = overlay.highlight { result["highlight"] = ["frame": rectJSON(global(highlight.frame)), "windowNumber": highlight.windowNumber, "ignoresMouseEvents": highlight.ignoresMouseEvents] }
        if let onScreen = windowOnScreen(input["windowId"] as? Int) { result["windowOnScreen"] = onScreen }
        return result
    }

    static func poll(_ input: [String: Any], worker: Worker) throws -> [String: Any] {
        guard let id = input["teachId"] as? String, let overlay = overlays[id], overlay.session == worker.sessionID else {
            try fail("teach_not_found", "No teach overlay with that id in this session")
        }
        if overlay.outcome == nil {
            if worker.feedback.paused { overlay.finish("operator_paused") }
            else if Date() > overlay.deadline { overlay.finish("timeout") }
        }
        overlay.lease = Date().addingTimeInterval(leaseSeconds)
        var result: [String: Any] = ["teachId": id, "state": overlay.outcome ?? "waiting", "elapsedMs": Int(Date().timeIntervalSince(overlay.started) * 1000),
                                     "workerIsActive": NSApp.isActive, "panelIsKey": overlay.tooltip.isKeyWindow,
                                     "frontmostPid": Int(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0)]
        if overlay.outcome != nil {
            if let at = overlay.outcomeAt { result["answeredAfterMs"] = Int(at.timeIntervalSince(overlay.started) * 1000) }
            overlays.removeValue(forKey: id)
        }
        return result
    }

    /// The overlay's answer, nil while it waits ("closed" when it is gone); optionally renews its lease.
    static func answer(_ id: String, renew: Bool) -> String? {
        guard let overlay = overlays[id] else { return "closed" }
        if overlay.outcome == nil, Date() > overlay.deadline { overlay.finish("timeout") }
        if renew { overlay.lease = Date().addingTimeInterval(leaseSeconds) }
        return overlay.outcome
    }
    static func close(_ id: String) {
        overlays[id]?.finish("closed")
        overlays.removeValue(forKey: id)
    }
    /// Closes every overlay of a session (turn end, client disconnect).
    static func sessionEnded(_ session: String) {
        for (id, overlay) in overlays where overlay.session == session {
            overlay.finish("closed")
            overlays.removeValue(forKey: id)
        }
    }
    static var status: [String: Any] {
        ["shown": overlays.values.filter { $0.outcome == nil }.count, "retained": overlays.count]
    }

    private static func ensureTimer() {
        guard timer == nil else { return }
        let tick = Timer(timeInterval: 0.5, repeats: true) { _ in
            let now = Date()
            for (id, overlay) in overlays {
                if overlay.outcome == nil, now > overlay.lease { overlay.finish("abandoned") }
                // An answered overlay nobody polled for is dropped after a while.
                if let at = overlay.outcomeAt, now.timeIntervalSince(at) > 30 { overlays.removeValue(forKey: id) }
            }
        }
        RunLoop.main.add(tick, forMode: .common)
        timer = tick
    }
}
