import AppKit
import Foundation
@_silgen_name("fixture_beep_count") func fixtureBeepCount() -> UInt32

var receivedEvents: [[String: Any]] = []
// AppKit plays the alert sound for a key nothing handles through noResponder(for: keyDown:), and
// calls inside system frameworks bypass the NSBeep interposer. Count those here and stay silent.
var unhandledKeyDowns: UInt32 = 0
final class FixtureApplication: NSApplication {
    override func noResponder(for eventSelector: Selector) { if eventSelector == #selector(NSResponder.keyDown(with:)) { unhandledKeyDowns += 1 } }
}
final class DiagnosticWindow: NSWindow {
    override func noResponder(for eventSelector: Selector) { if eventSelector == #selector(NSResponder.keyDown(with:)) { unhandledKeyDowns += 1 } }
    override func sendEvent(_ event: NSEvent) {
        if [.leftMouseDown,.leftMouseUp,.leftMouseDragged].contains(event.type),let file=CommandLine.arguments.dropFirst().first {
            let entry:[String:Any]=["type":event.type.rawValue,"x":event.locationInWindow.x,"y":event.locationInWindow.y,"flags":event.modifierFlags.rawValue,"time":event.timestamp]
            if let data=try? JSONSerialization.data(withJSONObject:entry), let handle=FileHandle(forWritingAtPath:file+".mouse.jsonl") {try? handle.seekToEnd();try? handle.write(contentsOf:data+Data([10]));try? handle.close()}
            else if let data=try? JSONSerialization.data(withJSONObject:entry){try? (data+Data([10])).write(to:URL(fileURLWithPath:file+".mouse.jsonl"))}
        }
        if [.leftMouseDown, .leftMouseUp, .scrollWheel].contains(event.type) {
            var entry: [String: Any] = ["type": event.type.rawValue,"x": event.locationInWindow.x,"y": event.locationInWindow.y,"window":event.windowNumber,"active":NSApp.isActive,"keyWindow":isKeyWindow,"deltaY":event.type == .scrollWheel ? event.scrollingDeltaY : 0]
            // Scroll direction evidence: what AppKit delivered, and the raw CG point delta and
            // "direction inverted from device" flag (field 137) it was built from.
            if event.type == .scrollWheel, let cg = event.cgEvent {
                entry["deltaX"] = event.scrollingDeltaX
                entry["inverted"] = event.isDirectionInvertedFromDevice
                entry["cgDeltaY"] = cg.getIntegerValueField(.scrollWheelEventPointDeltaAxis1)
                entry["cgInverted"] = CGEventField(rawValue: 137).map { cg.getIntegerValueField($0) } ?? -1
                entry["phase"] = event.phase.rawValue
                entry["momentum"] = event.momentumPhase.rawValue
            }
            receivedEvents.append(entry)
            receivedEvents = Array(receivedEvents.suffix(40))
        }
        if [.keyDown, .keyUp, .flagsChanged].contains(event.type) {
            receivedEvents.append(["type": event.type.rawValue, "key": event.keyCode, "flags": event.modifierFlags.rawValue, "active": NSApp.isActive, "keyWindow": isKeyWindow])
            receivedEvents = Array(receivedEvents.suffix(40))
        }
        super.sendEvent(event)
    }
}

final class PasteFixtureView: NSTextView {
    var pasteMode = "normal"
    var pasteCalls = 0
    var drip: Timer?
    override func paste(_ sender: Any?) {
        pasteCalls += 1
        if pasteMode == "ignore" { return }
        if pasteMode == "delayed" {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in self?.deliverPaste() }
        } else { deliverPaste() }
    }
    func deliverPaste() {
        super.paste(nil)
        if pasteMode == "drip" {
            // Longer than the worker's 5 s settle limit, so the paste is refused as never quiet.
            var remaining = 80
            drip?.invalidate()
            drip = Timer.scheduledTimer(withTimeInterval: 0.08, repeats: true) { [weak self] timer in
                guard let self = self else { timer.invalidate(); return }
                self.textStorage?.append(NSAttributedString(string: "."))
                NSAccessibility.post(element: self, notification: .valueChanged)
                remaining -= 1
                if remaining == 0 { timer.invalidate(); self.drip = nil }
            }
        }
    }
}

/// A spreadsheet-like grid: one view whose Accessibility children are its cells, each a text field
/// titled with its address, as LibreOffice Calc lists the visible cells of a sheet.
final class GridView: NSView {
    var cells: [NSAccessibilityElement] = []
    func fill(columns: Int, rows: Int) {
        let width = bounds.width / CGFloat(columns), height = bounds.height / CGFloat(rows)
        cells = (0..<rows).flatMap { row in (0..<columns).map { column -> NSAccessibilityElement in
            let letters = column < 26 ? String(UnicodeScalar(65 + column)!) : "A" + String(UnicodeScalar(65 + column - 26)!)
            let cell = NSAccessibilityElement.element(withRole: .textField, frame: .zero, label: nil, parent: self) as! NSAccessibilityElement
            cell.setAccessibilityTitle("\(letters)\(row + 1)")
            cell.setAccessibilityFrameInParentSpace(NSRect(x: CGFloat(column) * width, y: bounds.height - CGFloat(row + 1) * height, width: width, height: height))
            return cell
        } }
    }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .table }
    override func accessibilityLabel() -> String? { "Sheet Grid" }
    override func accessibilityChildren() -> [Any]? { cells }
    override func draw(_ dirtyRect: NSRect) { NSColor.white.setFill(); bounds.fill() }
}

