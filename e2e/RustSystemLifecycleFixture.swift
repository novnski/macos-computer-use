import AppKit
import ApplicationServices

var lifecycleStatePath = ""
var lifecycleStallToken: String?

// A real target AX handler holds the reply beyond its messaging timeout. This is fixture-only:
// the shipped engine has no barrier, fault flag or alternate implementation.
final class LifecycleWindow: NSWindow {
    override func accessibilityTitle() -> String? {
        if let token = lifecycleStallToken {
            lifecycleStallToken = nil
            let receipt = Data(token.utf8)
            try? receipt.write(to: URL(fileURLWithPath: lifecycleStatePath + ".ax-entered"), options: .atomic)
            usleep(4_000_000)
            try? receipt.write(to: URL(fileURLWithPath: lifecycleStatePath + ".ax-returned"), options: .atomic)
        }
        return super.accessibilityTitle()
    }
}

final class CompatibilityProtectedPanel: NSPanel {
    override func accessibilitySubrole() -> NSAccessibility.Subrole? { NSAccessibility.Subrole(rawValue: "AXSystemDialog") }
}

// A count only: separates a Paste that reached the editor from a Command-V that never did.
final class CompatibilityRichTextView: NSTextView {
    var pasteCalls = 0
    override func paste(_ sender: Any?) {
        pasteCalls += 1
        super.paste(sender)
    }
}

