// Fixture for e2e/ax-actions.ts: a scroll view with a known document size and row markers, and
// menus whose commands and validations record the context they ran in (active app, key window).
// Usage: macos-computer-use-fixture-ax-actions <state.json>; commands arrive in <state.json>.cmd.
import AppKit
import Foundation

let statePath = CommandLine.arguments.dropFirst().first
var invocations: [[String: Any]] = []
var validations: [[String: Any]] = []
var validationTotal = 0
var menuEvents: [[String: Any]] = []
var keyEvents: [[String: Any]] = []
var contextEnabled = false
var trackingMenus = 0
let started = Date()
func now() -> Double { (Date().timeIntervalSince(started) * 1000).rounded() }
func context() -> [String: Any] {
    ["active": NSApp.isActive, "keyWindow": NSApp.keyWindow != nil, "mainWindow": NSApp.mainWindow != nil, "tracking": trackingMenus > 0, "t": now()]
}

final class FlippedView: NSView { override var isFlipped: Bool { true } }

/// A custom-drawn row marker that implements AXScrollToVisible, as an app adopting the public
/// macOS 26 action would. Stock AppKit labels (the other rows) expose no scroll action.
final class RevealableRow: NSView {
    let text: String
    init(frame: NSRect, text: String) { self.text = text; super.init(frame: frame) }
    required init?(coder: NSCoder) { nil }
    override var isFlipped: Bool { true }
    override func draw(_ dirtyRect: NSRect) { (text as NSString).draw(at: NSPoint(x: 2, y: 2), withAttributes: [.font: NSFont.systemFont(ofSize: 13)]) }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .staticText }
    override func accessibilityIdentifier() -> String { text }
    override func accessibilityValue() -> Any? { text }
    override func accessibilityActionNames() -> [NSAccessibility.Action] { [NSAccessibility.Action(rawValue: "AXScrollToVisible")] }
    override func accessibilityPerformAction(_ action: NSAccessibility.Action) {
        guard action.rawValue == "AXScrollToVisible" else { return }
        scrollToVisible(bounds)
        Fixture.shared.invoked("scrollToVisible:\(text)", nil)
    }
}

/// Records and labels each real first click, including clicks while inactive.
final class FirstClickField: NSTextField {
    var clicks = 0
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {
        clicks += 1
        setAccessibilityLabel("Fixture field \(clicks)")
        Fixture.shared.record()
        super.mouseDown(with: event)
    }
}
// This fixture-only callback changes the title after AX has read the shortcut character.
// The Rust preparer already retained the old title by then; its pre-press recheck must see
// the change. The returned key remains unchanged, so key-only validation would dispatch.
final class ShortcutSwapItem: NSMenuItem {
    override func accessibilityAttributeValue(_ attribute: NSAccessibility.Attribute) -> Any? {
        let value = super.accessibilityAttributeValue(attribute)
        if attribute.rawValue == "AXMenuItemCmdChar" { Fixture.shared.swapAfterShortcutRead() }
        return value
    }
}

final class FixtureWindow: NSWindow {
    @objc func windowCommand(_ sender: Any?) { Fixture.shared.invoked("window", sender) }
    @objc func contextCommand(_ sender: Any?) { Fixture.shared.invoked("context", sender) }
    override func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
        let result: Bool
        switch menuItem.action {
        case #selector(contextCommand(_:)): result = contextEnabled
        case #selector(windowCommand(_:)): result = true
        default: return super.validateMenuItem(menuItem)
        }
        validationTotal += 1
        validations.append(context().merging(["item": menuItem.title, "result": result, "by": "window"]) { a, _ in a })
        validations = Array(validations.suffix(200))
        Fixture.shared.scheduleRecord()
        return result
    }
}

final class Fixture: NSObject, NSApplicationDelegate, NSMenuDelegate, NSMenuItemValidation {
    static let shared = Fixture()
    var window: FixtureWindow!
    let scroll = NSScrollView()
    let plain = NSScrollView()
    let field = FirstClickField(string: "hello world")
    let checkbox = NSButton(checkboxWithTitle: "Context enabled", target: nil, action: nil)
    var previous = ""
    var pending = false
    var commandReceipt = ""

