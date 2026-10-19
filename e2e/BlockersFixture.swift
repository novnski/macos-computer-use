import AppKit
import Foundation

// Blocker detection fixture: presents app-modal alerts, document sheets, open/save panels and a
// custom modal window on command. Commands arrive through `<state>.cmd`; state goes to `<state>`.
// The polling timer runs in common modes so it keeps working inside modal sessions, and every
// presentation starts from a separate perform so the polling timer is never blocked by runModal.
// `--window-order` prints the on-screen window stack and frontmost PID, then exits (no UI).
// `<state> <dir> guard` runs a stand-in "security dialog": a floating window that the E2E places
// over the target and declares protected through MACOS_COMPUTER_USE_EXTRA_PROTECTED_BUNDLE_IDS, so
// protection is exercised without triggering any real security or permission prompt.
// Background-safe commands never activate the app: sheets, and windows ordered front with
// orderFrontRegardless whose AX shape is declared modal. `alert`, `open` and `modalwindow` run
// AppKit modal sessions, which can activate the app; the E2E sends them only in foreground mode.
final class BlockersFixture: NSObject, NSApplicationDelegate {
    let statePath = CommandLine.arguments.dropFirst().first
    let directory = CommandLine.arguments.dropFirst(2).first ?? NSTemporaryDirectory()
    let guardMode = CommandLine.arguments.dropFirst(3).first == "guard"
    var guardWindow: NSWindow?
    var guardLabel: NSTextField?
    var allowClicks = 0
    var denyClicks = 0
    var placed = false
    var desiredFrame: NSRect?
    var flagged: NSWindow?
    var activations = 0
    /// Fixture windows go on a display without the pointer, away from where the user works.
    lazy var screen: NSScreen = NSScreen.screens.first { !NSMouseInRect(NSEvent.mouseLocation, $0.frame, false) } ?? NSScreen.main ?? NSScreen.screens[0]
    var avoidsPointer: Bool { !NSMouseInRect(NSEvent.mouseLocation, screen.frame, false) }
    /// A rect offset from the bottom-left of the chosen display's visible area.
    func onScreen(_ x: CGFloat, _ y: CGFloat, _ width: CGFloat, _ height: CGFloat) -> NSRect {
        NSRect(x: screen.visibleFrame.minX + x, y: screen.visibleFrame.minY + y, width: width, height: height)
    }
    var main: NSWindow!
    var second: NSWindow!
    var mainClicks = 0
    var secondClicks = 0
    var responses: [String] = []
    var presenting: [String] = []
    var customSheet: NSWindow?
    /// A permission-worded sheet on the second window, moved over the main window so the sheet
    /// lies inside a chooser attached there (the chooser exception must not cover it).
    var permSheet: NSWindow?
    var secondFrame: NSRect?
    var modalWindow: NSWindow?
    var openPanel: NSOpenPanel?
    var savePanel: NSSavePanel?
    var openSheet: NSOpenPanel?
    var contentSheet: NSWindow?
    var alert: NSAlert?
    var previous = ""