// Native, VM-only evidence owner. It exposes no automation bridge to the product.
final class Delegate: NSObject, NSApplicationDelegate {
    let statePath: String
    var windows: [NSWindow] = []
    var quitRequests = 0
    var reopenRequests = 0
    var menuInvocations = 0
    var denyQuit = false
    var deferQuit = false
    var pendingQuitRequest: Int?
    var deferredQuitReplies = 0
    var lastCancelledQuitRequest = 0
    let instance = UUID().uuidString
    var appliedCommand = ""
    var compatibilityClicks = 0
    let compatibilityText = NSTextField(string: "")
    var compatibilityPulse = false
    var compatibilityVisibleIncrement = false
    var compatibilityLastModifiers = 0
    var compatibilityKeyDowns = 0
    var compatibilityKeyUps = 0
    var compatibilityLastKeyDown: [String: Any] = [:]
    let compatibilityRich = CompatibilityRichTextView(frame: NSRect(x: 15, y: 0, width: 255, height: 40))
    init(_ statePath: String) { self.statePath = statePath }
    func make(_ title: String, _ origin: NSPoint, resizable: Bool = true) -> NSWindow {
        var style: NSWindow.StyleMask = [.titled, .closable, .miniaturizable]
        if resizable { style.insert(.resizable) }
        let window = LifecycleWindow(contentRect: NSRect(origin: origin, size: NSSize(width: 300, height: 180)), styleMask: style, backing: .buffered, defer: false)
        window.title = title
        window.isReleasedWhenClosed = false
        window.orderFront(nil)
        windows.append(window)
        return window
    }
    func applicationDidFinishLaunching(_ notification: Notification) {
        NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp]) { [weak self] event in
            if event.type == .keyDown {
                self?.compatibilityKeyDowns += 1
                // Routing facts only, never the key's characters.
                self?.compatibilityLastKeyDown = ["command": event.modifierFlags.contains(.command), "active": NSApp.isActive,
                                                  "keyWindow": NSApp.keyWindow?.windowNumber ?? 0,
                                                  "richIsFirstResponder": NSApp.keyWindow?.firstResponder === self?.compatibilityRich]
            }
            if event.type == .keyUp { self?.compatibilityKeyUps += 1 }
            self?.tick(processCommands: false)
            return event
        }
        let bar = NSMenu()
        let application = NSMenuItem()
        let applicationMenu = NSMenu(title: "Rust System Lifecycle Fixture")
        applicationMenu.addItem(withTitle: "Quit Rust System Lifecycle Fixture", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        application.submenu = applicationMenu
        bar.addItem(application)
        let lifecycle = NSMenuItem(title: "Lifecycle", action: nil, keyEquivalent: "")
        let lifecycleMenu = NSMenu(title: "Lifecycle")
        let rename = NSMenuItem(title: "Rename Window private-734296", action: #selector(renameFromMenu(_:)), keyEquivalent: "")
        rename.target = self
        lifecycleMenu.addItem(rename)
        lifecycle.submenu = lifecycleMenu
        bar.addItem(lifecycle)
        // Like real apps, Command-V reaches the rich editor through a standard Paste menu item.
        let edit = NSMenuItem(title: "Edit", action: nil, keyEquivalent: "")
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.submenu = editMenu
        bar.addItem(edit)
        NSApp.mainMenu = bar
        let screen = NSScreen.screens.first!.visibleFrame
        let main = make("lifecycle-private-title-935721", NSPoint(x: screen.minX + 70, y: screen.maxY - 240))
        let increment = NSButton(title: "Compatibility Increment", target: self, action: #selector(incrementCompatibility(_:)))
        increment.frame = NSRect(x: 15, y: 105, width: 255, height: 30)
        increment.setAccessibilityIdentifier("compat.increment")
        main.contentView?.addSubview(increment)
        compatibilityText.frame = NSRect(x: 15, y: 50, width: 255, height: 25)
        compatibilityText.setAccessibilityIdentifier("compat.text")
        compatibilityText.setAccessibilityLabel("Compatibility Text")
        main.contentView?.addSubview(compatibilityText)
        compatibilityRich.isRichText = true
        compatibilityRich.setAccessibilityIdentifier("compat.rich")
        compatibilityRich.setAccessibilityLabel("Compatibility Rich")
        main.contentView?.addSubview(compatibilityRich)
        let twins = NSPoint(x: screen.minX + 430, y: screen.maxY - 240)
        let a = make("Twin A", twins)
        let b = make("Twin B", twins)
        a.setFrameOrigin(twins); b.setFrameOrigin(twins)
        _ = make("Fixed", NSPoint(x: screen.minX + 70, y: screen.maxY - 480), resizable: false)
        Timer.scheduledTimer(withTimeInterval: 0.025, repeats: true) { [weak self] _ in self?.tick() }
        tick()
    }
    @objc func renameFromMenu(_ sender: Any?) {
        menuInvocations += 1
        windows[0].title = "changed-private-title-menu-734296"
        tick()
    }
    @objc func incrementCompatibility(_ sender: Any?) {
        compatibilityClicks += 1
        if compatibilityVisibleIncrement { compatibilityText.stringValue = "C2 clicks: \(compatibilityClicks)" }
        compatibilityLastModifiers = Int(NSApp.currentEvent?.modifierFlags.rawValue ?? 0)
        if compatibilityPulse {
            let transient = make("Compatibility Transient", NSPoint(x: 100, y: 100))
            transient.setAccessibilityIdentifier("compat.transient")
            Timer.scheduledTimer(withTimeInterval: 0.25, repeats: false) { [weak self] _ in
                transient.close()
                self?.windows.removeAll { $0 === transient }
                self?.tick()
            }
        }
        tick()
    }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        quitRequests += 1
        if deferQuit {
            let request = quitRequests
            pendingQuitRequest = request
            tick(processCommands: false)
            // AppKit suspends normal Timer delivery after terminateLater. The next main-queue
            // turn settles the native deferral without depending on that timer or a fixed delay.
            DispatchQueue.main.async { [weak self] in
                guard let self, self.pendingQuitRequest == request else { return }
                self.cancelDeferredQuit(expected: request)
                self.tick(processCommands: false)
            }
            return .terminateLater
        }
        tick()
        return denyQuit ? .terminateCancel : .terminateNow
    }
    func cancelDeferredQuit(expected: Int? = nil) {
        if let expected, pendingQuitRequest != expected { return }
        deferQuit = false
        guard let request = pendingQuitRequest else { return }
        // Clear before replying so neither the queued turn nor a later command can double-reply.
        pendingQuitRequest = nil
        deferredQuitReplies += 1
        lastCancelledQuitRequest = request
        appliedCommand = "cancel-quit"
        NSApp.reply(toApplicationShouldTerminate: false)
    }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        reopenRequests += 1
        tick()
        return false
    }
    func tick(processCommands: Bool = true) {
        let commandPath = statePath + ".cmd"
        if processCommands, let command = try? String(contentsOfFile: commandPath, encoding: .utf8), !command.isEmpty {
            try? FileManager.default.removeItem(atPath: commandPath)
            appliedCommand = command
            if command.hasPrefix("stall-title:") { lifecycleStallToken = String(command.dropFirst("stall-title:".count)) }
            if command == "rename" { windows[0].title = "changed-private-title-620174" }
            if command == "pulse-on-increment" { compatibilityPulse = true }
            if command == "no-pulse" { compatibilityPulse = false }
            if command == "visible-increment" {
                compatibilityVisibleIncrement = true
                compatibilityText.stringValue = "C2 clicks: \(compatibilityClicks)"
            }
            if command == "compat-panels" {
                let normal = NSPanel(contentRect: NSRect(x: 100, y: 100, width: 280, height: 160), styleMask: [.titled, .closable], backing: .buffered, defer: false)
                normal.title = "Compatibility App Panel"; normal.isFloatingPanel = true; normal.level = .normal
                let unsupported = NSPanel(contentRect: NSRect(x: 410, y: 100, width: 280, height: 160), styleMask: [.titled], backing: .buffered, defer: false)
                unsupported.title = "Compatibility Unsupported Dialog"; unsupported.level = .normal
                let protected = CompatibilityProtectedPanel(contentRect: NSRect(x: 100, y: 330, width: 280, height: 160), styleMask: [.titled, .closable], backing: .buffered, defer: false)
                protected.title = "Compatibility Protected Dialog"; protected.level = .normal
                // NSPanel defaults to hiding while its app is inactive, and the engine never activates
                // this fixture for these scenarios. A hidden panel has no AXWindows row to act on.
                for panel in [normal, unsupported, protected] { panel.isReleasedWhenClosed = false; panel.hidesOnDeactivate = false; panel.orderFront(nil); windows.append(panel) }
            }
            if command == "deny-quit" { denyQuit = true }
            if command == "allow-quit" { denyQuit = false }
            if command == "defer-quit" { deferQuit = true }
            if command == "cancel-quit" {
                cancelDeferredQuit()
            }
        }
        let height = NSScreen.screens.first!.frame.height
        let rows: [[String: Any]] = windows.map { window in
            let rect = window.frame
            return ["title": window.title, "windowId": window.windowNumber,
                    "x": rect.minX, "y": height - rect.maxY, "width": rect.width, "height": rect.height,
                    "key": window.isKeyWindow, "visible": window.isVisible]
        }
        let state: [String: Any] = ["pid": Int(getpid()), "instance": instance, "active": NSApp.isActive,
                                   "quitRequests": quitRequests, "reopenRequests": reopenRequests,
                                   "deferQuit": deferQuit, "pendingQuitRequest": pendingQuitRequest.map { $0 as Any } ?? NSNull(),
                                   "deferredQuitReplies": deferredQuitReplies, "lastCancelledQuitRequest": lastCancelledQuitRequest,
                                   "menuInvocations": menuInvocations,
                                   "compatibilityClicks": compatibilityClicks, "compatibilityText": compatibilityText.stringValue,
                                   "compatibilityLastModifiers": compatibilityLastModifiers,
                                   "compatibilityKeyDowns": compatibilityKeyDowns, "compatibilityKeyUps": compatibilityKeyUps,
                                   "compatibilityLastKeyDown": compatibilityLastKeyDown, "compatibilityPasteCalls": compatibilityRich.pasteCalls,
                                   "compatibilityGlobalModifiers": Int(CGEventSource.flagsState(.combinedSessionState).rawValue & 0x1e0000),
                                   "compatibilityRich": compatibilityRich.string,
                                   "compatibilityRichBold": compatibilityRich.string.isEmpty ? false : ((compatibilityRich.textStorage?.attribute(.font, at: 0, effectiveRange: nil) as? NSFont)?.fontDescriptor.symbolicTraits.contains(.bold) ?? false),
                                   "command": appliedCommand, "windows": rows]
        if let data = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]) {
            try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic)
        }
    }
}

guard let resource = Bundle.main.path(forResource: "state-path", ofType: "txt"),
      let statePath = try? String(contentsOfFile: resource, encoding: .utf8) else { exit(2) }
let app = NSApplication.shared
lifecycleStatePath = statePath.trimmingCharacters(in: .whitespacesAndNewlines)
app.setActivationPolicy(.regular)
let delegate = Delegate(statePath.trimmingCharacters(in: .whitespacesAndNewlines))
app.delegate = delegate
app.run()