final class Fixture: NSObject, NSApplicationDelegate, NSTextFieldDelegate {
    var window: NSWindow!
    let status = NSTextField(labelWithString: "Clicks: 0")
    let field = NSTextField(string: "initial value")
    let secure = NSSecureTextField(string: "")
    let rich = PasteFixtureView(frame: NSRect(x: 0, y: 0, width: 600, height: 80))
    let scroll = NSScrollView()
    let slider = NSSlider(value: 25, minValue: 0, maxValue: 100, target: nil, action: nil)
    let stepper = NSStepper()
    var clicks = 0
    var animation: Timer?
    var animationFrame = 0
    var secondaryWindow: NSWindow?
    var gridWindow: NSWindow?
    var slowWindow: NSWindow?
    var nanWindow: NSWindow?
    var sheet: NSWindow?
    var sheetFill: Timer?
    var sheetList: CountedStack?
    /// Files LaunchServices asked this app to open (macos_start_app open).
    var opened: [String] = []
    let statePath = CommandLine.arguments.dropFirst().first
    var previous = ""

    func application(_ application: NSApplication, open urls: [URL]) { opened += urls.map(\.path); record() }
    func applicationDidFinishLaunching(_ notification: Notification) {
        let menu = NSMenu()
        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Quit", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        menu.addItem(appItem)
        let editItem = NSMenuItem(title: "Edit", action: nil, keyEquivalent: "")
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editItem.submenu = editMenu
        menu.addItem(editItem)
        app.mainMenu = menu
        window = DiagnosticWindow(contentRect: NSRect(x: 140, y: 120, width: 680, height: 640), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = "macOS Computer Use MCP E2E"
        guard let content = window.contentView else { return }
        let heading = NSTextField(labelWithString: "Independent macos-computer-use fixture")
        heading.font = .boldSystemFont(ofSize: 20)
        heading.frame = NSRect(x: 24, y: 580, width: 630, height: 30)
        heading.autoresizingMask = [.minYMargin]
        content.addSubview(heading)
        let button = NSButton(title: "Increment", target: self, action: #selector(increment))
        button.frame = NSRect(x: 24, y: 528, width: 130, height: 32)
        button.autoresizingMask = [.minYMargin]
        button.bezelStyle = .rounded
        button.setAccessibilityIdentifier("increment-button")
        content.addSubview(button)
        status.frame = NSRect(x: 180, y: 530, width: 250, height: 25)
        status.autoresizingMask = [.minYMargin]
        content.addSubview(status)
        field.frame = NSRect(x: 24, y: 470, width: 600, height: 32)
        field.autoresizingMask = [.minYMargin]
        field.placeholderString = "Editable fixture text"
        field.setAccessibilityLabel("Fixture text")
        field.delegate = self
        content.addSubview(field)
        secure.frame = NSRect(x: 24, y: 430, width: 600, height: 28)
        secure.setAccessibilityLabel("Fixture secret")
        secure.autoresizingMask = [.minYMargin]
        content.addSubview(secure)
        let richScroll = NSScrollView(frame: NSRect(x: 24, y: 320, width: 600, height: 90))
        richScroll.borderType = .bezelBorder
        richScroll.setAccessibilityLabel("Fixture rich text area")
        richScroll.autoresizingMask = [.minYMargin]
        rich.isRichText = true
        rich.allowsUndo = true
        rich.setAccessibilityLabel("Fixture rich text")
        rich.textStorage?.setAttributedString(NSAttributedString(string: "Rich start. ", attributes: [.font: NSFont.systemFont(ofSize: 14)]))
        richScroll.documentView = rich
        content.addSubview(richScroll)
        slider.frame = NSRect(x: 24, y: 280, width: 420, height: 28)
        slider.autoresizingMask = [.minYMargin]
        slider.setAccessibilityLabel("Fixture slider")
        content.addSubview(slider)
        stepper.frame = NSRect(x: 500, y: 280, width: 20, height: 28)
        stepper.autoresizingMask = [.minYMargin]
        stepper.minValue = 0
        stepper.maxValue = 10
        stepper.setAccessibilityLabel("Fixture stepper")
        content.addSubview(stepper)
        scroll.frame = NSRect(x: 24, y: 24, width: 630, height: 240)
        scroll.autoresizingMask = [.minYMargin]
        scroll.hasVerticalScroller = true
        // Wider than the area, so wheel direction is also checked left and right.
        scroll.hasHorizontalScroller = true
        scroll.borderType = .bezelBorder
        let document = NSTextView(frame: NSRect(x: 0, y: 0, width: 1400, height: 1800))
        document.isEditable = false
        document.isVerticallyResizable = true
        document.isHorizontallyResizable = false
        document.minSize = NSSize(width: 1400, height: 1800)
        document.maxSize = NSSize(width: 1400, height: CGFloat.greatestFiniteMagnitude)
        document.textContainer?.containerSize = NSSize(width: 1400, height: CGFloat.greatestFiniteMagnitude)
        document.textContainer?.widthTracksTextView = true
        document.string = (1...80).map { "Fixture row \($0): scroll verification content" }.joined(separator: "\n")
        document.font = .monospacedSystemFont(ofSize: 14, weight: .regular)
        scroll.documentView = document
        document.setFrameSize(NSSize(width: 1400, height: 1800))
        content.addSubview(scroll)
        window.makeKeyAndOrderFront(nil)
        Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in self?.record() }
        record()
    }

    @objc func increment() { clicks += 1; status.stringValue = "Clicks: \(clicks)"; record() }
    func controlTextDidChange(_ obj: Notification) { record() }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func record() {
        guard let statePath = statePath else { return }
        // Test-only command channel: resize, full screen (as a user's full-screen app), focus.
        if let text = try? String(contentsOfFile: statePath + ".cmd", encoding: .utf8), !text.isEmpty {
            try? FileManager.default.removeItem(atPath: statePath + ".cmd")
            for line in text.split(separator: "\n") {
                let parts = line.split(separator: " ").map(String.init)
                switch parts.first {
                case "resize": window.setContentSize(NSSize(width: Double(parts[1]) ?? 680, height: Double(parts[2]) ?? 640))
                case "fullscreen": window.collectionBehavior.insert(.fullScreenPrimary); window.toggleFullScreen(nil)
                case "activate": NSApp.activate(ignoringOtherApps: true)
                case "hide": NSApp.hide(nil)
                case "unhide": NSApp.unhideWithoutActivation()
                case "scroll":
                    // Place the scroll area (document top-left coordinates) so direction tests start mid-document.
                    scroll.contentView.scroll(to: NSPoint(x: Double(parts.dropFirst().first ?? "") ?? 0, y: Double(parts.dropFirst(2).first ?? "") ?? 0))
                    scroll.reflectScrolledClipView(scroll.contentView)
                case "clearevents": receivedEvents = []
                case "focusnone": window.makeFirstResponder(nil)
                case "focussecret": window.makeFirstResponder(secure)
                case "focusrich": window.makeFirstResponder(rich)
                case "pastemode": rich.pasteMode = parts.dropFirst().first ?? "normal"
                case "animate":
                    animation?.invalidate(); animation = nil
                    if parts.dropFirst().first == "on" {
                        animation = Timer.scheduledTimer(withTimeInterval: 0.01, repeats: true) { [weak self] _ in
                            guard let self = self else { return }
                            self.animationFrame += 1; self.status.stringValue = "Frame: \(self.animationFrame)"
                            NSAccessibility.post(element: self.status, notification: .valueChanged)
                        }
                    } else if parts.dropFirst().first == "title" {
                        // A change that moves no pixels of status text: the window title (structure).
                        animation = Timer.scheduledTimer(withTimeInterval: 0.01, repeats: true) { [weak self] _ in
                            guard let self = self else { return }
                            self.animationFrame += 1; self.window.title = "macOS Computer Use MCP E2E \(self.animationFrame)"
                        }
                    } else { status.stringValue = "Clicks: \(clicks)"; window.title = "macOS Computer Use MCP E2E" }
                case "secondwindow":
                    if secondaryWindow == nil {
                        let other = NSWindow(contentRect: NSRect(x: 900, y: 150, width: 380, height: 200), styleMask: [.titled, .closable], backing: .buffered, defer: false)
                        other.isReleasedWhenClosed = false
                        other.title = "Secondary Coherence Window"
                        let label = NSTextField(labelWithString: "Secondary Window 73")
                        label.frame = NSRect(x: 20, y: 80, width: 340, height: 40); label.font = .boldSystemFont(ofSize: 24)
                        other.contentView?.addSubview(label); secondaryWindow = other; other.orderFront(nil)
                    }
                case "closesecond": secondaryWindow?.close(); secondaryWindow = nil
                case "gridwindow":
                    // 600 cells, then a button after the grid (as Calc's status bar follows its sheet).
                    if gridWindow == nil {
                        let other = NSWindow(contentRect: NSRect(x: 860, y: 120, width: 520, height: 420), styleMask: [.titled, .closable], backing: .buffered, defer: false)
                        other.isReleasedWhenClosed = false
                        other.title = "Grid Window"
                        let grid = GridView(frame: NSRect(x: 10, y: 60, width: 500, height: 350))
                        grid.fill(columns: 20, rows: 30)
                        let after = NSButton(title: "After Grid", target: nil, action: nil)
                        after.frame = NSRect(x: 10, y: 15, width: 140, height: 30)
                        other.contentView?.addSubview(grid); other.contentView?.addSubview(after)
                        gridWindow = other; other.orderFront(nil)
                    }
                case "closegrid": gridWindow?.close(); gridWindow = nil
                case "slowwindow":
                    // "slowwindow <seconds> <reads>": a pane whose Accessibility value takes that
                    // long, for its first <reads> reads (0: every read), as a slow or hung remote
                    // view does (the worker-health suite).
                    slowWindow?.close(); slowWindow = nil
                    SlowAXView.seconds = parts.count > 1 ? Double(parts[1]) ?? 1.6 : 1.6
                    SlowAXView.slowReads = parts.count > 2 ? Int(parts[2]) ?? 0 : 0
                    if slowWindow == nil {
                        let other = NSWindow(contentRect: NSRect(x: 860, y: 560, width: 360, height: 160), styleMask: [.titled, .closable], backing: .buffered, defer: false)
                        other.isReleasedWhenClosed = false
                        other.title = "Slow Window"
                        let slow = SlowAXView(frame: NSRect(x: 20, y: 90, width: 200, height: 30))
                        let after = NSButton(title: "After Slow", target: nil, action: nil)
                        after.frame = NSRect(x: 20, y: 30, width: 140, height: 30)
                        other.contentView?.addSubview(slow); other.contentView?.addSubview(after)
                        slowWindow = other; other.orderFront(nil)
                    }
                case "closeslow": slowWindow?.close(); slowWindow = nil
                case "nanwindow":
                    // A window with an element whose Accessibility frame is not finite, which JSON
                    // cannot hold (the worker-health suite; BENCHMARK item 100).
                    if nanWindow == nil {
                        let other = NSWindow(contentRect: NSRect(x: 860, y: 360, width: 360, height: 160), styleMask: [.titled, .closable], backing: .buffered, defer: false)
                        other.isReleasedWhenClosed = false
                        other.title = "NaN Window"
                        let nan = NaNFrameView(frame: NSRect(x: 20, y: 90, width: 200, height: 30))
                        let after = NSButton(title: "After NaN", target: nil, action: nil)
                        after.frame = NSRect(x: 20, y: 30, width: 140, height: 30)
                        other.contentView?.addSubview(nan); other.contentView?.addSubview(after)
                        nanWindow = other; other.orderFront(nil)
                    }
                case "closenan": nanWindow?.close(); nanWindow = nil
                case "sheet":
                    // A sheet that keeps filling in until "stopfill", as an open panel populates
                    // (round 3, Notes' Attach File…, 3a7c8361; docs/features/tool-loop.md, 12e). Its
                    // rows change without notifications; sheetReads counts Accessibility reads of
                    // them, so the suite stops the fill on reads, not on a clock.
                    guard sheet == nil else { break }
                    let panel = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 360, height: 240), styleMask: [.titled], backing: .buffered, defer: false)
                    let list = CountedStack()
                    list.orientation = .vertical
                    list.alignment = .leading
                    panel.contentView = list
                    sheet = panel
                    sheetList = list
                    window.beginSheet(panel)
                    var added = 0
                    sheetFill = Timer.scheduledTimer(withTimeInterval: 0.03, repeats: true) { [weak self] timer in
                        guard let self = self, self.sheet != nil else { timer.invalidate(); return }
                        added += 1
                        // Rows replace each other, so the sheet keeps its size while its tree changes.
                        if list.arrangedSubviews.count >= 6, let first = list.arrangedSubviews.first { list.removeArrangedSubview(first); first.removeFromSuperview() }
                        list.addArrangedSubview(NSTextField(labelWithString: "Loading item \(added)"))
                    }
                case "stopfill": sheetFill?.invalidate(); sheetFill = nil
                case "closesheet":
                    sheetFill?.invalidate(); sheetFill = nil
                    if let panel = sheet { window.endSheet(panel) }
                    sheet = nil; sheetList = nil
                default: break
                }
            }
        }
        var bold = false
        rich.textStorage?.enumerateAttribute(.font, in: NSRange(location: 0, length: rich.textStorage?.length ?? 0)) { value, _, _ in
            if let font = value as? NSFont, font.fontDescriptor.symbolicTraits.contains(.bold) { bold = true }
        }
        let state: [String: Any] = ["pid": Int(getpid()), "clicks": clicks, "text": field.stringValue, "slider": slider.doubleValue, "stepper": stepper.doubleValue, "scrollY": scroll.contentView.bounds.origin.y, "scrollX": scroll.contentView.bounds.origin.x, "documentHeight":scroll.documentView?.frame.height ?? 0, "documentWidth": scroll.documentView?.frame.width ?? 0,"frontmost": NSApp.isActive, "events": receivedEvents, "attemptedBeeps": fixtureBeepCount() + unhandledKeyDowns, "secureLength": secure.stringValue.count, "richText": rich.string, "richHasBold": bold, "animating": animation != nil, "animationFrame": animationFrame, "secondaryWindow": secondaryWindow != nil, "gridWindow": gridWindow?.windowNumber ?? 0, "slowWindow": slowWindow?.windowNumber ?? 0, "nanWindow": nanWindow?.windowNumber ?? 0, "opened": opened, "sheet": sheet != nil, "sheetFilling": sheetFill != nil, "sheetReads": sheetList?.reads ?? 0]
        var recordedState = state
        recordedState["pasteMode"] = rich.pasteMode; recordedState["pasteCalls"] = rich.pasteCalls
        if let bytes = try? JSONSerialization.data(withJSONObject: recordedState, options: [.sortedKeys]), let text = String(data: bytes, encoding: .utf8), text != previous {
            try? bytes.write(to: URL(fileURLWithPath: statePath), options: .atomic)
            previous = text
        }
    }
}

