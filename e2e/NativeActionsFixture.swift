// Fixture for e2e/native-actions.ts (docs/features/native-actions.md): AppKit text views and
// fields, a WKWebView with a textarea and an editable div, a secure field, hover targets with each
// AppKit tracking-area activation and a tool tip, a drag pad, a context-menu view, a focusable
// canvas without text APIs, and a quit role with an unsaved-changes prompt.
// Usage: native-actions-fixture <state.json> [main|quit-clean|quit-dirty]; commands in <state.json>.cmd.
// It never activates itself; the test launches it with `open -g -n`.
import AppKit
import WebKit

let statePath = CommandLine.arguments.dropFirst().first ?? ""
let role = CommandLine.arguments.dropFirst(2).first ?? "main"
let started = Date()
func now() -> Double { (Date().timeIntervalSince(started) * 1000).rounded() }
var events: [[String: Any]] = []
func record(_ kind: String, _ extra: [String: Any] = [:]) {
    var event = extra
    event["kind"] = kind; event["t"] = now(); event["active"] = NSApp.isActive
    event["keyWindow"] = NSApp.keyWindow != nil
    events.append(event)
    events = Array(events.suffix(400))
}
func screenPoint(_ view: NSView, _ event: NSEvent) -> [String: Double] {
    guard let window = view.window else { return [:] }
    let point = window.convertPoint(toScreen: event.locationInWindow)
    let height = NSScreen.screens.first?.frame.height ?? 0
    return ["x": Double(point.x), "y": Double(height - point.y)]
}

/// Records every pointer event the window receives, so a test can tell undelivered events from
/// events AppKit delivered but did not dispatch to a view (tracking areas).
final class RecordingWindow: NSWindow {
    override func sendEvent(_ event: NSEvent) {
        let kinds: [NSEvent.EventType: String] = [.mouseMoved: "moved", .leftMouseDown: "down", .leftMouseUp: "up", .leftMouseDragged: "dragged",
                                                  .rightMouseDown: "right_down", .rightMouseUp: "right_up", .mouseEntered: "entered", .mouseExited: "exited"]
        if let kind = kinds[event.type] {
            let point = convertPoint(toScreen: event.locationInWindow)
            record("window_event", ["type": kind, "x": Double(point.x), "y": Double((NSScreen.screens.first?.frame.height ?? 0) - point.y)])
        }
        super.sendEvent(event)
    }
}

/// Records tracking-area enter/move/exit for one activation option.
final class HoverView: NSView {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    let name: String
    let options: NSTrackingArea.Options
    init(frame: NSRect, name: String, options: NSTrackingArea.Options) {
        self.name = name; self.options = options
        super.init(frame: frame)
        wantsLayer = true
        layer?.backgroundColor = NSColor.systemTeal.withAlphaComponent(0.25).cgColor
    }
    required init?(coder: NSCoder) { nil }
    override func updateTrackingAreas() {
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .mouseMoved, options], owner: self, userInfo: nil))
        super.updateTrackingAreas()
    }
    override func mouseEntered(with event: NSEvent) { record("hover_enter", ["view": name]) }
    override func mouseMoved(with event: NSEvent) { record("hover_move", ["view": name]) }
    override func mouseExited(with event: NSEvent) { record("hover_exit", ["view": name]) }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .group }
    override func accessibilityLabel() -> String? { name }
}

/// Records the drag path in screen coordinates (top-left origin, like the worker's points).
final class DragPad: NSView {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) { record("drag_down", screenPoint(self, event)) }
    override func mouseDragged(with event: NSEvent) { record("drag_move", screenPoint(self, event)) }
    override func mouseUp(with event: NSEvent) { record("drag_up", screenPoint(self, event)) }
    override func rightMouseDown(with event: NSEvent) { record("right_down"); super.rightMouseDown(with: event) }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .group }
    override func accessibilityLabel() -> String? { "Drag pad" }
    override func draw(_ dirtyRect: NSRect) { NSColor.systemYellow.withAlphaComponent(0.3).setFill(); bounds.fill() }
}