    func applicationDidFinishLaunching(_ notification: Notification) {
        NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            self?.activations += 1; self?.record()
        }
        if guardMode { startGuard(); return }
        let menu = NSMenu()
        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Quit", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        menu.addItem(appItem)
        NSApp.mainMenu = menu
        main = NSWindow(contentRect: onScreen(80, 120, 560, 360), styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        main.title = "Blockers Main Window"
        main.isReleasedWhenClosed = false
        let button = NSButton(title: "Main Action", target: self, action: #selector(mainAction))
        button.frame = NSRect(x: 24, y: 290, width: 160, height: 32)
        main.contentView?.addSubview(button)
        let label = NSTextField(labelWithString: "Blockers fixture main window")
        label.frame = NSRect(x: 200, y: 294, width: 320, height: 24)
        main.contentView?.addSubview(label)
        second = NSWindow(contentRect: onScreen(680, 120, 360, 200), styleMask: [.titled, .closable], backing: .buffered, defer: false)
        second.title = "Blockers Second Window"
        second.isReleasedWhenClosed = false
        let other = NSButton(title: "Second Action", target: self, action: #selector(secondAction))
        other.frame = NSRect(x: 24, y: 130, width: 160, height: 32)
        second.contentView?.addSubview(other)
        main.makeKeyAndOrderFront(nil)
        second.orderFront(nil)
        let timer = Timer(timeInterval: 0.1, repeats: true) { [weak self] _ in self?.poll() }
        RunLoop.main.add(timer, forMode: .common)
        record()
    }
    func startGuard() {
        let window = NSWindow(contentRect: onScreen(700, 400, 240, 150), styleMask: [.titled], backing: .buffered, defer: false)
        window.title = "Guard Dialog"
        window.isReleasedWhenClosed = false
        // check-test-fixtures: the protected stand-in must sit above the target like a real system prompt.
        window.level = .floating
        // Shaped like a system prompt for AX (dialog, modal) without running a modal session.
        window.setAccessibilitySubrole(.dialog)
        window.setAccessibilityModal(true)
        let label = NSTextField(labelWithString: "Guard dialog protecting the target")
        label.frame = NSRect(x: 16, y: 56, width: 210, height: 80)
        label.maximumNumberOfLines = 4
        window.contentView?.addSubview(label)
        guardLabel = label
        let allow = NSButton(title: "Allow", target: self, action: #selector(allowAction))
        allow.frame = NSRect(x: 16, y: 16, width: 90, height: 32)
        window.contentView?.addSubview(allow)
        let deny = NSButton(title: "Deny", target: self, action: #selector(denyAction))
        deny.frame = NSRect(x: 130, y: 16, width: 90, height: 32)
        window.contentView?.addSubview(deny)
        guardWindow = window
        let timer = Timer(timeInterval: 0.1, repeats: true) { [weak self] _ in self?.poll() }
        RunLoop.main.add(timer, forMode: .common)
        record()
    }
    @objc func allowAction() { allowClicks += 1; record() }
    @objc func denyAction() { denyClicks += 1; record() }
    @objc func mainAction() { mainClicks += 1; record() }
    @objc func secondAction() { secondClicks += 1; record() }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func finish(_ name: String, _ response: String) {
        responses.append("\(name):\(response)")
        presenting.removeAll { $0 == name }
        record()
    }
    func later(_ body: @escaping () -> Void) {
        // A one-shot timer in common modes: presentation (and its nested modal loop) happens
        // outside the polling timer's callout.
        let timer = Timer(timeInterval: 0.01, repeats: false) { _ in body() }
        RunLoop.main.add(timer, forMode: .common)
    }
    enum DetourField { case none, plain, secure }
    func detourSheet(_ name: String, _ text: String, buttons: [String], field kind: DetourField = .none) {
        presenting.append(name)
        secondFrame = second.frame
        second.setFrame(main.frame, display: true)
        let sheet = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 320, height: 140), styleMask: [.titled], backing: .buffered, defer: false)
        let label = NSTextField(labelWithString: text)
        label.frame = NSRect(x: 20, y: 96, width: 290, height: 24)
        sheet.contentView?.addSubview(label)
        if kind != .none {
            let field = kind == .secure ? NSSecureTextField(frame: NSRect(x: 20, y: 60, width: 280, height: 24)) : NSTextField(frame: NSRect(x: 20, y: 60, width: 280, height: 24))
            sheet.contentView?.addSubview(field)
        }
        for (index, title) in buttons.enumerated() {
            let item = NSButton(title: title, target: self, action: #selector(closePermSheet))
            item.frame = NSRect(x: 30 + CGFloat(index) * 140, y: 16, width: 130, height: 32)
            // With a field, OK and Cancel are the sheet's default and cancel buttons.
            if kind != .none { item.keyEquivalent = title == "OK" ? "\r" : title == "Cancel" ? "\u{1b}" : "" }
            sheet.contentView?.addSubview(item)
        }
        permSheet = sheet
        second.beginSheet(sheet) { _ in
            self.permSheet = nil
            if let frame = self.secondFrame { self.second.setFrame(frame, display: true); self.secondFrame = nil }
            // The main window (with the chooser) is key again, as before the detour: keys
            // such as the chooser's ⌘⇧G go to the key window.
            self.main.makeKeyAndOrderFront(nil)
            self.finish(name, "closed")
        }
    }
    func button(_ title: String, in content: NSView, x: CGFloat, action: Selector) {
        let item = NSButton(title: title, target: self, action: action)
        item.frame = NSRect(x: x, y: 16, width: 130, height: 32)
        content.addSubview(item)
    }
    func poll() {
        if let window = guardWindow, let desired = desiredFrame {
            if window.frame != desired { window.setFrame(desired, display: true) }
            placed = window.frame == desired && window.isVisible
        }
        guard let statePath = statePath, let text = try? String(contentsOfFile: statePath + ".cmd", encoding: .utf8), !text.isEmpty else { record(); return }
        try? FileManager.default.removeItem(atPath: statePath + ".cmd")
        for command in text.split(separator: "\n").map(String.init) { run(command) }
        record()
    }
    func run(_ command: String) {
        let parts = command.split(separator: " ").map(String.init)
        if parts.first == "place", parts.count == 5, let window = guardWindow, let primary = NSScreen.screens.first {
            // CG top-left coordinates on the primary display -> AppKit bottom-left coordinates.
            let values = parts.dropFirst().compactMap { Double($0) }
            guard values.count == 4 else { return }
            desiredFrame = NSRect(x: values[0], y: primary.frame.height - values[1] - values[3], width: values[2], height: values[3])
            window.setFrame(desiredFrame!, display: true)
            window.orderFrontRegardless()
            return
        }
        switch command {
        // The wording of macOS's Automation prompt for the Scripts helper (docs/features/tool-loop.md, section 9).
        case "automationtext":
            guardLabel?.stringValue = "“macOS Computer Use Scripts” wants access to control “Blockers Fixture”. Allowing control will provide access to documents and data in “Blockers Fixture”."
        case "plaintext":
            guardLabel?.stringValue = "Guard dialog protecting the target"
        case "alert":
            presenting.append("alert")
            later {
                let alert = NSAlert()
                alert.messageText = "Fixture Alert Title"
                alert.informativeText = "Fixture alert message body"
                alert.addButton(withTitle: "Proceed")
                alert.addButton(withTitle: "Cancel")
                self.alert = alert
                let response = alert.runModal()
                self.alert = nil
                self.finish("alert", response == .alertFirstButtonReturn ? "Proceed" : response == .alertSecondButtonReturn ? "Cancel" : "aborted")
            }
        case "alertsheet":
            presenting.append("alertsheet")
            let alert = NSAlert()
            alert.messageText = "Fixture Sheet Alert"
            alert.informativeText = "Fixture sheet alert body"
            alert.addButton(withTitle: "Sheet OK")
            alert.addButton(withTitle: "Sheet Cancel")
            self.alert = alert
            alert.beginSheetModal(for: main) { response in
                self.alert = nil
                self.finish("alertsheet", response == .alertFirstButtonReturn ? "Sheet OK" : response == .alertSecondButtonReturn ? "Sheet Cancel" : "aborted")
            }
        // Sheets on the second window, moved over the main one so they lie inside its chooser:
        // a permission request, and two without permission words that are no Go to Folder sheet
        // either (a restart notice; a secure code entry). All must stay protected.
        case "permsheet": detourSheet("permsheet", "“Blockers Fixture” would like to access your camera.", buttons: ["Don’t Allow", "Allow"])
        case "quitsheet": detourSheet("quitsheet", "Blockers Fixture needs to restart before the change applies.", buttons: ["Later", "Quit & Reopen"])
        case "securesheet": detourSheet("securesheet", "Enter the code to continue.", buttons: ["Cancel", "OK"], field: .secure)
        // One plain field with OK (Return) and Cancel (Escape): the shape of an old Go to Folder
        // sheet, drawn by the app itself (review of fc721cf).
        case "codesheet": detourSheet("codesheet", "Enter the one-time code.", buttons: ["Cancel", "OK"], field: .plain)
        case "closepermsheet": closePermSheet()
        case "sheet":
            presenting.append("sheet")
            let sheet = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 360, height: 140), styleMask: [.titled], backing: .buffered, defer: false)
            sheet.title = "Fixture Document Sheet"
            let label = NSTextField(labelWithString: "Fixture document sheet text")
            label.frame = NSRect(x: 20, y: 80, width: 320, height: 24)
            sheet.contentView?.addSubview(label)
            button("Close Sheet", in: sheet.contentView!, x: 210, action: #selector(closeSheet))
            customSheet = sheet
            main.beginSheet(sheet) { _ in self.customSheet = nil; self.finish("sheet", "closed") }
        case "open":
            presenting.append("open")
            later {
                let panel = NSOpenPanel()
                panel.message = "Fixture open panel"
                panel.directoryURL = URL(fileURLWithPath: self.directory)
                panel.canChooseDirectories = false
                self.openPanel = panel
                let response = panel.runModal()
                self.openPanel = nil
                self.finish("open", response == .OK ? "ok" : "cancel")
            }
        case "opensheet":
            // An open panel as a sheet, as System Settings shows Login Items' "+".
            presenting.append("opensheet")
            let panel = NSOpenPanel()
            panel.message = "Fixture open sheet"
            panel.directoryURL = URL(fileURLWithPath: directory)
            panel.canChooseDirectories = false
            openSheet = panel
            panel.beginSheetModal(for: main) { response in
                self.openSheet = nil
                self.finish("opensheet", response == .OK ? "ok" : "cancel")
            }
        case "contentsheet":
            // Attached to the open panel, as its Go to Folder sheet is: one native field, and a
            // scroll area that holds a secure field and Allow / Deny (review of e0e7257).
            guard let panel = openSheet else { break }
            presenting.append("contentsheet")
            let sheet = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 360, height: 220), styleMask: [.titled], backing: .buffered, defer: false)
            sheet.contentView?.addSubview(NSTextField(frame: NSRect(x: 20, y: 184, width: 320, height: 24)))
            let scroll = NSScrollView(frame: NSRect(x: 20, y: 20, width: 320, height: 150))
            let document = NSView(frame: NSRect(x: 0, y: 0, width: 300, height: 140))
            document.addSubview(NSSecureTextField(frame: NSRect(x: 10, y: 96, width: 280, height: 24)))
            for (index, title) in ["Deny", "Allow"].enumerated() {
                let item = NSButton(title: title, target: self, action: #selector(closeContentSheet))
                item.frame = NSRect(x: 10 + CGFloat(index) * 140, y: 30, width: 130, height: 32)
                document.addSubview(item)
            }
            scroll.documentView = document
            sheet.contentView?.addSubview(scroll)
            contentSheet = sheet
            panel.beginSheet(sheet) { _ in
                self.contentSheet = nil
                self.finish("contentsheet", "closed")
            }
        case "closecontentsheet": closeContentSheet()
        case "savesheet":
            presenting.append("savesheet")
            let panel = NSSavePanel()
            panel.message = "Fixture save sheet"
            panel.directoryURL = URL(fileURLWithPath: directory)
            panel.nameFieldStringValue = "fixture-untitled.txt"
            savePanel = panel
            panel.beginSheetModal(for: main) { response in
                self.savePanel = nil
                self.finish("savesheet", response == .OK ? "ok" : "cancel")
            }
        case "modalwindow":
            presenting.append("modalwindow")
            later {
                let window = NSWindow(contentRect: NSRect(x: 300, y: 300, width: 380, height: 160), styleMask: [.titled], backing: .buffered, defer: false)
                window.title = "Fixture Modal Window"
                window.isReleasedWhenClosed = false
                let label = NSTextField(labelWithString: "Fixture custom modal window")
                label.frame = NSRect(x: 20, y: 100, width: 340, height: 24)
                window.contentView?.addSubview(label)
                self.button("Modal Done", in: window.contentView!, x: 230, action: #selector(self.modalDone))
                self.modalWindow = window
                let response = NSApp.runModal(for: window)
                window.orderOut(nil)
                self.modalWindow = nil
                self.finish("modalwindow", response == .OK ? "done" : "aborted")
            }
        case "modalflag":
            presenting.append("modalflag")
            // Closable, and no button cancels it: blocked_by_modal names Escape and the close button.
            let window = NSWindow(contentRect: onScreen(240, 280, 360, 150), styleMask: [.titled, .closable], backing: .buffered, defer: false)
            window.title = "Fixture Flagged Modal"
            window.isReleasedWhenClosed = false
            window.setAccessibilitySubrole(.dialog)
            window.setAccessibilityModal(true)
            let label = NSTextField(labelWithString: "Fixture flagged modal text")
            label.frame = NSRect(x: 20, y: 90, width: 320, height: 24)
            window.contentView?.addSubview(label)
            button("Flagged Done", in: window.contentView!, x: 210, action: #selector(flaggedDone))
            flagged = window
            window.orderFrontRegardless()
        case "dismiss":
            if flagged != nil { flaggedClose("aborted") }
            if let sheet = customSheet { main.endSheet(sheet) }
            if let panel = savePanel { panel.cancel(nil) }
            if let panel = openPanel { panel.cancel(nil) }
            closeContentSheet()
            if let panel = openSheet { panel.cancel(nil) }
            closePermSheet()
            if let alert = alert {
                if let sheet = main.attachedSheet, sheet == alert.window { main.endSheet(sheet, returnCode: .abort) }
                else { NSApp.abortModal() }
            }
            if modalWindow != nil { NSApp.abortModal() }
        default: break
        }
    }
    @objc func flaggedDone() { flaggedClose("done") }
    func flaggedClose(_ response: String) {
        flagged?.orderOut(nil); flagged = nil
        finish("modalflag", response)
    }
    @objc func closeSheet() { if let sheet = customSheet { main.endSheet(sheet) } }
    @objc func closeContentSheet() { if let sheet = contentSheet { openSheet?.endSheet(sheet) } }
    @objc func closePermSheet() { if let sheet = permSheet { second.endSheet(sheet) } }
    @objc func modalDone() { NSApp.stopModal(withCode: .OK) }
    func record() {
        guard let statePath = statePath else { return }
        if guardMode {
            let frame = guardWindow.map { [$0.frame.minX, $0.frame.minY, $0.frame.width, $0.frame.height] } ?? []
            let state: [String: Any] = ["pid": Int(getpid()), "guard": true, "placed": placed, "allowClicks": allowClicks, "denyClicks": denyClicks,
                "frame": frame, "windowNumber": guardWindow?.windowNumber ?? 0, "active": NSApp.isActive, "activations": activations,
                "screen": NSStringFromRect(screen.frame), "avoidsPointer": avoidsPointer]
            if let bytes = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]),
               let text = String(data: bytes, encoding: .utf8), text != previous {
                try? bytes.write(to: URL(fileURLWithPath: statePath), options: .atomic)
                previous = text
            }
            return
        }
        let state: [String: Any] = [
            "pid": Int(getpid()), "mainClicks": mainClicks, "secondClicks": secondClicks,
            "responses": responses, "presenting": presenting,
            "modalWindow": NSApp.modalWindow?.title ?? "", "attachedSheet": main.attachedSheet?.title ?? "",
            "mainWindowNumber": main.windowNumber, "secondWindowNumber": second.windowNumber, "active": NSApp.isActive,
            "activations": activations, "screen": NSStringFromRect(screen.frame), "avoidsPointer": avoidsPointer,
            "screens": NSScreen.screens.count,
        ]
        if let bytes = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]),
           let text = String(data: bytes, encoding: .utf8), text != previous {
            try? bytes.write(to: URL(fileURLWithPath: statePath), options: .atomic)
            previous = text
        }
    }
}

if CommandLine.arguments.dropFirst().first == "--window-order" {
    let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    let windows = rows.map { ["id": $0[kCGWindowNumber as String] as? Int ?? 0, "pid": $0[kCGWindowOwnerPID as String] as? Int ?? 0, "layer": $0[kCGWindowLayer as String] as? Int ?? 0] }
    let output: [String: Any] = ["frontmostPid": Int(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0), "windows": windows]
    if let data = try? JSONSerialization.data(withJSONObject: output) { FileHandle.standardOutput.write(data) }
    exit(0)
}
let app = NSApplication.shared
let delegate = BlockersFixture()
app.delegate = delegate
app.setActivationPolicy(CommandLine.arguments.dropFirst(3).first == "guard" ? .accessory : .regular)
app.run()