/// Static text whose Accessibility frame is not finite ("nanwindow"): an infinite size, as an
/// element of System Settings' Users & Groups pane reported on macOS 15.6.1, and a NaN origin.
final class NaNFrameView: NSView {
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .staticText }
    override func accessibilityLabel() -> String? { "NaN Pane" }
    override func accessibilityFrame() -> NSRect { NSRect(x: CGFloat.nan, y: CGFloat.nan, width: CGFloat.infinity, height: CGFloat.infinity) }
}

/// Static text whose Accessibility value blocks the app ("slowwindow <seconds> <reads>").
final class SlowAXView: NSView {
    static var seconds = 1.6
    static var slowReads = 0
    private var reads = 0
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .staticText }
    override func accessibilityLabel() -> String? { "Slow Pane" }
    override func accessibilityValue() -> Any? {
        reads += 1
        if Self.slowReads == 0 || reads <= Self.slowReads { Thread.sleep(forTimeInterval: Self.seconds) }
        return "slow"
    }
}

/// A stack whose Accessibility children reads are counted (the coherence suite's sheet).
final class CountedStack: NSStackView {
    var reads = 0
    override func accessibilityChildren() -> [Any]? {
        reads += 1
        return super.accessibilityChildren()
    }
}

let app = FixtureApplication.shared
let delegate = Fixture()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
