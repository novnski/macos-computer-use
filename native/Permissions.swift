import AppKit
import ApplicationServices

final class PermissionAppIcon: NSImageView, NSDraggingSource {
    var onDragEnded: (() -> Void)?
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {
        let item = NSDraggingItem(pasteboardWriter: Bundle.main.bundleURL as NSURL)
        item.setDraggingFrame(bounds, contents: image)
        beginDraggingSession(with: [item], event: event, source: self)
    }
    func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation { .copy }
    func draggingSession(_ session: NSDraggingSession, endedAt point: NSPoint, operation: NSDragOperation) { onDragEnded?() }
}

final class PermissionHelperPanel: NSPanel {
    var onDismiss: (() -> Void)?
    override func close() { super.close(); let handler = onDismiss; onDismiss = nil; handler?() }
}

final class PermissionSetup: NSObject, NSWindowDelegate, NSApplicationDelegate {
    static let shared = PermissionSetup()
    private var window: NSWindow?
    private var accessory: NSPanel?
    private var timer: Timer?
    private var browserTask: Task<Void, Never>?
    private var statuses: [NSTextField] = []
    private var buttons: [NSButton] = []
    private var indicators: [NSImageView] = []
    private var summary: NSTextField?
    private var done: NSButton?
    private var pending: [Int: Date] = [:]
    private var lastError: String?
    private var browserConnected = false
    private var awaitingChromeConnection = false
    private var accessoryPermission: Int?
    private var transitioningAccessory = false
    private var accessorySize = NSSize(width:300,height:232)
    private var sourceFrame: NSRect?
    private let anchors = ["Privacy_Accessibility", "Privacy_ScreenCapture"]
    private var browserConfig: [String: String] {
        let url = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/Desktop Use MCP/browser-setup.json")
        guard let data = try? Data(contentsOf:url) else { return [:] }
        return (try? JSONSerialization.jsonObject(with:data)) as? [String:String] ?? [:]
    }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool { show(); return true }
    @objc func show() {
        if window == nil { build() }
        refresh()
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in self?.refresh() }
        checkBrowser()
    }
    private func label(_ text: String, size: CGFloat = 13, bold: Bool = false) -> NSTextField {
        let label = NSTextField(wrappingLabelWithString: text)
        label.font = bold ? .boldSystemFont(ofSize: size) : .systemFont(ofSize: size)
        return label
    }
    private func appIcon(_ size: CGFloat) -> PermissionAppIcon {
        let icon = PermissionAppIcon(frame:NSRect(x:0,y:0,width:size,height:size))
        icon.image = NSWorkspace.shared.icon(forFile:Bundle.main.bundlePath)
        icon.imageScaling = .scaleProportionallyUpOrDown
        icon.setAccessibilityLabel("Drag Desktop Use Worker into System Settings")
        icon.toolTip = "Drag this app into the permission list"
        icon.widthAnchor.constraint(equalToConstant:size).isActive = true
        icon.heightAnchor.constraint(equalToConstant:size).isActive = true
        icon.onDragEnded = { [weak self] in self?.refresh() }
        return icon
    }
    private func build() {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 580, height: 590), styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Set up Desktop Use"
        window.isReleasedWhenClosed = false; window.delegate = self
        let stack = NSStackView(); stack.orientation = .vertical; stack.alignment = .leading; stack.spacing = 20
        stack.translatesAutoresizingMaskIntoConstraints = false
        window.contentView!.addSubview(stack)
        NSLayoutConstraint.activate([stack.leadingAnchor.constraint(equalTo:window.contentView!.leadingAnchor,constant:28),stack.trailingAnchor.constraint(equalTo:window.contentView!.trailingAnchor,constant:-28),stack.topAnchor.constraint(equalTo:window.contentView!.topAnchor,constant:24)])
        let header = NSStackView(views:[appIcon(48),label("Let your agent work with your Mac",size:21,bold:true)]); header.spacing = 16
        stack.addArrangedSubview(header)
        stack.addArrangedSubview(label("Choose the access your agent needs. You can pause or stop computer use at any time from the menu bar."))
        for (index,title) in ["Accessibility", "Screen Recording", "Google Chrome · Optional"].enumerated() {
            let icon = NSImageView(); icon.image = NSImage(systemSymbolName:["hand.point.up.left","rectangle.inset.filled","globe"][index],accessibilityDescription:nil)
            icon.contentTintColor = .secondaryLabelColor; icon.imageScaling = .scaleProportionallyUpOrDown
            icon.widthAnchor.constraint(equalToConstant:24).isActive = true; icon.heightAnchor.constraint(equalToConstant:24).isActive = true
            icon.setAccessibilityElement(false); icon.cell?.setAccessibilityElement(false)
            let detail = label(["Read controls and interact with apps.","See app windows and show the macOS sharing indicator.","Work in background tabs while you keep browsing."][index]); detail.textColor = .secondaryLabelColor
            let status = label("Checking…",size:12)
            let text = NSStackView(views:[label(title,size:15,bold:true),detail,status]); text.orientation = .vertical; text.alignment = .leading; text.spacing = 5;text.setContentHuggingPriority(.defaultLow,for:.horizontal);text.widthAnchor.constraint(equalToConstant:342).isActive = true
            let button = NSButton(title:index == 2 ? "Set Up Chrome" : "Open Settings",target:self,action:#selector(openSettings(_:))); button.tag = index; button.widthAnchor.constraint(equalToConstant:130).isActive = true
            if index < 2 { button.setAccessibilityLabel("\(title) settings") }
            let row = NSStackView(views:[icon,text,button]); row.spacing = 14; stack.addArrangedSubview(row); row.widthAnchor.constraint(equalTo:stack.widthAnchor).isActive = true
            statuses.append(status); buttons.append(button); indicators.append(icon)
        }
        let reveal = NSButton(title:"Show App in Finder",target:self,action:#selector(revealApp))
        let help = NSStackView(views:[label("App missing from Settings? Drag this icon into the permission list, then enable its switch."),reveal]); help.orientation = .vertical; help.alignment = .leading
        let dragRow = NSStackView(views:[appIcon(44),help]); dragRow.spacing = 16; stack.addArrangedSubview(dragRow)
        let summary = label(""); summary.textColor = .secondaryLabelColor; stack.addArrangedSubview(summary); self.summary = summary
        let later = NSButton(title:"Set Up Later",target:self,action:#selector(closeSetup))
        let done = NSButton(title:"Done",target:self,action:#selector(closeSetup)); self.done = done; done.keyEquivalent = "\r"
        stack.addArrangedSubview(NSStackView(views:[later,done]))
        window.center(); self.window = window
    }
    @objc private func openSettings(_ sender: NSButton) {
        lastError = nil
        if sender.tag == 2 { if browserConnected { openExtensions() } else { showChrome() }; return }
        pending[sender.tag] = Date()
        if sender.tag == 0 { _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String:true] as CFDictionary) }
        else if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
        if let url = URL(string:"x-apple.systempreferences:com.apple.preference.security?\(anchors[sender.tag])"), NSWorkspace.shared.open(url) {
            showAccessory(for:sender.tag, source:sender)
        } else { lastError = "Could not open Settings. Open Privacy & Security manually." }
        refresh()
    }
    private func showAccessory(for permission: Int, source: NSButton) {
        accessory?.close(); accessoryPermission = permission
        let panel = PermissionHelperPanel(contentRect:NSRect(x:0,y:0,width:300,height:208),styleMask:[.titled,.closable,.utilityWindow,.nonactivatingPanel],backing:.buffered,defer:false)
        panel.title = permission == 0 ? "Enable Accessibility" : "Enable Screen Recording"
        panel.isReleasedWhenClosed = false; panel.hidesOnDeactivate = false; panel.level = .floating
        let icon = appIcon(64);icon.frame = NSRect(x:118,y:120,width:64,height:64)
        let instructions = label("Drag this app into the list, then enable Desktop Use Worker.",size:14)
        instructions.alignment = .center;instructions.preferredMaxLayoutWidth = 264
        instructions.maximumNumberOfLines = 3;instructions.lineBreakMode = .byWordWrapping
        instructions.frame = NSRect(x:18,y:54,width:264,height:56)
        let back = NSButton(title:"Back to Setup",target:self,action:#selector(returnToSetup))
        back.frame = NSRect(x:74,y:14,width:152,height:32)
        panel.contentView!.addSubview(icon);panel.contentView!.addSubview(instructions);panel.contentView!.addSubview(back)
        sourceFrame = source.window?.convertToScreen(source.convert(source.bounds,to:nil))
        panel.onDismiss = { [weak self] in
            guard let self = self else { return }
            self.accessory = nil;self.accessoryPermission = nil;self.show()
        }
        self.accessory = panel
        window?.orderOut(nil)
        accessorySize = panel.frame.size
        let target = accessoryFrame(size:accessorySize)
        transitioningAccessory = true
        if let from = sourceFrame, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion { panel.setFrame(from,display:false);panel.alphaValue = 0 }
        else { panel.setFrame(target,display:false) }
        panel.orderFrontRegardless()
        NSAnimationContext.runAnimationGroup({ context in
            context.duration = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? 0 : 0.22
            panel.animator().setFrame(target,display:true); panel.animator().alphaValue = 1
        },completionHandler:{ [weak self] in
            guard let self = self,self.accessory === panel else { return }
            panel.setFrame(target,display:true);self.transitioningAccessory = false
        })
    }
    private func accessoryFrame(size:NSSize) -> NSRect {
        let screen = window?.screen ?? NSScreen.main
        let visible = screen?.visibleFrame ?? NSRect(x:0,y:0,width:1440,height:900)
        var origin = NSPoint(x:visible.maxX-size.width-20,y:visible.midY-size.height/2)
        if let pid = NSRunningApplication.runningApplications(withBundleIdentifier:"com.apple.systempreferences").first?.processIdentifier,
           let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly,.excludeDesktopElements],0) as? [[String:Any]],
           let row = rows.first(where:{($0[kCGWindowOwnerPID as String] as? Int) == Int(pid) && ($0[kCGWindowLayer as String] as? Int) == 0}),
           let bounds = row[kCGWindowBounds as String] as? [String:Any], let rect = CGRect(dictionaryRepresentation:bounds as CFDictionary) {
            origin.x = rect.maxX+12
            if origin.x+size.width > visible.maxX { origin.x = rect.minX-size.width-12 }
            origin.y = (NSScreen.screens.first?.frame.maxY ?? visible.maxY)-rect.minY-size.height
        }
        origin.x = max(visible.minX+12,min(origin.x,visible.maxX-size.width-12));origin.y = max(visible.minY+12,min(origin.y,visible.maxY-size.height-12))
        return NSRect(origin:origin,size:size)
    }
    @objc private func returnToSetup() {
        let old = accessory; (old as? PermissionHelperPanel)?.onDismiss = nil; accessory = nil; accessoryPermission = nil; awaitingChromeConnection = false
        NSAnimationContext.runAnimationGroup({ context in
            context.duration = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? 0 : 0.18
            if let frame = sourceFrame { old?.animator().setFrame(frame,display:true) }
            old?.animator().alphaValue = 0
        },completionHandler:{old?.close()})
        show()
    }
    private func showChrome() {
        awaitingChromeConnection = true
        let panel = NSPanel(contentRect:NSRect(x:0,y:0,width:420,height:250),styleMask:[.titled,.closable],backing:.buffered,defer:false)
        panel.title = "Set Up Chrome"; panel.isReleasedWhenClosed = false
        let description = browserConfig["extensionPath"] == nil ? "Run the Desktop Use installer first to prepare the Chrome bridge. Then return here." : "1. Open Extensions and enable Developer mode.\n2. Click Load unpacked and choose the extension folder.\n3. Keep the extension enabled. Setup will confirm a live connection."
        let descriptionLabel = label(description,size:14); descriptionLabel.widthAnchor.constraint(equalToConstant:372).isActive = true
        let stack = NSStackView(views:[descriptionLabel,NSButton(title:"Open Chrome Extensions",target:self,action:#selector(openExtensions)),NSButton(title:"Show Extension Folder",target:self,action:#selector(revealExtension)),NSButton(title:"Check Connection",target:self,action:#selector(checkBrowser))]);stack.orientation = .vertical;stack.alignment = .leading;stack.spacing = 15;stack.frame = NSRect(x:24,y:24,width:372,height:198)
        panel.contentView?.addSubview(stack); accessory?.close();accessory = panel;accessoryPermission = nil
        panel.center();panel.makeKeyAndOrderFront(nil)
    }
    @objc private func openExtensions() {
        guard let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier:"com.google.Chrome"),let url = URL(string:"chrome://extensions") else { lastError = "Install Google Chrome to continue.";refresh();return }
        NSWorkspace.shared.open([url],withApplicationAt:app,configuration:NSWorkspace.OpenConfiguration()) { _,error in
            if let error = error { DispatchQueue.main.async { self.lastError = error.localizedDescription;self.refresh() } }
        }
    }
    @objc private func revealExtension() { if let path = browserConfig["extensionPath"] { NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath:path)]) } }
    @objc private func revealApp() { NSWorkspace.shared.activateFileViewerSelecting([Bundle.main.bundleURL]) }
    @objc private func closeSetup() { window?.close() }
    func windowWillClose(_ notification:Notification) { timer?.invalidate();timer = nil;browserTask?.cancel();browserTask = nil;(accessory as? PermissionHelperPanel)?.onDismiss = nil;accessory?.close();accessory = nil }
    @objc private func checkBrowser() {
        guard browserTask == nil else { return }
        browserTask = Task { @MainActor [weak self] in
            guard let self = self else { return }
            defer { self.browserTask = nil }
            let directory = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Caches/desktop-use-mcp/browsers")
            let files = (try? FileManager.default.contentsOfDirectory(at:directory,includingPropertiesForKeys:nil)) ?? []
            var connected = false
            for file in files.prefix(20) where file.pathExtension == "json" {
                if Task.isCancelled { return }
                guard let data = try? Data(contentsOf:file), let row = (try? JSONSerialization.jsonObject(with:data)) as? [String:Any],let port = row["port"] as? Int,(1...65535).contains(port),let token = row["token"] as? String,token.count == 64,let url = URL(string:"http://127.0.0.1:\(port)/status") else { continue }
                var request = URLRequest(url:url);request.timeoutInterval = 1;request.setValue("Bearer \(token)",forHTTPHeaderField:"Authorization")
                if let (body,response) = try? await URLSession.shared.data(for:request), (response as? HTTPURLResponse)?.statusCode == 200,let result = (try? JSONSerialization.jsonObject(with:body)) as? [String:Any],result["connected"] as? Bool == true { connected = true;break }
            }
            self.browserConnected = connected
            if self.window?.isVisible == true { self.updateRows() }
        }
    }
    private func refresh() { updateRows();checkBrowser() }
    private func updateRows() {
        guard statuses.count == 3 else { return }
        let granted = [AXIsProcessTrusted(),CGPreflightScreenCaptureAccess(),browserConnected]
        for index in 0..<3 {
            if granted[index] { pending.removeValue(forKey:index) }
            let waiting = pending[index].map { Date().timeIntervalSince($0) < 30 } ?? false
            statuses[index].stringValue = granted[index] ? (index == 2 ? "Connected" : "Enabled") : index == 2 ? "Not connected" : waiting ? "Waiting for you to enable the switch…" : "Not enabled for this process"
            statuses[index].textColor = granted[index] ? .systemGreen : .secondaryLabelColor
            indicators[index].contentTintColor = granted[index] ? .systemGreen : .secondaryLabelColor
            buttons[index].title = index == 2 ? (browserConnected ? "Manage Chrome" : "Set Up Chrome") : granted[index] ? "Settings" : "Open Settings"
        }
        done?.isEnabled = granted[0] && granted[1]
        summary?.stringValue = lastError ?? (granted[0] && granted[1] ? (browserConnected ? "Your Mac and Chrome are ready." : "Your Mac is ready. Chrome can be connected later.") : "Already enabled? Use Quit & Reopen if macOS requests it, then reconnect your agent.")
        if awaitingChromeConnection, browserConnected { returnToSetup() }
        else if let permission = accessoryPermission, granted[permission] { returnToSetup() }
        else if let panel = accessory, accessoryPermission != nil, panel.isVisible, !transitioningAccessory { let target = accessoryFrame(size:accessorySize);if panel.frame != target { panel.setFrame(target,display:true) } }
    }
    var isGuidingSystemSettings: Bool { accessoryPermission != nil && accessory?.isVisible == true }
}