/// A view with a context menu (and AppKit's default AXShowMenu for views with a menu).
final class MenuTarget: NSView, NSMenuDelegate {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override init(frame: NSRect) {
        super.init(frame: frame)
        let menu = NSMenu(title: "Context")
        menu.delegate = self
        for title in ["Alpha", "Beta"] { menu.addItem(withTitle: title, action: #selector(choose(_:)), keyEquivalent: "").target = self }
        let more = NSMenuItem(title: "More", action: nil, keyEquivalent: "")
        let submenu = NSMenu(title: "More")
        submenu.addItem(withTitle: "Gamma", action: #selector(choose(_:)), keyEquivalent: "").target = self
        more.submenu = submenu
        menu.addItem(more)
        let disabled = NSMenuItem(title: "Disabled", action: nil, keyEquivalent: "")
        disabled.isEnabled = false
        menu.autoenablesItems = false
        menu.addItem(disabled)
        self.menu = menu
    }
    required init?(coder: NSCoder) { nil }
    @objc func choose(_ sender: NSMenuItem) { record("menu_choose", ["item": sender.title]) }
    func menuWillOpen(_ menu: NSMenu) {
        record("menu_open")
        // Holds the next menu open long enough for input from another process to arrive: either
        // before it shows (the app is busy opening it) or during tracking (busy while it is open).
        guard let stall = menuStall else { return }
        menuStall = nil
        record("menu_stall", ["phase": stall.phase, "ms": stall.ms])
        if stall.phase == "before" { usleep(useconds_t(stall.ms * 1000)); return }
        let timer = Timer(timeInterval: 0.02, repeats: false) { _ in usleep(useconds_t(stall.ms * 1000)) }
        RunLoop.current.add(timer, forMode: .eventTracking)
    }
    func menuDidClose(_ menu: NSMenu) { record("menu_close") }
    override func rightMouseDown(with event: NSEvent) { record("menu_right_down"); super.rightMouseDown(with: event) }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .group }
    override func accessibilityLabel() -> String? { "Context target" }
    override func draw(_ dirtyRect: NSRect) { NSColor.systemPink.withAlphaComponent(0.3).setFill(); bounds.fill() }
}

/// Records where the real pointer is at each press, as LibreOffice's VCL does (it reads
/// `NSEvent.mouseLocation`, not the event's location; native/PointerRoute.swift, GlobalPointerApps).
final class PointerProbe: NSView {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {
        let pointer = NSEvent.mouseLocation
        let height = NSScreen.screens.first?.frame.height ?? 0
        record("probe_down", ["pointer": ["x": Double(pointer.x), "y": Double(height - pointer.y)], "event": screenPoint(self, event)])
    }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .group }
    override func accessibilityLabel() -> String? { "Pointer probe" }
    override func draw(_ dirtyRect: NSRect) { NSColor.systemTeal.withAlphaComponent(0.3).setFill(); bounds.fill() }
}

/// A window of the app laid over the canvas (`cover on`), which records the clicks it takes.
final class CoverView: NSView {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) { record("cover_click", screenPoint(self, event)) }
    override func draw(_ dirtyRect: NSRect) { NSColor.systemOrange.withAlphaComponent(0.6).setFill(); bounds.fill() }
}

/// A focusable canvas without text APIs (like a slide or page canvas): keys and presses only.
final class Canvas: NSView {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    var keys = ""
    override var acceptsFirstResponder: Bool { true }
    override func keyDown(with event: NSEvent) { keys += event.characters ?? ""; record("canvas_key", ["characters": event.characters ?? ""]) }
    override func mouseDown(with event: NSEvent) { record("canvas_click", screenPoint(self, event)) }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { NSAccessibility.Role(rawValue: "AXLayoutArea") }
    override func accessibilityLabel() -> String? { "Canvas" }
    override func accessibilityPerformPress() -> Bool { record("canvas_press"); return true }
    override func draw(_ dirtyRect: NSRect) { NSColor.systemGray.withAlphaComponent(0.2).setFill(); bounds.fill() }
}

