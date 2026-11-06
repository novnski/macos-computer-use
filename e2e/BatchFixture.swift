// Native batch fixture: records delivery and times to JSON. Commands use "<state>.cmd.<seq>".
import AppKit
import Foundation

/// Custom-drawn content: clicks change pixels that AX cannot see.
final class Canvas: NSView {
    var dots: [NSPoint] = []
    weak var fixture: BatchFixture?
    override func draw(_ dirtyRect: NSRect) {
        NSColor(calibratedWhite: 0.92, alpha: 1).setFill()
        bounds.fill()
        NSColor.systemBlue.setFill()
        for dot in dots { NSBezierPath(ovalIn: NSRect(x: dot.x - 6, y: dot.y - 6, width: 12, height: 12)).fill() }
    }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        dots.append(point)
        needsDisplay = true
        fixture?.record("canvas_click", ["x": Double(point.x), "y": Double(point.y)])
    }
    override func mouseDragged(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        fixture?.record("canvas_drag", ["x": Double(point.x), "y": Double(point.y)])
    }
    override func mouseUp(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        fixture?.record("canvas_up", ["x": Double(point.x), "y": Double(point.y)])
    }
}

/// A magenta button that AX and screenshot tests can both find.
final class Swatch: NSView {
    weak var fixture: BatchFixture?
    var width: CGFloat = 90
    override var intrinsicContentSize: NSSize { NSSize(width: width, height: 34) }
    override func draw(_ dirtyRect: NSRect) {
        NSColor(srgbRed: 1, green: 0, blue: 1, alpha: 1).setFill()
        bounds.fill()
    }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        fixture?.record("target_clicked", ["x": Double(point.x), "y": Double(point.y)])
    }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .button }
    override func accessibilityTitle() -> String? { "Target" }
    override func accessibilityIdentifier() -> String { "batch.target" }
    override func accessibilityPerformPress() -> Bool { fixture?.record("target_pressed"); return true }
}

/// A slider whose value Accessibility reads but cannot set, like System Settings' Output volume:
/// it moves only by AXIncrement and AXDecrement, in steps of 0.0625.
final class StepSlider: NSView {
    weak var fixture: BatchFixture?
    var level = 0.75 { didSet { needsDisplay = true } }
    override var intrinsicContentSize: NSSize { NSSize(width: 200, height: 20) }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.gray.setFill()
        bounds.fill()
        NSColor.systemBlue.setFill()
        NSRect(x: 0, y: 0, width: bounds.width * level, height: bounds.height).fill()
    }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .slider }
    override func accessibilityLabel() -> String? { "Output volume" }
    override func accessibilityIdentifier() -> String { "batch.step-slider" }
    override func accessibilityValue() -> Any? { NSNumber(value: level) }
    override func accessibilityMinValue() -> Any? { NSNumber(value: 0) }
    override func accessibilityMaxValue() -> Any? { NSNumber(value: 1) }
    override func isAccessibilitySelectorAllowed(_ selector: Selector) -> Bool {
        selector == #selector(setAccessibilityValue(_:)) ? false : super.isAccessibilitySelectorAllowed(selector)
    }
    override func accessibilityPerformIncrement() -> Bool { step(0.0625) }
    override func accessibilityPerformDecrement() -> Bool { step(-0.0625) }
    private func step(_ delta: Double) -> Bool {
        level = min(1, max(0, level + delta))
        fixture?.record("step_slider", ["value": level])
        return true
    }
}

