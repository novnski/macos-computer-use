import AppKit
import Foundation
@_silgen_name("fixture_beep_count") func fixtureBeepCount() -> UInt32

var receivedEvents: [[String: Any]] = []
final class DiagnosticWindow: NSWindow {
    override func sendEvent(_ event: NSEvent) {
        if [.leftMouseDown,.leftMouseUp,.leftMouseDragged].contains(event.type),let file=CommandLine.arguments.dropFirst().first {
            let entry:[String:Any]=["type":event.type.rawValue,"x":event.locationInWindow.x,"y":event.locationInWindow.y,"flags":event.modifierFlags.rawValue,"time":event.timestamp]
            if let data=try? JSONSerialization.data(withJSONObject:entry), let handle=FileHandle(forWritingAtPath:file+".mouse.jsonl") {try? handle.seekToEnd();try? handle.write(contentsOf:data+Data([10]));try? handle.close()}
            else if let data=try? JSONSerialization.data(withJSONObject:entry){try? (data+Data([10])).write(to:URL(fileURLWithPath:file+".mouse.jsonl"))}
        }
        if [.leftMouseDown, .leftMouseUp, .scrollWheel].contains(event.type) {
            receivedEvents.append(["type": event.type.rawValue,"x": event.locationInWindow.x,"y": event.locationInWindow.y,"window":event.windowNumber,"active":NSApp.isActive,"keyWindow":isKeyWindow,"deltaY":event.type == .scrollWheel ? event.scrollingDeltaY : 0])
            receivedEvents = Array(receivedEvents.suffix(40))
        }
        if [.keyDown, .keyUp, .flagsChanged].contains(event.type) {
            receivedEvents.append(["type": event.type.rawValue, "key": event.keyCode, "flags": event.modifierFlags.rawValue, "active": NSApp.isActive, "keyWindow": isKeyWindow])
            receivedEvents = Array(receivedEvents.suffix(40))
        }
        super.sendEvent(event)
    }
}

final class Fixture: NSObject, NSApplicationDelegate, NSTextFieldDelegate {
    var window: NSWindow!
    let status = NSTextField(labelWithString: "Clicks: 0")
    let field = NSTextField(string: "initial value")
    let scroll = NSScrollView()
    let slider = NSSlider(value: 25, minValue: 0, maxValue: 100, target: nil, action: nil)
    let stepper = NSStepper()
    var clicks = 0
    let statePath = CommandLine.arguments.dropFirst().first
    var previous = ""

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
        window = DiagnosticWindow(contentRect: NSRect(x: 140, y: 180, width: 680, height: 520), styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
        window.title = "Desktop Use MCP E2E"
        guard let content = window.contentView else { return }
        let heading = NSTextField(labelWithString: "Independent desktop-use-mcp fixture")
        heading.font = .boldSystemFont(ofSize: 20)
        heading.frame = NSRect(x: 24, y: 460, width: 630, height: 30)
        content.addSubview(heading)
        let button = NSButton(title: "Increment", target: self, action: #selector(increment))
        button.frame = NSRect(x: 24, y: 408, width: 130, height: 32)
        button.bezelStyle = .rounded
        button.setAccessibilityIdentifier("increment-button")
        content.addSubview(button)
        status.frame = NSRect(x: 180, y: 410, width: 250, height: 25)
        content.addSubview(status)
        field.frame = NSRect(x: 24, y: 350, width: 600, height: 32)
        field.placeholderString = "Editable fixture text"
        field.setAccessibilityLabel("Fixture text")
        field.delegate = self
        content.addSubview(field)
        slider.frame = NSRect(x: 24, y: 300, width: 420, height: 28)
        slider.setAccessibilityLabel("Fixture slider")
        content.addSubview(slider)
        stepper.frame = NSRect(x: 500, y: 300, width: 20, height: 28)
        stepper.minValue = 0
        stepper.maxValue = 10
        stepper.setAccessibilityLabel("Fixture stepper")
        content.addSubview(stepper)
        scroll.frame = NSRect(x: 24, y: 24, width: 630, height: 250)
        scroll.hasVerticalScroller = true
        scroll.borderType = .bezelBorder
        let document = NSTextView(frame: NSRect(x: 0, y: 0, width: 600, height: 1800))
        document.isEditable = false
        document.isVerticallyResizable = true
        document.isHorizontallyResizable = false
        document.maxSize = NSSize(width: 600, height: CGFloat.greatestFiniteMagnitude)
        document.textContainer?.containerSize = NSSize(width: 600, height: CGFloat.greatestFiniteMagnitude)
        document.textContainer?.widthTracksTextView = true
        document.string = (1...80).map { "Fixture row \($0): scroll verification content" }.joined(separator: "\n")
        document.font = .monospacedSystemFont(ofSize: 14, weight: .regular)
        scroll.documentView = document
        document.setFrameSize(NSSize(width: 600, height: 1800))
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
        let state: [String: Any] = ["pid": Int(getpid()), "clicks": clicks, "text": field.stringValue, "slider": slider.doubleValue, "stepper": stepper.doubleValue, "scrollY": scroll.contentView.bounds.origin.y, "documentHeight":scroll.documentView?.frame.height ?? 0,"frontmost": NSApp.isActive, "events": receivedEvents, "attemptedBeeps": fixtureBeepCount()]
        if let bytes = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]), let text = String(data: bytes, encoding: .utf8), text != previous {
            try? bytes.write(to: URL(fileURLWithPath: statePath), options: .atomic)
            previous = text
        }
    }
}

let app = NSApplication.shared
let delegate = Fixture()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