/// `menu-stall <before|during> <ms>`: stalls the next context menu once (see menuWillOpen).
var menuStall: (phase: String, ms: Int)?
/// Stalls the main thread once on the next insertion, by whichever path it arrives, so a test can
/// kill the worker while an Accessibility insert is in flight.
var stallNextInsertMs = 0
func stallIfRequested(_ path: String) {
    guard stallNextInsertMs > 0 else { return }
    let ms = stallNextInsertMs
    stallNextInsertMs = 0
    record("stall", ["ms": ms, "path": path])
    usleep(useconds_t(ms * 1000))
}
/// A button that refuses AXPress (the action fails) and records the pointer clicks it gets.
final class RefusingPress: NSView {
    let label: String
    let enabled: Bool
    init(frame: NSRect, label: String = "Refusing press", enabled: Bool = true) {
        self.label = label
        self.enabled = enabled
        super.init(frame: frame)
    }
    required init?(coder: NSCoder) { fatalError() }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .button }
    override func accessibilityLabel() -> String? { label }
    override func isAccessibilityEnabled() -> Bool { enabled }
    // AppKit answers AXPress with -25200 (kAXErrorFailure) when the press handler raises; returning
    // false still answers success (measured in the test VM, macOS 27).
    override func accessibilityPerformPress() -> Bool {
        NSException(name: .genericException, reason: "press refused", userInfo: nil).raise()
        return false
    }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) { record("refusing_click", ["label": label]) }
}
/// Lies over another element of the same window: a pointer click at that element's centre lands
/// here (the press fallback's hit test; review of 354cadd).
final class PressCover: NSView {
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .group }
    override func accessibilityLabel() -> String? { "Press cover" }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) { record("cover_click") }
}
/// Exits the app on mouse down: the click's mouse up finds the app gone.
final class QuitOnPressView: NSView {
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .group }
    override func accessibilityLabel() -> String? { "Quit on press" }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) { exit(0) }
}
/// A control that leaves the window when its Accessibility value is read: the reads after that one
/// find it destroyed (kAXErrorInvalidUIElement), as a replaced Electron button's did.
final class VanishingView: NSView {
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .staticText }
    override func accessibilityLabel() -> String? { "Replaced control" }
    override func accessibilityValue() -> Any? {
        removeFromSuperview()
        return "replaced"
    }
}
/// A checkbox Tab reaches without Full Keyboard Access (the suite's machine may have it off).
final class TabCheckbox: NSButton {
    override var canBecomeKeyView: Bool { true }
    override var acceptsFirstResponder: Bool { true }
}
final class FixtureTextView: NSTextView {
    override func setAccessibilitySelectedText(_ text: String?) { stallIfRequested("ax_selected_text"); super.setAccessibilitySelectedText(text) }
    override func setAccessibilityValue(_ value: Any?) { stallIfRequested("ax_value"); super.setAccessibilityValue(value) }
    override func insertText(_ string: Any, replacementRange: NSRange) { stallIfRequested("insert_text"); super.insertText(string, replacementRange: replacementRange) }
}