final class BatchFixture: NSObject, NSApplicationDelegate {
    let statePath = CommandLine.arguments.dropFirst().first ?? ""
    var window: NSWindow!
    let stack = NSStackView()
    let count = NSTextField(labelWithString: "Count: 0")
    let name = NSTextField(string: "")
    let canvas = Canvas(frame: NSRect(x: 0, y: 0, width: 240, height: 80))
    let slider = NSSlider(value: 20, minValue: 0, maxValue: 100, target: nil, action: nil)
    let scroll = NSTextView.scrollableTextView()
    var swatch: Swatch?
    let swatchRow = NSStackView()
    let spacer = NSView()
    var spacerWidth: NSLayoutConstraint!
    var panel: NSWindow?
    let stepSlider = StepSlider()
    var dialog: NSWindow?
    var qtStandIn: UnsafeMutableRawPointer?
    var clicks = 0
    var workflowDuplicate: NSButton?
    var events: [[String: Any]] = []
    var publishedName = ""
    var processed = Set<String>()
    /// Windows open on a display without the pointer.
    lazy var screen: NSScreen? = NSScreen.screens.first { !NSMouseInRect(NSEvent.mouseLocation, $0.frame, false) } ?? NSScreen.screens.first
    var area: NSRect { screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800) }

    func button(_ title: String, _ identifier: String, _ action: Selector) -> NSButton {
        let button = NSButton(title: title, target: self, action: action)
        button.setAccessibilityIdentifier(identifier)
        return button
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let menu = NSMenu()
        let item = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Quit", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        item.submenu = appMenu
        menu.addItem(item)
        NSApp.mainMenu = menu
        window = NSWindow(contentRect: NSRect(x: area.minX + 60, y: area.maxY - 620, width: 460, height: 580),
            styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false)
        window.title = "Batch Fixture"
        window.isReleasedWhenClosed = false
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 8
        stack.edgeInsets = NSEdgeInsets(top: 16, left: 16, bottom: 16, right: 16)
        count.setAccessibilityIdentifier("batch.count")
        name.setAccessibilityIdentifier("batch.name")
        name.placeholderString = "Name"
        // Return in the field: what a trailing newline in macos_type_text submits.
        name.target = self
        name.action = #selector(nameSubmitted)
        name.widthAnchor.constraint(equalToConstant: 260).isActive = true
        slider.setAccessibilityIdentifier("batch.slider")
        slider.target = self
        slider.action = #selector(slid)
        slider.widthAnchor.constraint(equalToConstant: 260).isActive = true
        scroll.translatesAutoresizingMaskIntoConstraints = false
        scroll.widthAnchor.constraint(equalToConstant: 260).isActive = true
        scroll.heightAnchor.constraint(equalToConstant: 70).isActive = true
        if let text = scroll.documentView as? NSTextView {
            text.isEditable = false
            text.string = (1...80).map { "Line \($0)" }.joined(separator: "\n")
            text.setAccessibilityIdentifier("batch.lines")
        }
        canvas.fixture = self
        canvas.setAccessibilityElement(false)
        canvas.translatesAutoresizingMaskIntoConstraints = false
        canvas.widthAnchor.constraint(equalToConstant: 240).isActive = true
        canvas.heightAnchor.constraint(equalToConstant: 80).isActive = true
        // The target sits after a spacer whose width "Shift target" changes.
        spacer.translatesAutoresizingMaskIntoConstraints = false
        spacerWidth = spacer.widthAnchor.constraint(equalToConstant: 4)
        spacerWidth.isActive = true
        spacer.heightAnchor.constraint(equalToConstant: 10).isActive = true
        swatchRow.orientation = .horizontal
        swatchRow.addArrangedSubview(spacer)
        addSwatch()
        let buttons = NSStackView(views: [button("Increment", "batch.increment", #selector(increment)),
                                          button("No-op", "batch.noop", #selector(noop)),
                                          button("Open panel", "batch.open-panel", #selector(openPanel)),
                                          button("Open now", "batch.open-now", #selector(openNow))])
        let layout = NSStackView(views: [button("Shift target", "batch.shift", #selector(shift)),
                                         button("Remove target", "batch.remove", #selector(removeTarget)),
                                         button("Grow window", "batch.grow", #selector(grow)),
                                         button("Slow press", "batch.slow", #selector(slowPress))])
        stepSlider.fixture = self
        let late = NSStackView(views: [button("Dialog press", "batch.dialog-press", #selector(dialogPress)), stepSlider])
        for view in [count, buttons, name, layout, swatchRow, slider, canvas, scroll, late] as [NSView] { stack.addArrangedSubview(view) }
        window.contentView = stack
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(name)
        record("launched")
        if !statePath.isEmpty {
            let timer = Timer(timeInterval: 0.02, repeats: true) { [weak self] _ in self?.poll() }
            RunLoop.main.add(timer, forMode: .common)
        }
    }

    func addSwatch() {
        let view = Swatch()
        view.fixture = self
        swatchRow.addArrangedSubview(view)
        swatch = view
    }

    @objc func increment() { clicks += 1; count.stringValue = "Count: \(clicks)"; record("increment", ["count": clicks, "fieldValue": name.stringValue]) }
    @objc func workflowGrow() { increment(); openNow() }
    @objc func noop() { record("noop") }
    @objc func nameSubmitted() { record("name_submitted", ["value": name.stringValue]) }
    @objc func slid() { record("slider", ["value": slider.doubleValue]) }
    @objc func openPanel() {
        record("open_panel_requested")
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
            guard let self = self, self.panel == nil else { return }
            let other = NSWindow(contentRect: NSRect(x: self.area.minX + 540, y: self.area.maxY - 300, width: 280, height: 140),
                styleMask: [.titled, .closable], backing: .buffered, defer: false)
            other.title = "Batch Panel"
            other.isReleasedWhenClosed = false
            let content = NSStackView(views: [self.button("Close panel", "batch.close-panel", #selector(self.closePanel))])
            content.edgeInsets = NSEdgeInsets(top: 20, left: 20, bottom: 20, right: 20)
            other.contentView = content
            other.orderFront(nil)
            self.panel = other
            self.record("panel_opened")
        }
    }
    /// The panel at once, with its own control: the next observation lists it.
    @objc func openNow() {
        guard panel == nil else { return }
        let other = NSWindow(contentRect: NSRect(x: area.minX + 540, y: area.maxY - 300, width: 280, height: 140),
            styleMask: [.titled, .closable], backing: .buffered, defer: false)
        other.title = "Batch Panel"
        other.isReleasedWhenClosed = false
        let content = NSStackView(views: [button("Close panel", "batch.close-panel", #selector(closePanel))])
        content.edgeInsets = NSEdgeInsets(top: 20, left: 20, bottom: 20, right: 20)
        other.contentView = content
        other.orderFront(nil)
        panel = other
        record("panel_opened", ["now": true])
    }
    /// Busy 7 s inside the press, past an AX request's wait: AXPress answers -25204.
    @objc func slowPress() { record("slow_started"); Thread.sleep(forTimeInterval: 7); record("slow_pressed") }
    @objc func closePanel() { panel?.close(); panel = nil; record("panel_closed") }
    /// Shows a dialog and keeps the press running until dismissed (8 s at most), as Script Editor's
    /// Run does: AXPress answers -25204, other reads still work.
    @objc func dialogPress() {
        guard dialog == nil else { return }
        let other = NSWindow(contentRect: NSRect(x: area.minX + 540, y: area.maxY - 340, width: 280, height: 140),
            styleMask: [.titled], backing: .buffered, defer: false)
        other.title = "Batch Dialog"
        other.isReleasedWhenClosed = false
        let content = NSStackView(views: [button("Dismiss dialog", "batch.dismiss-dialog", #selector(dismissDialog))])
        content.edgeInsets = NSEdgeInsets(top: 20, left: 20, bottom: 20, right: 20)
        other.contentView = content
        other.orderFront(nil)
        dialog = other
        record("dialog_opened")
        let deadline = Date().addingTimeInterval(8)
        while dialog != nil, Date() < deadline { RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05)) }
        dialog?.close(); dialog = nil
        record("dialog_press_returned")
    }
    @objc func dismissDialog() { dialog?.close(); dialog = nil; record("dialog_dismissed") }
    @objc func shift() { spacerWidth.constant = spacerWidth.constant == 4 ? 84 : 4; window.layoutIfNeeded(); record("shifted", ["spacer": Double(spacerWidth.constant)]) }
    @objc func removeTarget() { swatch?.removeFromSuperview(); swatch = nil; record("target_removed") }
    @objc func grow() {
        var frame = window.frame
        frame.size.height += 40
        frame.origin.y -= 40
        window.setFrame(frame, display: true)
        record("grown", ["height": Double(frame.height)])
    }

    func record(_ name: String, _ extra: [String: Any] = [:]) {
        var entry = extra
        entry["name"] = name
        entry["at"] = Date().timeIntervalSince1970 * 1000
        if name.hasPrefix("window_") {
            entry["appHidden"] = NSApp.isHidden; entry["visible"] = window.isVisible
            entry["minimized"] = window.isMiniaturized; entry["windowId"] = window.windowNumber
        }
        events.append(entry)
        writeState()
    }

    func writeState() {
        guard !statePath.isEmpty else { return }
        publishedName = name.stringValue
        let state: [String: Any] = ["pid": Int(getpid()), "active": NSApp.isActive, "events": events, "count": clicks,
            "name": self.name.stringValue, "slider": slider.doubleValue, "canvasDots": canvas.dots.count,
            "panelOpen": panel?.isVisible ?? false, "targetPresent": swatch != nil, "stepSlider": stepSlider.level, "dialogOpen": dialog != nil]
        if let data = try? JSONSerialization.data(withJSONObject: state) { try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic) }
    }

    /// macOS 27 applies hide and unhide later. Waits up to 2 s; the caller records what AppKit says.
    func whenHidden(_ hidden: Bool, _ deadline: Date = Date() + 2, _ done: @escaping () -> Void) {
        if (NSApp.isHidden == hidden && window.isVisible != hidden) || Date() >= deadline { done(); return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.01) { self.whenHidden(hidden, deadline, done) }
    }

    func poll() {
        // An AX value set sends no action.
        if (name.currentEditor()?.string ?? name.stringValue) != publishedName { writeState() }
        let directory = (statePath as NSString).deletingLastPathComponent
        let prefix = (statePath as NSString).lastPathComponent + ".cmd."
        let files = ((try? FileManager.default.contentsOfDirectory(atPath: directory)) ?? [])
            .filter { $0.hasPrefix(prefix) && !processed.contains($0) }
            .sorted { (Int($0.dropFirst(prefix.count)) ?? 0) < (Int($1.dropFirst(prefix.count)) ?? 0) }
        for file in files {
            processed.insert(file)
            let path = (directory as NSString).appendingPathComponent(file)
            guard let text = try? String(contentsOfFile: path, encoding: .utf8) else { continue }
            try? FileManager.default.removeItem(atPath: path)
            perform(text.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "\t").map(String.init))
        }
    }

    func perform(_ parts: [String]) {
        switch parts.first ?? "" {
        case "workflow_duplicate", "workflow_growing":
            if workflowDuplicate == nil {
                let grows = parts[0] == "workflow_growing"
                let duplicate = button(grows ? "Growing increment" : "Duplicate increment",
                    grows ? "batch.workflow-grow" : "batch.increment",
                    grows ? #selector(workflowGrow) : #selector(increment))
                stack.addArrangedSubview(duplicate)
                workflowDuplicate = duplicate
                window.layoutIfNeeded()
            }
            record(parts[0])
        case "workflow_timeline":
            // A native state change past the former 35 s cap, with no input from the wait.
            DispatchQueue.main.asyncAfter(deadline: .now() + 18) { self.openNow() }
            DispatchQueue.main.asyncAfter(deadline: .now() + 36) { self.closePanel() }
            record("workflow_timeline")
        case "workflow_reset":
            // The batch suite keeps cumulative counts across reset.
            clicks = 0
            count.stringValue = "Count: 0"
            fallthrough
        case "reset":
            workflowDuplicate?.removeFromSuperview(); workflowDuplicate = nil
            panel?.close(); panel = nil
            dialog?.close(); dialog = nil
            stepSlider.level = 0.75
            if swatch == nil { addSwatch() }
            swatch?.width = 90
            swatch?.invalidateIntrinsicContentSize()
            spacerWidth.constant = 4
            name.stringValue = ""
            slider.doubleValue = 20
            scroll.documentView?.scroll(.zero)
            var frame = window.frame
            if frame.height != 580 { frame.origin.y += frame.height - 580; frame.size.height = 580; window.setFrame(frame, display: true) }
            window.makeFirstResponder(name)
            window.layoutIfNeeded()
            record("reset")
        case "unfocus":
            window.makeFirstResponder(nil)
            record("unfocused")
        case "widen_target":
            // Wider in place: the same left edge.
            swatch?.width = 140
            swatch?.invalidateIntrinsicContentSize()
            window.layoutIfNeeded()
            record("target_widened")
        case "hide_window":
            // Hide the app without activating; 0 keeps it hidden.
            NSApp.hide(nil)
            whenHidden(true) { self.record("window_hidden") }
            if let ms = Double(parts.count > 1 ? parts[1] : "0"), ms > 0 {
                DispatchQueue.main.asyncAfter(deadline: .now() + ms / 1000) {
                    NSApp.unhideWithoutActivation(); self.perform(["widen_target"])
                    self.whenHidden(false) { self.window.displayIfNeeded(); self.record("window_shown", ["source": "scheduled"]) }
                }
            }
        case "show_window":
            NSApp.unhideWithoutActivation()
            whenHidden(false) { self.record("window_shown", ["source": "cleanup"]) }
        case "qt_stand_in":
            // A file mapped at a Qt framework's path, as a Qt app maps QtCore.
            let fd = open(parts.count > 1 ? parts[1] : "", O_RDONLY)
            let base = fd >= 0 ? mmap(nil, 4096, PROT_READ, MAP_PRIVATE, fd, 0) : nil
            if fd >= 0 { close(fd) }
            if let base = base, base != MAP_FAILED { qtStandIn = base; record("qt_stand_in") }
            else { record("qt_stand_in_failed", ["errno": Int(errno)]) }
        case "quit": NSApp.terminate(nil)
        default: record("unknown_command", ["command": parts.first ?? ""])
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = BatchFixture()
app.delegate = delegate
app.run()
