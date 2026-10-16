import AppKit

// Two fixture apps from one source; the bundle ID selects the role.
// dev.novnski.macos-computer-use.fixture.leasevideo.user: the "user's" app that stays frontmost with a
// focused text field. dev.novnski.macos-computer-use.fixture.leasevideo.target: a background target with
// a rich editor (formatted paste), a ⌘K key equivalent that has no menu item and warps the pointer
// like a game capturing the cursor, and a continuously animated view for session video.
let role = Bundle.main.bundleIdentifier?.hasSuffix(".user") == true ? "user" : "target"
let statePath = CommandLine.arguments.dropFirst().first(where: { !$0.hasPrefix("-") }) ?? ""
if statePath.isEmpty { exit(2) }

var events: [[String: Any]] = []
var shortcutCount = 0
var warps: [[String: Double]] = []

final class FixtureWindow: NSWindow {
    override func sendEvent(_ event: NSEvent) {
        if [.keyDown, .keyUp, .flagsChanged].contains(event.type) {
            events.append(["type": event.type.rawValue, "key": event.keyCode, "flags": event.modifierFlags.rawValue & 0xffff0000, "active": NSApp.isActive])
            events = Array(events.suffix(60))
        }
        super.sendEvent(event)
    }
}

final class AnimatedView: NSView {
    var frameNumber = 0
    override func draw(_ dirtyRect: NSRect) {
        NSColor(calibratedHue: CGFloat(frameNumber % 60) / 60, saturation: 0.8, brightness: 0.9, alpha: 1).setFill()
        bounds.fill()
        NSColor.black.setFill()
        let x = CGFloat(frameNumber * 7 % Int(max(bounds.width - 40, 1)))
        NSRect(x: x, y: bounds.height / 2 - 20, width: 40, height: 40).fill()
    }
}

final class Delegate: NSObject, NSApplicationDelegate {
    var window: FixtureWindow!
    let field = NSTextField(string: "user draft text")
    let other = NSTextField(string: "other field")
    let editor = NSTextView(frame: NSRect(x: 0, y: 0, width: 480, height: 120))
    let animated = AnimatedView(frame: NSRect(x: 20, y: 20, width: 480, height: 120))
    let counter = NSTextField(labelWithString: "Frame: 0")
    var activations = 0
    var resignations = 0
    var previous = ""