final class Fixture: NSObject, NSApplicationDelegate, NSTextViewDelegate, WKScriptMessageHandler, WKNavigationDelegate {
    var window: NSWindow!
    /// "form": a window with more rows than an action's element list shows, whose button opens a
    /// sheet (includeScreenshot lists the sheet's controls first; tool-loop.md, section 15).
    var formWindow: NSWindow?
    /// "row": 20 fields in one Tab order, as a spreadsheet row typed with \t (the Tab-row bench).
    var rowWindow: NSWindow?
    /// "replacer": Install replaces itself with Enable and a control that leaves the window while it
    /// is read, as Obsidian's button did during the paired read (smoke-2 5649b5ef).
    var replaceWindow: NSWindow?
    var replaceStack: NSStackView?
    var rowFields: [NSTextField] = []
    var detailsSheet: NSWindow?
    var followView: NSTextView!
    var explicitView: NSTextView!
    let field = NSTextField(string: "")
    let prefilled = NSTextField(string: "Keep this text")
    let secureField = NSSecureTextField(string: "hunter2")
    /// "tab-to checkbox": a control with a settable AXValue that is not text; a space toggles it.
    let tabCheckbox = TabCheckbox(checkboxWithTitle: "Tab checkbox", target: nil, action: nil)
    /// Lists AXPress but refuses it, and takes pointer clicks (smoke-2 878dd2c5, Disk Utility).
    let refusing = RefusingPress(frame: NSRect(x: 230, y: 480, width: 100, height: 22))
    let coveredRefusing = RefusingPress(frame: NSRect(x: 20, y: 455, width: 100, height: 20), label: "Covered refusing press")
    let disabledRefusing = RefusingPress(frame: NSRect(x: 130, y: 455, width: 100, height: 20), label: "Disabled refusing press", enabled: false)
    let canvas = Canvas(frame: NSRect(x: 0, y: 0, width: 10, height: 10))
    let probe = PointerProbe(frame: NSRect(x: 340, y: 190, width: 300, height: 80))
    var cover: NSWindow?
    var web: WKWebView!
    var webState: [String: Any] = [:]
    var dirty = role == "quit-dirty"
    var alertShown = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildMenu()
        // Fixture-only text replacement entry, so Text Replacement can be measured without
        // touching the user's own replacements (NSSpellChecker SPI found in AppKit; test only).
        let checker = NSSpellChecker.shared
        let selector = NSSelectorFromString("setAdditionalTextReplacementsDictionary:")
        if checker.responds(to: selector) { checker.perform(selector, with: ["zqx": "zebra quartz"]) }
        let area = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1400, height: 900)
        if role != "main" {
            window = NSWindow(contentRect: NSRect(x: area.minX + 120, y: area.minY + 120, width: 360, height: 160), styleMask: [.titled, .closable], backing: .buffered, defer: false)
            window.title = role == "quit-dirty" ? "Unsaved Document" : "Quit Fixture"
            window.isReleasedWhenClosed = false
            // An app that quits in the middle of a click (smoke-2 2c38b942, Automator).
            if role == "quit-clean" { window.contentView?.addSubview(QuitOnPressView(frame: NSRect(x: 20, y: 20, width: 200, height: 60))) }
            window.makeKeyAndOrderFront(nil)
            startTimer()
            return
        }
        window = RecordingWindow(contentRect: NSRect(x: area.minX + 40, y: max(area.minY, area.maxY - 720 - 40), width: 1000, height: 720), styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        window.title = "Native Actions Fixture"
        window.isReleasedWhenClosed = false
        let content = window.contentView!

        // Text views: one following the app's defaults at creation, one with flags set in code.
        followView = textView(name: "AppKit text view", frame: NSRect(x: 20, y: 600, width: 300, height: 90), content: content)
        explicitView = textView(name: "AppKit explicit view", frame: NSRect(x: 340, y: 600, width: 300, height: 90), content: content)
        explicitView.isAutomaticQuoteSubstitutionEnabled = true
        explicitView.isAutomaticDashSubstitutionEnabled = true
        explicitView.isAutomaticTextReplacementEnabled = true
        explicitView.isAutomaticSpellingCorrectionEnabled = true
        explicitView.isContinuousSpellCheckingEnabled = true
        for (item, name, y) in [(field, "AppKit text field", 560.0), (prefilled, "Prefilled field", 525.0)] {
            item.frame = NSRect(x: 20, y: y, width: 300, height: 26)
            item.setAccessibilityLabel(name)
            content.addSubview(item)
        }
        tabCheckbox.frame = NSRect(x: 20, y: 480, width: 200, height: 22)
        content.addSubview(tabCheckbox)
        content.addSubview(refusing)
        content.addSubview(coveredRefusing)
        content.addSubview(PressCover(frame: coveredRefusing.frame))
        content.addSubview(disabledRefusing)
        secureField.frame = NSRect(x: 340, y: 560, width: 300, height: 26)
        secureField.setAccessibilityLabel("Secret field")
        content.addSubview(secureField)
        canvas.frame = NSRect(x: 340, y: 470, width: 300, height: 80)
        content.addSubview(canvas)
        content.addSubview(probe)

        // Hover targets: each AppKit tracking-area activation, and a tool tip.
        for (index, item) in [("Hover always", NSTrackingArea.Options.activeAlways), ("Hover active app", .activeInActiveApp), ("Hover key window", .activeInKeyWindow)].enumerated() {
            content.addSubview(HoverView(frame: NSRect(x: 20 + CGFloat(index) * 105, y: 400, width: 95, height: 50), name: item.0, options: item.1))
        }
        let tip = NSButton(title: "Tool tip button", target: nil, action: nil)
        tip.frame = NSRect(x: 340, y: 410, width: 160, height: 30)
        tip.toolTip = "Fixture tool tip text"
        content.addSubview(tip)

        let pad = DragPad(frame: NSRect(x: 20, y: 200, width: 300, height: 180))
        content.addSubview(pad)
        content.addSubview(MenuTarget(frame: NSRect(x: 340, y: 300, width: 300, height: 80)))

        // WebKit fields and a hover target.
        let configuration = WKWebViewConfiguration()
        configuration.userContentController.add(self, name: "fixture")
        web = WKWebView(frame: NSRect(x: 660, y: 200, width: 320, height: 490), configuration: configuration)
        web.navigationDelegate = self
        web.loadHTMLString("""
        <html><body style="font: 14px -apple-system">
        <textarea id="ta" aria-label="WebKit textarea" rows="4" cols="30"></textarea>
        <div id="ce" contenteditable="true" aria-label="WebKit editable" style="border:1px solid #888; min-height:60px; margin-top:8px"></div>
        <div id="hv" aria-label="Web hover" style="margin-top:8px; height:60px; background:#cde">Web hover</div>
        <style>#hv:hover { background: #f80 }</style>
        <script>
        const post = (kind, extra) => window.webkit.messageHandlers.fixture.postMessage(Object.assign({kind}, extra || {}));
        for (const name of ['mouseover', 'mouseenter', 'mousemove', 'mouseleave']) document.getElementById('hv').addEventListener(name, () => post('web_' + name, {hover: document.getElementById('hv').matches(':hover')}));
        </script></body></html>
        """, baseURL: nil)
        content.addSubview(web)

        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(followView)
        startTimer()
    }
    /// Common modes: the state keeps updating during sheets, menu tracking and terminateLater.
    func startTimer() {
        let timer = Timer(timeInterval: 0.1, repeats: true) { [weak self] _ in self?.write() }
        RunLoop.main.add(timer, forMode: .common)
    }
    func textView(name: String, frame: NSRect, content: NSView) -> NSTextView {
        let scroll = NSScrollView(frame: frame)
        let view = FixtureTextView(frame: NSRect(origin: .zero, size: frame.size))
        view.delegate = self
        view.setAccessibilityLabel(name)
        scroll.documentView = view
        scroll.hasVerticalScroller = true
        content.addSubview(scroll)
        return view
    }
    func buildMenu() {
        let bar = NSMenu()
        let appItem = NSMenuItem()
        bar.addItem(appItem)
        let appMenu = NSMenu(title: "Fixture")
        appMenu.addItem(withTitle: "Quit Native Actions Fixture", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        NSApp.mainMenu = bar
    }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        record("should_terminate")
        guard dirty, let window = window else { return .terminateNow }
        let alert = NSAlert()
        alert.messageText = "Do you want to save the changes made to the document?"
        alert.informativeText = "Your changes will be lost if you don't save them."
        alert.addButton(withTitle: "Save")
        alert.addButton(withTitle: "Don't Save")
        alert.addButton(withTitle: "Cancel")
        alertShown = true
        alert.beginSheetModal(for: window) { response in
            self.alertShown = false
            record("save_prompt_answer", ["response": response.rawValue])
            NSApp.reply(toApplicationShouldTerminate: response == .alertSecondButtonReturn)
        }
        return .terminateLater
    }
    func textView(_ textView: NSTextView, shouldChangeTextIn affectedCharRange: NSRange, replacementString: String?) -> Bool {
        // What the app sees while the insert runs (a suspension is held only during it).
        record("insert_context", ["view": textView === followView ? "follow" : "explicit", "viewFlags": flags(textView),
                                  "freshViewFlags": flags(NSTextView(frame: NSRect(x: 0, y: 0, width: 10, height: 10))),
                                  "spellChecker": ["quote": NSSpellChecker.isAutomaticQuoteSubstitutionEnabled, "dash": NSSpellChecker.isAutomaticDashSubstitutionEnabled,
                                                   "replacement": NSSpellChecker.isAutomaticTextReplacementEnabled, "spelling": NSSpellChecker.isAutomaticSpellingCorrectionEnabled]])
        stallIfRequested("should_change")
        return true
    }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let kind = body["kind"] as? String else { return }
        if kind == "web_state" { webState = body } else { record(kind, body) }
    }
    func flags(_ view: NSTextView) -> [String: Bool] {
        ["quote": view.isAutomaticQuoteSubstitutionEnabled, "dash": view.isAutomaticDashSubstitutionEnabled, "replacement": view.isAutomaticTextReplacementEnabled,
         "spelling": view.isAutomaticSpellingCorrectionEnabled]
    }
    func command(_ text: String) {
        let parts = text.split(separator: " ", maxSplits: 1).map(String.init)
        let argument = parts.count > 1 ? parts[1] : ""
        switch parts.first ?? "" {
        case "focus":
            switch argument {
            case "follow": window.makeFirstResponder(followView)
            case "explicit": window.makeFirstResponder(explicitView)
            case "field": window.makeFirstResponder(field)
            case "prefilled": window.makeFirstResponder(prefilled)
            case "secure": window.makeFirstResponder(secureField)
            case "canvas": window.makeFirstResponder(canvas)
            case "none": window.makeFirstResponder(nil)
            case "web-ta", "web-ce":
                window.makeFirstResponder(web)
                web.evaluateJavaScript("document.getElementById('\(argument == "web-ta" ? "ta" : "ce")').focus()")
            default: break
            }
        case "cover":
            // cover on|off: a window of this app over the canvas, ordered above the main window.
            cover?.close(); cover = nil
            if argument == "on" {
                let rect = window.convertToScreen(canvas.convert(canvas.bounds, to: nil)).insetBy(dx: -20, dy: -20)
                // Titled, so Accessibility lists it as one of the app's windows (the click routing
                // only considers those).
                let other = NSWindow(contentRect: rect, styleMask: [.titled], backing: .buffered, defer: false)
                other.title = "Cover"
                other.isReleasedWhenClosed = false
                other.contentView = CoverView(frame: NSRect(origin: .zero, size: rect.size))
                other.orderFront(nil)
                cover = other
            }
        case "tab-to":
            // tab-to <prefilled|secure|checkbox|none>: where Tab from the text field goes.
            field.nextKeyView = argument == "prefilled" ? prefilled : argument == "secure" ? secureField : argument == "checkbox" ? tabCheckbox : nil
        case "clear":
            followView.string = ""; explicitView.string = ""; field.stringValue = ""; prefilled.stringValue = "Keep this text"; tabCheckbox.state = .off
            web.evaluateJavaScript("document.getElementById('ta').value=''; document.getElementById('ce').innerText=''")
            canvas.keys = ""
            events.removeAll()
        case "stall": stallNextInsertMs = Int(argument) ?? 0
        case "menu-stall":
            let words = argument.split(separator: " ").map(String.init)
            menuStall = (words.first ?? "before", Int(words.last ?? "") ?? 0)
        case "fill":
            // fill <follow|web-ta> <count>: that many characters of known content.
            let words = argument.split(separator: " ").map(String.init)
            let text = String(repeating: "abcdefghij", count: ((Int(words.last ?? "") ?? 0) + 9) / 10).prefix(Int(words.last ?? "") ?? 0)
            if words.first == "web-ta" { web.evaluateJavaScript("document.getElementById('ta').value='\(text)'") } else { followView.string = String(text) }
        case "dirty": dirty = true
        case "row":
            guard rowWindow == nil else { break }
            let row = NSWindow(contentRect: NSRect(x: 100, y: 100, width: 220, height: 640), styleMask: [.titled], backing: .buffered, defer: false)
            row.isReleasedWhenClosed = false
            row.title = "Tab Row"
            let stack = NSStackView()
            stack.orientation = .vertical
            stack.spacing = 4
            rowFields = (1...20).map { index in
                let cell = NSTextField(string: "")
                cell.setAccessibilityLabel("Row cell \(index)")
                cell.widthAnchor.constraint(equalToConstant: 180).isActive = true
                return cell
            }
            for (index, cell) in rowFields.enumerated() {
                stack.addArrangedSubview(cell)
                if index > 0 { rowFields[index - 1].nextKeyView = cell }
            }
            row.contentView = stack
            rowWindow = row
            row.makeKeyAndOrderFront(nil)
            row.makeFirstResponder(rowFields[0])
        case "replacer":
            guard replaceWindow == nil else { break }
            let window = NSWindow(contentRect: NSRect(x: 160, y: 160, width: 260, height: 140), styleMask: [.titled], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.title = "Replace Window"
            let stack = NSStackView()
            stack.orientation = .vertical
            stack.addArrangedSubview(NSButton(title: "Install", target: self, action: #selector(replaceInstall(_:))))
            window.contentView = stack
            replaceWindow = window
            replaceStack = stack
            window.makeKeyAndOrderFront(nil)
        case "closereplacer":
            replaceWindow?.close(); replaceWindow = nil; replaceStack = nil
        case "closerow":
            rowWindow?.close(); rowWindow = nil; rowFields = []
        case "form":
            guard formWindow == nil else { break }
            let form = NSWindow(contentRect: NSRect(x: 120, y: 80, width: 360, height: 1000), styleMask: [.titled], backing: .buffered, defer: false)
            form.isReleasedWhenClosed = false
            form.title = "Long Form"
            let stack = NSStackView()
            stack.orientation = .vertical
            stack.alignment = .leading
            stack.spacing = 2
            stack.addArrangedSubview(NSButton(title: "Open Details", target: self, action: #selector(openDetails)))
            for row in 1...45 { stack.addArrangedSubview(NSTextField(labelWithString: "Form row \(row)")) }
            form.contentView = stack
            formWindow = form
            form.makeKeyAndOrderFront(nil)
        case "closeform":
            if let sheet = detailsSheet { formWindow?.endSheet(sheet) }
            detailsSheet = nil
            formWindow?.close(); formWindow = nil
        default: break
        }
    }
    @objc func replaceInstall(_ sender: NSButton) {
        guard let stack = replaceStack else { return }
        stack.removeArrangedSubview(sender); sender.removeFromSuperview()
        stack.addArrangedSubview(NSButton(title: "Enable", target: nil, action: nil))
        stack.addArrangedSubview(VanishingView(frame: NSRect(x: 0, y: 0, width: 200, height: 20)))
        record("replaced")
    }
    @objc func openDetails() {
        guard let form = formWindow, detailsSheet == nil else { return }
        let sheet = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 300, height: 120), styleMask: [.titled], backing: .buffered, defer: false)
        let stack = NSStackView()
        stack.orientation = .vertical
        stack.addArrangedSubview(NSTextField(labelWithString: "Details sheet"))
        stack.addArrangedSubview(NSButton(title: "Details OK", target: nil, action: nil))
        stack.addArrangedSubview(NSButton(title: "Details Cancel", target: nil, action: nil))
        sheet.contentView = stack
        detailsSheet = sheet
        form.beginSheet(sheet)
        record("details_opened")
    }
    func write() {
        if let text = try? String(contentsOfFile: statePath + ".cmd", encoding: .utf8), !text.isEmpty {
            try? FileManager.default.removeItem(atPath: statePath + ".cmd")
            for line in text.split(separator: "\n") { command(String(line)) }
        }
        // Page timers are throttled in a background window; ask the page from this timer instead.
        if role == "main", web != nil {
            web.evaluateJavaScript("({ta: document.getElementById('ta').value, ce: document.getElementById('ce').innerText, hovered: document.getElementById('hv').matches(':hover'), focused: document.activeElement && document.activeElement.id})") { [weak self] value, _ in
                if let value = value as? [String: Any] { self?.webState = value }
            }
        }
        let fresh = NSTextView(frame: NSRect(x: 0, y: 0, width: 10, height: 10))
        var state: [String: Any] = ["pid": Int(getpid()), "role": role, "active": NSApp.isActive, "events": events, "alertShown": alertShown, "dirty": dirty,
            "replacer": replaceWindow != nil, "replaced": replaceStack.map { $0.arrangedSubviews.contains { ($0 as? NSButton)?.title == "Enable" } } ?? false,
            "formWindow": formWindow != nil, "detailsSheet": detailsSheet != nil, "row": rowFields.map(\.stringValue),
            "spellChecker": ["quote": NSSpellChecker.isAutomaticQuoteSubstitutionEnabled, "dash": NSSpellChecker.isAutomaticDashSubstitutionEnabled,
                             "replacement": NSSpellChecker.isAutomaticTextReplacementEnabled, "spelling": NSSpellChecker.isAutomaticSpellingCorrectionEnabled],
            "freshViewFlags": flags(fresh)]
        if role == "main" {
            state["follow"] = followView.string
            state["explicit"] = explicitView.string
            state["field"] = field.stringValue
            state["prefilled"] = prefilled.stringValue
            state["canvasKeys"] = canvas.keys
            state["secureUnchanged"] = secureField.stringValue == "hunter2"
            state["checkbox"] = tabCheckbox.state == .on
            state["mainWindowNumber"] = window.windowNumber
            state["coverWindowNumber"] = cover?.windowNumber ?? 0
            // The field being edited is the field editor's delegate.
            let responder = window.firstResponder
            let editing = (responder as? NSTextView)?.delegate as? NSTextField
            state["focus"] = editing === field || responder === field ? "field" : editing === prefilled || responder === prefilled ? "prefilled" : responder.map { String(describing: type(of: $0)) } ?? "none"
            state["followFlags"] = flags(followView)
            state["explicitFlags"] = flags(explicitView)
            state["web"] = webState
            state["firstResponder"] = String(describing: type(of: window.firstResponder as Any))
            state["windowFrame"] = ["x": window.frame.minX, "y": window.frame.minY, "width": window.frame.width, "height": window.frame.height]
        }
        if let data = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]) {
            try? data.write(to: URL(fileURLWithPath: statePath + ".tmp"))
            rename(statePath + ".tmp", statePath)
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let fixture = Fixture()
app.delegate = fixture
app.run()