    func item(_ title: String, _ action: Selector, _ key: String, _ modifiers: NSEvent.ModifierFlags, target: AnyObject?) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
        item.keyEquivalentModifierMask = modifiers
        item.target = target
        return item
    }
    func applicationDidFinishLaunching(_ notification: Notification) {
        let bar = NSMenu()
        let appItem = NSMenuItem()
        let appMenu = NSMenu(title: "AX Actions Fixture")
        appMenu.addItem(withTitle: "Quit AX Actions Fixture", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        bar.addItem(appItem)
        let actionsItem = NSMenuItem(title: "Actions", action: nil, keyEquivalent: "")
        let actions = NSMenu(title: "Actions")
        actions.delegate = self
        actions.addItem(item("Delegate Command", #selector(delegateCommand(_:)), "j", [.command], target: self))
        actions.addItem(item("Window Command", #selector(FixtureWindow.windowCommand(_:)), "u", [.command], target: nil))
        actions.addItem(item("Context Command", #selector(FixtureWindow.contextCommand(_:)), "y", [.command, .shift], target: nil))
        actions.addItem(item("Disabled Command", #selector(disabledCommand(_:)), "d", [.command, .option], target: self))
        actions.addItem(item("Arrow Command", #selector(arrowCommand(_:)), String(UnicodeScalar(UInt16(NSRightArrowFunctionKey))!), [.command, .control], target: self))
        actions.addItem(item("Uppercase Field", #selector(NSResponder.uppercaseWord(_:)), "u", [.command, .shift], target: nil))
        // An upper-case key equivalent implies Shift in AppKit (this is ⇧⌘K, not ⌘K).
        actions.addItem(item("Upper Key Command", #selector(upperKeyCommand(_:)), "K", [.command], target: self))
        // A two-keystroke chord written into the title, as Electron does ("Color Theme [⌘K ⌘T]" in
        // VS Code); an NSMenu key equivalent holds one keystroke.
        actions.addItem(item("Chord Command [⌘K ⌘J]", #selector(chordCommand(_:)), "", [], target: self))
        // An item and its Option alternate with the same title (Keynote's two "New…").
        actions.addItem(item("Twin Command", #selector(twinCommand(_:)), "t", [.command], target: self))
        swapItem = ShortcutSwapItem(title: "Swap Command", action: #selector(swapCommand(_:)), keyEquivalent: "e")
        swapItem.keyEquivalentModifierMask = [.command, .shift]
        swapItem.target = self
        actions.addItem(swapItem)
        let alternate = item("Twin Command", #selector(twinAlternate(_:)), "t", [.command, .option], target: self)
        alternate.isAlternate = true
        actions.addItem(alternate)
        actions.addItem(.separator())
        let more = NSMenuItem(title: "More", action: nil, keyEquivalent: "")
        let moreMenu = NSMenu(title: "More")
        moreMenu.delegate = self
        moreMenu.addItem(item("Nested Command", #selector(nestedCommand(_:)), "n", [.command, .option], target: self))
        more.submenu = moreMenu
        actions.addItem(more)
        // Opt-in Rust menu probes leave the legacy suite's menu contract unchanged.
        if CommandLine.arguments.contains("--rust-menu-probes") {
            for _ in 0..<2 { actions.addItem(item("Duplicate Command", #selector(delegateCommand(_:)), "", [], target: self)) }
            let checked = item("Checked Command", #selector(delegateCommand(_:)), "", [], target: self)
            checked.state = .on
            actions.addItem(checked)
            actions.addItem(item("Activating Command", #selector(activatingCommand(_:)), "", [], target: self))
            let services = NSMenuItem(title: "Services localisés", action: nil, keyEquivalent: "")
            let servicesMenu = NSMenu(title: "Services localisés")
            servicesMenu.addItem(item("Protected Command", #selector(delegateCommand(_:)), "", [], target: self))
            services.submenu = servicesMenu
            appMenu.addItem(services)
            #if MCU_RUST_MENU_PROBES
            RustMenuProbes.shared.install(bar)
            #endif
        }
        actionsItem.submenu = actions
        bar.addItem(actionsItem)
        NSApp.mainMenu = bar
        NotificationCenter.default.addObserver(forName: NSMenu.didBeginTrackingNotification, object: nil, queue: .main) { [weak self] _ in
            trackingMenus += 1; menuEvents.append(context().merging(["event": "beginTracking"]) { a, _ in a }); self?.scheduleRecord()
        }
        NotificationCenter.default.addObserver(forName: NSMenu.didEndTrackingNotification, object: nil, queue: .main) { [weak self] _ in
            trackingMenus = max(0, trackingMenus - 1); menuEvents.append(context().merging(["event": "endTracking"]) { a, _ in a }); self?.scheduleRecord()
        }

        // With several displays, open on one the user's pointer is not on, to stay out of their way.
        let mouse = NSEvent.mouseLocation
        let screen = NSScreen.screens.count > 1 ? NSScreen.screens.first { !NSMouseInRect(mouse, $0.frame, false) } : nil
        let area = (screen ?? NSScreen.main)?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1200, height: 800)
        window = FixtureWindow(contentRect: NSRect(x: area.minX + 60, y: max(area.minY, area.maxY - 470 - 80), width: 760, height: 470), styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        window.title = "AX Actions Fixture"
        guard let content = window.contentView else { return }
        field.frame = NSRect(x: 20, y: 420, width: 300, height: 26)
        field.setAccessibilityLabel("Fixture field")
        content.addSubview(field)
        checkbox.frame = NSRect(x: 340, y: 420, width: 170, height: 26)
        checkbox.target = self
        checkbox.action = #selector(toggleContext(_:))
        content.addSubview(checkbox)
        scroll.frame = NSRect(x: 20, y: 20, width: 440, height: 380)
        scroll.hasVerticalScroller = true
        scroll.hasHorizontalScroller = true
        scroll.autohidesScrollers = false
        scroll.borderType = .bezelBorder
        scroll.setAccessibilityLabel("Rows scroll area")
        let document = FlippedView(frame: NSRect(x: 0, y: 0, width: 1600, height: 4000))
        document.setAccessibilityLabel("Rows document")
        for row in 0..<100 {
            let frame = NSRect(x: 12, y: CGFloat(row) * 40 + 10, width: 180, height: 20)
            if row % 10 == 7 { document.addSubview(RevealableRow(frame: frame, text: "Row \(row)")); continue }
            let label = NSTextField(labelWithString: "Row \(row)")
            label.frame = frame
            document.addSubview(label)
        }
        let far = NSTextField(labelWithString: "Far Right Marker")
        far.frame = NSRect(x: 1400, y: 2010, width: 180, height: 20)
        document.addSubview(far)
        scroll.documentView = document
        content.addSubview(scroll)
        // A non-flipped document: AppKit's y axis grows upward, so value 0 must still mean "top".
        plain.frame = NSRect(x: 480, y: 20, width: 260, height: 380)
        plain.hasVerticalScroller = true
        plain.autohidesScrollers = false
        plain.borderType = .bezelBorder
        plain.setAccessibilityLabel("Plain scroll area")
        let plainDocument = NSView(frame: NSRect(x: 0, y: 0, width: 240, height: 2000))
        for row in 0..<50 {
            let label = NSTextField(labelWithString: "Plain \(row)")
            label.frame = NSRect(x: 12, y: 2000 - CGFloat(row + 1) * 40 + 10, width: 180, height: 20)
            plainDocument.addSubview(label)
        }
        plain.documentView = plainDocument
        content.addSubview(plain)
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(field)
        _ = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp]) { [weak self] event in
            keyEvents.append(["keyCode": Int(event.keyCode), "type": event.type.rawValue, "t": now()])
            keyEvents = Array(keyEvents.suffix(100))
            self?.scheduleRecord()
            return event
        }
        Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in self?.record() }
        record()
    }
    func invoked(_ name: String, _ sender: Any?) {
        invocations.append(context().merging(["name": name, "sender": sender is NSMenuItem ? "menuItem" : String(describing: type(of: sender))]) { a, _ in a })
        invocations = Array(invocations.suffix(100))
        record()
    }
    @objc func delegateCommand(_ sender: Any?) { invoked("delegate", sender) }
    @objc func activatingCommand(_ sender: Any?) {
        invoked("activating", sender)
        #if MCU_RUST_MENU_PROBES
        if CommandLine.arguments.contains("--rust-menu-probes") {
            RustMenuProbes.shared.requestActivation()
            return
        }
        #endif
        DispatchQueue.main.async { NSApp.activate(ignoringOtherApps: true) }
    }
    @objc func disabledCommand(_ sender: Any?) { invoked("disabled", sender) }
    @objc func arrowCommand(_ sender: Any?) { invoked("arrow", sender) }
    @objc func nestedCommand(_ sender: Any?) { invoked("nested", sender) }
    @objc func upperKeyCommand(_ sender: Any?) { invoked("upperKey", sender) }
    @objc func chordCommand(_ sender: Any?) { invoked("chord", sender) }
    @objc func twinCommand(_ sender: Any?) { invoked("twin", sender) }
    @objc func swapCommand(_ sender: Any?) { invoked("swap", sender) }
    var swapItem = NSMenuItem()
    var swapArmed = false
    var swapTriggered = false
    func swapAfterShortcutRead() {
        guard swapArmed else { return }
        swapArmed = false
        swapTriggered = true
        swapItem.title = "Swapped Command"
        scheduleRecord()
    }
    @objc func twinAlternate(_ sender: Any?) { invoked("twinAlternate", sender) }
    @objc func toggleContext(_ sender: Any?) { contextEnabled = checkbox.state == .on; record() }
    func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
        let result = menuItem.action != #selector(disabledCommand(_:))
        validationTotal += 1
        validations.append(context().merging(["item": menuItem.title, "result": result, "by": "delegate"]) { a, _ in a })
        validations = Array(validations.suffix(200))
        scheduleRecord()
        return result
    }
    func menuNeedsUpdate(_ menu: NSMenu) { menuEvents.append(context().merging(["event": "needsUpdate", "menu": menu.title]) { a, _ in a }); scheduleRecord() }
    func menuWillOpen(_ menu: NSMenu) { menuEvents.append(context().merging(["event": "willOpen", "menu": menu.title]) { a, _ in a }); scheduleRecord() }
    func menuDidClose(_ menu: NSMenu) { menuEvents.append(context().merging(["event": "didClose", "menu": menu.title]) { a, _ in a }); scheduleRecord() }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func scheduleRecord() {
        guard !pending else { return }
        pending = true
        DispatchQueue.main.async { [weak self] in self?.pending = false; self?.record() }
    }
    func record() {
        guard let statePath = statePath else { return }
        if let text = try? String(contentsOfFile: statePath + ".cmd", encoding: .utf8), !text.isEmpty {
            try? FileManager.default.removeItem(atPath: statePath + ".cmd")
            for line in text.split(separator: "\n") {
                let parts = line.split(separator: " ").map(String.init)
                switch parts.first {
                case "context": contextEnabled = parts.dropFirst().first == "on"; checkbox.state = contextEnabled ? .on : .off
                case "scroll":
                    let point = NSPoint(x: Double(parts[1]) ?? 0, y: Double(parts[2]) ?? 0)
                    let view = parts.count > 3 && parts[3] == "plain" ? plain : scroll
                    view.contentView.scroll(to: point); view.reflectScrolledClipView(view.contentView)
                case "field": field.stringValue = parts.dropFirst().joined(separator: " "); window.makeFirstResponder(field)
                case "blur": window.makeFirstResponder(nil)
                case "movewindow":
                    // "movewindow <dx>": the window moves right by dx points, as one the app moves itself.
                    let dx = parts.count > 1 ? CGFloat(Double(parts[1]) ?? 0) : 0
                    window.setFrameOrigin(NSPoint(x: window.frame.minX + dx, y: window.frame.minY))
                case "clear":
                    invocations.removeAll(); validations.removeAll(); menuEvents.removeAll()
                    commandReceipt = parts.dropFirst().first ?? ""
                case "snapshot": commandReceipt = parts.dropFirst().first ?? ""
                case "menu-probe":
                    #if MCU_RUST_MENU_PROBES
                    RustMenuProbes.shared.arm(parts.dropFirst().first ?? "normal")
                    #else
                    break
                    #endif
                case "swap":
                    if parts.dropFirst().first == "arm" {
                        swapItem.title = "Swap Command"; swapTriggered = false; swapArmed = true
                    } else { swapArmed = false; swapItem.title = "Swap Command" }
                default: break
                }
            }
        }
        func geometry(_ view: NSScrollView) -> [String: Any] {
            let clip = view.contentView.bounds
            let documentSize = view.documentView?.frame.size ?? .zero
            return ["x": clip.origin.x, "y": clip.origin.y, "visibleWidth": clip.width, "visibleHeight": clip.height,
                    "documentWidth": documentSize.width, "documentHeight": documentSize.height, "flipped": view.documentView?.isFlipped ?? false,
                    "verticalKnob": view.verticalScroller?.doubleValue ?? -1, "horizontalKnob": view.horizontalScroller?.doubleValue ?? -1,
                    "scrollerStyle": view.scrollerStyle == .overlay ? "overlay" : "legacy"]
        }
        let editing = (window.firstResponder as? NSTextView)?.delegate as? NSTextField
        let state: [String: Any] = [
            "fieldClicks": field.clicks, "fieldFocused": editing === field || window.firstResponder === field,
            "pid": Int(getpid()), "active": NSApp.isActive, "keyWindow": window.isKeyWindow, "mainWindow": window.isMainWindow,
            "contextEnabled": contextEnabled, "field": field.stringValue, "tracking": trackingMenus > 0,
            "swapArmed": swapArmed, "swapTriggered": swapTriggered, "swapTitle": swapItem.title,
            "scroll": geometry(scroll), "plain": geometry(plain),
            "invocations": invocations, "validations": validations, "validationTotal": validationTotal,
            "commandReceipt": commandReceipt, "menuEvents": menuEvents, "keyEvents": keyEvents,
        ]
        #if MCU_RUST_MENU_PROBES
        let output = state.merging(RustMenuProbes.shared.state) { _, probe in probe }
        #else
        let output = state
        #endif
        if let bytes = try? JSONSerialization.data(withJSONObject: output, options: [.sortedKeys]), let text = String(data: bytes, encoding: .utf8), text != previous {
            do { try bytes.write(to: URL(fileURLWithPath: statePath), options: .atomic); previous = text } catch {}
        }
    }
}

final class FixtureApplication: NSApplication {}
let app = FixtureApplication.shared
app.delegate = Fixture.shared
app.setActivationPolicy(.regular)
app.run()