    func applicationDidFinishLaunching(_ notification: Notification) {
        let user = role == "user"
        // Stay off the screen with the user's pointer, so the pointer never hovers a fixture window.
        let mouse = NSEvent.mouseLocation
        let screen = NSScreen.screens.first { !NSMouseInRect(mouse, $0.frame, false) } ?? NSScreen.main ?? NSScreen.screens[0]
        var area = screen.visibleFrame
        // A single display: use the half away from the pointer.
        if NSMouseInRect(mouse, screen.frame, false), area.width > 1100 {
            area = mouse.x > area.midX ? NSRect(x: area.minX, y: area.minY, width: area.width / 2, height: area.height)
                : NSRect(x: area.midX, y: area.minY, width: area.width / 2, height: area.height)
        }
        window = FixtureWindow(contentRect: user ? NSRect(x: area.minX + 20, y: area.minY + 420, width: 440, height: 220) : NSRect(x: area.minX + 20, y: area.minY + 20, width: 520, height: 380),
            styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = user ? "Lease User" : "Lease Target"
        window.isReleasedWhenClosed = false
        let content = window.contentView!
        if user {
            field.frame = NSRect(x: 20, y: 150, width: 400, height: 28)
            field.identifier = NSUserInterfaceItemIdentifier("lease-user-field")
            field.setAccessibilityLabel("Lease user field")
            other.frame = NSRect(x: 20, y: 100, width: 400, height: 28)
            other.identifier = NSUserInterfaceItemIdentifier("lease-user-other")
            other.setAccessibilityLabel("Lease user other field")
            content.addSubview(field); content.addSubview(other)
        } else {
            let scroll = NSScrollView(frame: NSRect(x: 20, y: 200, width: 480, height: 140))
            editor.isRichText = true
            editor.isEditable = true
            editor.identifier = NSUserInterfaceItemIdentifier("lease-target-editor")
            editor.setAccessibilityLabel("Lease target editor")
            scroll.documentView = editor
            scroll.hasVerticalScroller = true
            counter.frame = NSRect(x: 20, y: 150, width: 300, height: 24)
            content.addSubview(scroll); content.addSubview(animated); content.addSubview(counter)
            // A key equivalent without any menu item; a game-like view that recenters the pointer.
            NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
                guard event.modifierFlags.contains(.command), event.charactersIgnoringModifiers == "k" else { return event }
                shortcutCount += 1
                let here = CGEvent(source: nil)?.location ?? .zero
                let to = CGPoint(x: here.x + 60, y: here.y + 40)
                CGWarpMouseCursorPosition(to)
                warps.append(["fromX": here.x, "fromY": here.y, "toX": to.x, "toY": to.y])
                return nil
            }
            Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
                guard let self = self else { return }
                self.animated.frameNumber += 1
                self.animated.needsDisplay = true
                self.counter.stringValue = "Frame: \(self.animated.frameNumber)"
            }
        }
        NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in self?.activations += 1 }
        NotificationCenter.default.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: .main) { [weak self] _ in self?.resignations += 1 }
        if user {
            window.makeKeyAndOrderFront(nil)
            window.makeFirstResponder(field)
            field.currentEditor()?.selectedRange = NSRange(location: 5, length: 5)
            // Only foreground-gated E2E runs ask the "user" app to come to the front.
            if CommandLine.arguments.contains("--activate") { NSApp.activate() }
        } else {
            window.orderFront(nil)
            window.makeFirstResponder(editor)
        }
        Timer.scheduledTimer(withTimeInterval: 0.03, repeats: true) { [weak self] _ in self?.write() }
    }

    func write() {
        var responder = "none"
        var selection: [String: Int] = [:]
        if let editor = window.firstResponder as? NSTextView {
            if editor.isFieldEditor, let owner = editor.delegate as? NSTextField { responder = owner.identifier?.rawValue ?? "field" }
            else { responder = editor.identifier?.rawValue ?? "textview" }
            selection = ["location": editor.selectedRange().location, "length": editor.selectedRange().length]
        }
        var boldText = ""
        if let storage = editor.textStorage {
            storage.enumerateAttribute(.font, in: NSRange(location: 0, length: storage.length)) { value, range, _ in
                if let font = value as? NSFont, font.fontDescriptor.symbolicTraits.contains(.bold) { boldText += (storage.string as NSString).substring(with: range) }
            }
        }
        let state: [String: Any] = ["pid": Int(getpid()), "role": role, "active": NSApp.isActive, "keyWindow": window.isKeyWindow,
            "activations": activations, "resignations": resignations, "firstResponder": responder, "selection": selection,
            "field": field.stringValue, "richText": editor.string, "boldText": boldText, "shortcutCount": shortcutCount,
            "warps": warps, "events": events, "animationFrame": animated.frameNumber,
            "windowNumber": window.windowNumber]
        guard let data = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]),
              let text = String(data: data, encoding: .utf8), text != previous else { return }
        previous = text
        try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic)
    }
}

let app = NSApplication.shared
let delegate = Delegate()
app.delegate = delegate
// A standard Edit menu: like real apps, ⌘V reaches the editor through its Paste menu item.
let mainMenu = NSMenu()
for (title, items) in [(role == "user" ? "Lease Video User" : "Lease Video Target", [("Quit", #selector(NSApplication.terminate(_:)), "q")]),
                       ("Edit", [("Copy", #selector(NSText.copy(_:)), "c"), ("Paste", #selector(NSText.paste(_:)), "v"), ("Select All", #selector(NSText.selectAll(_:)), "a")])] {
    let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
    let menu = NSMenu(title: title)
    for (name, action, key) in items { menu.addItem(NSMenuItem(title: name, action: action, keyEquivalent: key)) }
    item.submenu = menu
    mainMenu.addItem(item)
}
app.mainMenu = mainMenu
app.setActivationPolicy(.regular)
app.run()
