import AppKit
import ApplicationServices
import Darwin
import Foundation

// Blocking modal UI: detection (read-only) and input protection. See docs/features/blockers.md.
// Detection uses only CGWindowListCopyWindowInfo and AX attribute reads. It never performs AX
// actions or attribute writes, activates or orders windows, captures pixels, or installs input
// monitors on another process.

/// Processes that present security, permission, Gatekeeper or system alert UI. macOS Computer Use never
/// observes, captures, activates or sends input to them; their on-screen windows are reported as
/// blockers that the agent may not dismiss.
/// Provenance: bundle IDs and executable names were read from the installed bundles and running
/// processes on macOS 27.0.1 (26A434), Apple M3 Max. Which agent shows a given prompt varies by
/// release (TCC prompts have moved between UserNotificationCenter, universalAccessAuthWarn and
/// AuthorizationPromptService), so every known one is listed.
enum ProtectedSystemUI {
    static let kinds: [String: String] = [
        "com.apple.SecurityAgent": "system_security",
        "com.apple.LocalAuthentication.UIAgent": "system_security", // coreautha: Touch ID / password
        "com.apple.LocalAuthenticationRemoteService": "system_security",
        "com.apple.security.Keychain-Circle-Notification": "system_security",
        "com.apple.EscrowSecurityAlert": "system_security",
        "com.apple.NetAuthAgent": "system_security",
        "com.apple.accessibility.universalAccessAuthWarn": "system_permission",
        "com.apple.tcc.AuthorizationPromptService": "system_permission",
        "com.apple.CoreLocationAgent": "system_permission",
        "com.apple.screencaptureui": "system_permission", // ScreenCaptureKit picker and capture consent
        "com.apple.UserNotificationCenter": "system_alert", // CFUserNotification alerts, older TCC prompts
        "com.apple.coreservices.uiagent": "system_gatekeeper", // "downloaded from the Internet"
        "com.apple.XProtectFramework.XProtect": "system_gatekeeper",
    ]
    /// Executable names for processes NSRunningApplication reports without the expected bundle ID.
    static let executables: [String: String] = [
        "SecurityAgent": "com.apple.SecurityAgent", "coreautha": "com.apple.LocalAuthentication.UIAgent",
        "LocalAuthenticationRemoteService": "com.apple.LocalAuthenticationRemoteService",
        "universalAccessAuthWarn": "com.apple.accessibility.universalAccessAuthWarn",
        "AuthorizationPromptService": "com.apple.tcc.AuthorizationPromptService",
        "UserNotificationCenter": "com.apple.UserNotificationCenter",
        "CoreServicesUIAgent": "com.apple.coreservices.uiagent", "XProtect": "com.apple.XProtectFramework.XProtect",
        "screencaptureui": "com.apple.screencaptureui", "CoreLocationAgent": "com.apple.CoreLocationAgent",
        "EscrowSecurityAlert": "com.apple.EscrowSecurityAlert", "NetAuthAgent": "com.apple.NetAuthAgent",
    ]
    static let systemSettings = "com.apple.systempreferences"
    /// Additional bundle IDs whose sheets count as System Settings sheets (comma separated): permission
    /// decisions unless they are a file chooser. It can only add protection (the blockers E2E uses it).
    static let extraSettings: Set<String> = Set((ProcessInfo.processInfo.environment["MACOS_COMPUTER_USE_EXTRA_SETTINGS_BUNDLE_IDS"] ?? "")
        .split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty })
    static func isSettings(_ bundleId: String) -> Bool { bundleId == systemSettings || extraSettings.contains(bundleId) }
    /// Additional bundle IDs to treat as security UI (comma separated). It can only add protection.
    static let extraProtected: Set<String> = Set((ProcessInfo.processInfo.environment["MACOS_COMPUTER_USE_EXTRA_PROTECTED_BUNDLE_IDS"] ?? "")
        .split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty })

    static func executableName(_ pid: pid_t) -> String {
        var buffer = [CChar](repeating: 0, count: 4096)
        guard proc_pidpath(pid, &buffer, UInt32(buffer.count)) > 0 else { return "" }
        return (String(cString: buffer) as NSString).lastPathComponent
    }
    static func identity(_ pid: pid_t) -> (bundleId: String, name: String) {
        let app = NSRunningApplication(processIdentifier: pid)
        let executable = executableName(pid)
        return (app?.bundleIdentifier ?? executables[executable] ?? "", app?.localizedName ?? executable)
    }
    /// The blocker kind of protected system UI, or nil for an ordinary process.
    static func protectedKind(bundleId: String, pid: pid_t? = nil) -> String? {
        if let kind = kinds[bundleId] { return kind }
        if extraProtected.contains(bundleId) { return "system_security" }
        if let pid = pid, let bundle = executables[executableName(pid)] { return kinds[bundle] }
        return nil
    }
    static func permissionWording(_ text: String) -> Bool {
        text.range(of: "would like to|wants to|access|allow|permission|privacy", options: [.regularExpression, .caseInsensitive]) != nil
    }
    static let captureUI = "com.apple.screencaptureui"
    static let captureToolbarKind = "system_capture_toolbar"
    /// screencaptureui shows capture consent prompts and the sharing picker, but also the
    /// screenshot and recording toolbar (⌘⇧5, QuickTime's New Screen Recording). Its windows (all,
    /// or the one at `bounds`) without permission wording are that toolbar: still never operated
    /// (Record captures the whole screen), but reported as what it is. Reads static text only.
    static func captureToolbar(pid: pid_t, bounds: CGRect? = nil) -> Bool {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.5)
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &value) == .success,
              var windows = value as? [AXUIElement], !windows.isEmpty else { return false }
        if let bounds = bounds { windows = windows.filter { blockerFrame($0).map { blockerSameFrame($0, bounds) } ?? false } }
        let deadline = Date().addingTimeInterval(0.5)
        return !windows.isEmpty && windows.allSatisfy { window in
            let summary = BlockerSummary(window, pid: pid, title: "", deadline: deadline)
            return !permissionWording((summary.texts + summary.buttons.map(\.title)).joined(separator: "\n"))
        }
    }
    static let captureToolbarMessage = "is macOS's screenshot and screen-recording toolbar (system_capture_toolbar), not a permission prompt. macOS Computer Use never operates it, because Record and Capture take the whole screen. Nothing was sent; ask the user to choose an option or to press Escape to close it."
}

fileprivate func blockerRead(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}
fileprivate func blockerText(_ element: AXUIElement, _ name: String) -> String {
    guard let value = blockerRead(element, name) else { return "" }
    if let value = value as? String { return value }
    if let value = value as? NSNumber { return value.stringValue }
    return ""
}
fileprivate func blockerElement(_ value: CFTypeRef?) -> AXUIElement? {
    guard let value = value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return unsafeBitCast(value, to: AXUIElement.self)
}
/// An open or save panel (a file chooser): AppKit identifies its window exactly as "open-panel" or
/// "save-panel", and its view is hosted by the open-and-save panel service; any other "-panel" is
/// not one (review of 1eea602). Bounded: 60 elements, depth 4.
fileprivate func blockerFilePanel(_ element: AXUIElement, pid: pid_t) -> Bool {
    if ["open-panel", "save-panel"].contains(blockerText(element, kAXIdentifierAttribute)) { return true }
    var budget = 60
    func remote(_ node: AXUIElement, _ depth: Int) -> Bool {
        budget -= 1
        guard budget > 0, depth <= 4 else { return false }
        var owner: pid_t = 0
        if depth > 0, AXUIElementGetPid(node, &owner) == .success, owner != pid,
           ProtectedSystemUI.identity(owner).bundleId.hasPrefix("com.apple.appkit.xpc.openAndSavePanelService") { return true }
        return (blockerRead(node, kAXChildrenAttribute) as? [AXUIElement] ?? []).contains { remote($0, depth + 1) }
    }
    return remote(element, 0)
}
/// A System Settings sheet that belongs to a file chooser: the chooser itself (blockerFilePanel), or
/// its Go to Folder sheet (smoke-1 on 6f91869, 92ee67c9), attached to it or drawn inside its frame.
/// Everything else stays a protected permission decision.
fileprivate func blockerPartOfFileChooser(_ sheet: AXUIElement, parent: AXUIElement?, choosers: [AXUIElement], pid: pid_t) -> Bool {
    if choosers.contains(where: { CFEqual($0, sheet) }) { return true }
    let attached = parent.map { parent in choosers.contains { CFEqual($0, parent) } } ?? false
    let inside = blockerFrame(sheet).map { frame in choosers.compactMap(blockerFrame).contains { $0.insetBy(dx: -2, dy: -2).contains(frame) } } ?? false
    guard attached || inside else { return false }
    return blockerGoToFolder(sheet, pid: pid, attached: attached)
}
/// The Go to Folder sheet, by shape: an allow-list, because a wording deny-list let a restart
/// notice, a password prompt, other languages and image-only prompts through (review of 1eea602).
/// Exactly one text input and no secure one, and the list of folders; the whole sheet read (a cut
/// summary fails); every view of another process the open and save panel service's (a remote view
/// of LocalAuthentication fails, also after one of the panel's). Measured on macOS 27 (blockers,
/// out/2026-10-18T21-41-35-404Z): the field, one folder list, one untitled control and no titled
/// button, no default or cancel button, and no panel-service view even though the chooser itself
/// has one. So: either no titled button and at most one untitled control, or an older sheet's Go
/// and Cancel (a default and a cancel button among at most three) when the panel service draws it,
/// since a code entry with OK and Cancel has that shape too (review of fc721cf). The restart
/// notice (no field), the secure entry and the code entry (titled OK and Cancel, no list) all
/// fail. Permission wording still vetoes it.
fileprivate func blockerGoToFolder(_ sheet: AXUIElement, pid: pid_t, attached: Bool) -> Bool {
    let title = blockerText(sheet, kAXTitleAttribute)
    let summary = BlockerSummary(sheet, pid: pid, title: title, deadline: Date().addingTimeInterval(0.5), scanContent: true)
    // Inside the folder list too: no secure field, no button and no permission text (review of e0e7257).
    guard !summary.truncated, !summary.secure, summary.textInputs == 1, summary.contentViews >= 1, summary.contentButtons == 0 else { return false }
    let panelService = { (remote: pid_t) in ProtectedSystemUI.identity(remote).bundleId.hasPrefix("com.apple.appkit.xpc.openAndSavePanelService") }
    guard summary.remotePids.allSatisfy(panelService) else { return false }
    if summary.buttons.isEmpty {
        // macOS 27's sheet is attached to its chooser (its AX parent; measured): not just drawn
        // inside the chooser's frame (review of e0e7257).
        guard attached, summary.buttonCount <= 1 else { return false }
    } else {
        guard !summary.remotePids.isEmpty, summary.buttonCount <= 3,
              let defaultButton = blockerElement(blockerRead(sheet, kAXDefaultButtonAttribute)),
              let cancelButton = blockerElement(blockerRead(sheet, kAXCancelButtonAttribute)),
              !CFEqual(defaultButton, cancelButton) else { return false }
    }
    return !ProtectedSystemUI.permissionWording(([title] + summary.texts + summary.buttons.map(\.title) + summary.contentTexts).joined(separator: "\n"))
}
fileprivate func blockerFrame(_ element: AXUIElement) -> CGRect? {
    guard let position = blockerRead(element, kAXPositionAttribute), let size = blockerRead(element, kAXSizeAttribute),
          CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
    var point = CGPoint.zero
    var dimensions = CGSize.zero
    guard AXValueGetValue(unsafeBitCast(position, to: AXValue.self), .cgPoint, &point),
          AXValueGetValue(unsafeBitCast(size, to: AXValue.self), .cgSize, &dimensions) else { return nil }
    return CGRect(origin: point, size: dimensions)
}
fileprivate func blockerSameFrame(_ a: CGRect, _ b: CGRect) -> Bool {
    abs(a.minX - b.minX) < 2 && abs(a.minY - b.minY) < 2 && abs(a.width - b.width) < 2 && abs(a.height - b.height) < 2
}

/// Static text and button titles of one blocker. Content containers (file lists, tables, web
/// areas) and every text input are skipped, so user data and secure values are never read.
struct BlockerSummary {
    var texts: [String] = []
    var buttons: [(title: String, element: AXUIElement)] = []
    var textInputs = 0
    var contentViews = 0
    var secure = false
    var remotePid: pid_t?
    /// Every other process whose view the blocker hosts (remotePid is the first).
    var remotePids = Set<pid_t>()
    /// Every button, titled or not, pop-up and menu buttons included (window controls excepted).
    var buttonCount = 0
    /// With `scanContent`: buttons and static text found inside content views. That text is user
    /// data (file names), read only for the permission-wording veto and never reported.
    var contentButtons = 0
    var contentTexts: [String] = []
    var truncated = false

    init() {}
    /// `scanContent` also walks content views (lists, tables, scroll and web areas), within the same
    /// budget, for the signals that make a sheet fail closed: a secure field, any button, permission
    /// text and another process's view (the file chooser's allow-list; review of e0e7257).
    init(_ root: AXUIElement, pid: pid_t, title: String, deadline: Date, scanContent: Bool = false) {
        let content: Set<String> = [kAXScrollAreaRole, kAXOutlineRole, kAXTableRole, kAXBrowserRole, kAXListRole, kAXRowRole,
            kAXCellRole, kAXColumnRole, "AXWebArea", "AXCollection", kAXMenuRole, kAXMenuBarRole]
        let inputs: Set<String> = [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole]
        let windowControls: Set<String> = [kAXCloseButtonSubrole, kAXMinimizeButtonSubrole, kAXZoomButtonSubrole,
            kAXFullScreenButtonSubrole, kAXToolbarButtonSubrole]
        var budget = 300
        let stop = min(deadline, Date().addingTimeInterval(0.75))
        func visit(_ element: AXUIElement, _ depth: Int) {
            budget -= 1
            guard budget > 0, depth <= 10, Date() < stop else { truncated = true; return }
            var elementPid: pid_t = 0
            if AXUIElementGetPid(element, &elementPid) == .success, elementPid != pid {
                if remotePid == nil { remotePid = elementPid }
                remotePids.insert(elementPid)
            }
            let role = blockerText(element, kAXRoleAttribute)
            let subrole = blockerText(element, kAXSubroleAttribute)
            if subrole == kAXSecureTextFieldSubrole { secure = true; textInputs += 1; return }
            if inputs.contains(role) { textInputs += 1; return }
            if content.contains(role) {
                contentViews += 1
                if scanContent { for child in blockerRead(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] { scan(child, depth + 1) } }
                return
            }
            if depth > 0, role == kAXSheetRole { return } // reported as its own blocker
            if role == kAXStaticTextRole {
                let text = blockerText(element, kAXValueAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
                if !text.isEmpty, text != title, texts.count < 8, !texts.contains(text) { texts.append(String(text.prefix(300))) }
                return
            }
            if role == kAXButtonRole {
                if !windowControls.contains(subrole) { buttonCount += 1 }
                let label = blockerText(element, kAXTitleAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
                if !windowControls.contains(subrole), !label.isEmpty, buttons.count < 12 { buttons.append((String(label.prefix(80)), element)) }
                return
            }
            if [kAXPopUpButtonRole, kAXMenuButtonRole].contains(role) { buttonCount += 1; return }
            for child in blockerRead(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] { visit(child, depth + 1) }
        }
        func scan(_ element: AXUIElement, _ depth: Int) {
            budget -= 1
            guard budget > 0, depth <= 14, Date() < stop else { truncated = true; return }
            var elementPid: pid_t = 0
            if AXUIElementGetPid(element, &elementPid) == .success, elementPid != pid { remotePids.insert(elementPid) }
            let role = blockerText(element, kAXRoleAttribute)
            if blockerText(element, kAXSubroleAttribute) == kAXSecureTextFieldSubrole { secure = true; return }
            if [kAXButtonRole, kAXPopUpButtonRole, kAXMenuButtonRole].contains(role) { contentButtons += 1; return }
            if inputs.contains(role) { return }
            if role == kAXStaticTextRole {
                let text = blockerText(element, kAXValueAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
                if !text.isEmpty, contentTexts.count < 40 { contentTexts.append(String(text.prefix(300))) }
                return
            }
            for child in blockerRead(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] { scan(child, depth + 1) }
        }
        visit(root, 0)
    }
}

/// One detected blocker: its JSON report plus the AX references used for input decisions.
struct ModalBlocker {
    var info: [String: Any]
    let element: AXUIElement?
    let parent: AXUIElement?
    let frame: CGRect?
    let parentFrame: CGRect?
    /// "app" (app-modal), "window" (sheet on parent), "system", "visual" or "none" (non-modal).
    let scope: String
    let isProtected: Bool
    let buttons: [(title: String, element: AXUIElement)]
    /// The window's own close button, when it has an enabled one (app blockers only).
    var closeButton: AXUIElement? = nil
}

struct BlockerScreenWindow {
    let id: Int
    let pid: pid_t
    let layer: Int
    let bounds: CGRect
    let name: String
    let alpha: Double
    let order: Int
}

extension Worker {
    /// On-screen windows, front to back. Window names need Screen Recording; they may be empty.
    func blockerScreenWindows() -> [BlockerScreenWindow] {
        let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        return rows.enumerated().compactMap { index, row in
            guard let pid = row[kCGWindowOwnerPID as String] as? Int, let id = row[kCGWindowNumber as String] as? Int,
                  let dictionary = row[kCGWindowBounds as String] as? [String: Any],
                  let bounds = CGRect(dictionaryRepresentation: dictionary as CFDictionary) else { return nil }
            return BlockerScreenWindow(id: id, pid: pid_t(pid), layer: row[kCGWindowLayer as String] as? Int ?? 0, bounds: bounds,
                name: row[kCGWindowName as String] as? String ?? "", alpha: (row[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1, order: index)
        }
    }
    /// All of a process's windows (every Space) for frame-to-windowId matching.
    func blockerWindowRows(_ pid: pid_t) -> [(id: Int, bounds: CGRect)] {
        (CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []).compactMap { row in
            guard (row[kCGWindowOwnerPID as String] as? Int) == Int(pid), let id = row[kCGWindowNumber as String] as? Int,
                  let dictionary = row[kCGWindowBounds as String] as? [String: Any],
                  let bounds = CGRect(dictionaryRepresentation: dictionary as CFDictionary) else { return nil }
            return (id, bounds)
        }
    }

    /// Sheets, app-modal windows and dialogs of one app, from its own accessibility tree.
    /// `detailed: false` reads only what input decisions need (no text, no window IDs).
    func appModalBlockers(_ pid: pid_t, detailed: Bool, deadline: Date) -> [ModalBlocker] {
        let identity = ProtectedSystemUI.identity(pid)
        let settings = ProtectedSystemUI.isSettings(identity.bundleId)
        let rows = detailed ? blockerWindowRows(pid) : []
        func windowId(_ frame: CGRect?) -> Int? { frame.flatMap { frame in rows.first { blockerSameFrame($0.bounds, frame) }?.id } }
        var result: [ModalBlocker] = []
        func add(_ element: AXUIElement, parent: AXUIElement?, sheet: Bool, modal: Bool, choosers: [AXUIElement]) {
            guard !result.contains(where: { $0.element.map { CFEqual($0, element) } ?? false }) else { return }
            let frame = blockerFrame(element)
            let parentFrame = parent.flatMap(blockerFrame)
            let scope = sheet ? "window" : modal ? "app" : "none"
            // System Settings sheets ask for permission decisions, except a file chooser and the
            // sheets attached to it (Login Items' "+" and its Go to Folder sheet; round 2 and smoke-1,
            // 92ee67c9; docs/features/tool-loop.md, 11ab). Adding an app to a privacy list through
            // one still needs the authentication that follows, which stays protected.
            let filePanel = settings && sheet && blockerPartOfFileChooser(element, parent: parent, choosers: choosers, pid: pid)
            let isProtected = settings && sheet && !filePanel
            guard detailed else {
                result.append(ModalBlocker(info: [:], element: element, parent: parent, frame: frame, parentFrame: parentFrame, scope: scope, isProtected: isProtected, buttons: []))
                return
            }
            let role = blockerText(element, kAXRoleAttribute)
            let subrole = blockerText(element, kAXSubroleAttribute)
            let title = blockerText(element, kAXTitleAttribute)
            let identifier = blockerText(element, kAXIdentifierAttribute)
            let summary = BlockerSummary(element, pid: pid, title: title, deadline: deadline)
            let remote = summary.remotePid.map { (pid: $0, bundleId: ProtectedSystemUI.identity($0).bundleId) }
            let defaultButton = blockerElement(blockerRead(element, kAXDefaultButtonAttribute))
            let style: String
            if ["open-panel", "save-panel"].contains(identifier) || remote?.bundleId.hasPrefix("com.apple.appkit.xpc.") == true { style = "panel" }
            // NSAlert: untitled, only text and buttons, and always a default (Return) button.
            else if title.isEmpty, defaultButton != nil, summary.textInputs == 0, summary.contentViews == 0, !summary.buttons.isEmpty, !summary.texts.isEmpty { style = "alert" }
            else { style = "custom" }
            let kind: String
            if isProtected { kind = "system_permission" }
            else if sheet { kind = "app_sheet" }
            else if style == "alert" { kind = "app_alert" }
            else if style == "panel" || title.isEmpty { kind = "app_dialog" }
            else { kind = "app_modal_window" }
            var texts = summary.texts
            var displayTitle = title
            if displayTitle.isEmpty, style == "alert", !texts.isEmpty { displayTitle = texts.removeFirst() }
            var info: [String: Any] = [
                "kind": kind, "scope": scope, "style": style, "ownerBundleId": identity.bundleId, "ownerPid": Int(pid),
                "ownerName": identity.name, "windowId": windowId(frame) ?? NSNull(), "title": String(displayTitle.prefix(200)),
                "message": String(texts.joined(separator: "\n").prefix(600)), "buttons": summary.buttons.map { $0.title },
                "blocksTarget": sheet || modal, "agentMayDismiss": !isProtected, "protected": isProtected,
                "reason": sheet ? "sheet_on_window" : modal ? "app_modal" : "non_modal_dialog",
                "role": role, "subrole": subrole, "hasSecureField": summary.secure, "textTruncated": summary.truncated,
            ]
            if let frame = frame { info["bounds"] = rectJSON(frame) }
            if filePanel || blockerFilePanel(element, pid: pid) { info["filePanel"] = true }
            if let parentId = windowId(parentFrame) { info["parentWindowId"] = parentId }
            if let button = defaultButton { info["defaultButton"] = String(blockerText(button, kAXTitleAttribute).prefix(80)) }
            if let button = blockerElement(blockerRead(element, kAXCancelButtonAttribute)) { info["cancelButton"] = String(blockerText(button, kAXTitleAttribute).prefix(80)) }
            let close = blockerElement(blockerRead(element, kAXCloseButtonAttribute)).flatMap { button in
                blockerRead(button, kAXEnabledAttribute) as? Bool == false ? nil : button
            }
            if close != nil { info["closeButton"] = true }
            if let remote = remote { info["remoteService"] = ["pid": Int(remote.pid), "bundleId": remote.bundleId] }
            // The counts the file-chooser allow-list reads, for the bundles a test makes count as
            // System Settings (MACOS_COMPUTER_USE_EXTRA_SETTINGS_BUNDLE_IDS) only.
            if sheet, ProtectedSystemUI.extraSettings.contains(identity.bundleId) {
                info["chooserShape"] = ["textInputs": summary.textInputs, "contentViews": summary.contentViews, "buttons": summary.buttonCount,
                                        "remoteProcesses": summary.remotePids.count, "truncated": summary.truncated, "secure": summary.secure]
            }
            result.append(ModalBlocker(info: info, element: element, parent: parent, frame: frame, parentFrame: parentFrame, scope: scope, isProtected: isProtected,
                                       buttons: summary.buttons, closeButton: close))
        }
        // Candidates first: whether a System Settings sheet is part of a file chooser depends on the
        // other sheets (a chooser's Go to Folder sheet can be listed before the chooser).
        var candidates: [(element: AXUIElement, parent: AXUIElement?, sheet: Bool, modal: Bool)] = []
        for window in axWindows(pid) {
            guard Date() < deadline else { break }
            let role = blockerText(window, kAXRoleAttribute)
            // AXFocusedWindow returns the sheet itself while one is attached.
            if role == kAXSheetRole { candidates.append((window, blockerElement(blockerRead(window, kAXParentAttribute)), true, false)); continue }
            let subrole = blockerText(window, kAXSubroleAttribute)
            if blockerRead(window, "AXModal") as? Bool == true { candidates.append((window, nil, false, true)) }
            else if [kAXDialogSubrole, kAXSystemDialogSubrole].contains(subrole),
                    blockerRead(window, kAXDefaultButtonAttribute) != nil || blockerRead(window, kAXCancelButtonAttribute) != nil {
                candidates.append((window, nil, false, false))
            }
            for child in blockerRead(window, kAXChildrenAttribute) as? [AXUIElement] ?? [] where blockerText(child, kAXRoleAttribute) == kAXSheetRole {
                candidates.append((child, window, true, false))
            }
        }
        let choosers = settings ? candidates.filter { $0.sheet && blockerFilePanel($0.element, pid: pid) }.map(\.element) : []
        for candidate in candidates {
            guard Date() < deadline else { break }
            add(candidate.element, parent: candidate.parent, sheet: candidate.sheet, modal: candidate.modal, choosers: choosers)
        }
        return result
    }

    /// Security/permission/Gatekeeper windows on screen, System Settings sheets, and other
    /// processes' modal dialogs that sit above the target's windows.
    func systemModalBlockers(target: NSRunningApplication?, deadline: Date) -> [ModalBlocker] {
        let windows = blockerScreenWindows()
        let targetPid = target?.processIdentifier
        // A protected target (for example an agent asking about SecurityAgent) is listed itself.
        let targetProtected = target.map { ProtectedSystemUI.protectedKind(bundleId: $0.bundleIdentifier ?? "", pid: $0.processIdentifier) != nil } ?? false
        let targetWindows = windows.filter { $0.pid == targetPid }
        var identities: [pid_t: (bundleId: String, name: String)] = [:]
        func who(_ pid: pid_t) -> (bundleId: String, name: String) {
            if let known = identities[pid] { return known }
            let found = ProtectedSystemUI.identity(pid); identities[pid] = found; return found
        }
        var axCache: [pid_t: [AXUIElement]] = [:]
        func axList(_ pid: pid_t) -> [AXUIElement] {
            if let cached = axCache[pid] { return cached }
            let root = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(root, 0.5)
            var list = blockerRead(root, kAXWindowsAttribute) as? [AXUIElement] ?? []
            if let focused = blockerElement(blockerRead(root, kAXFocusedWindowAttribute)), !list.contains(where: { CFEqual($0, focused) }) { list.append(focused) }
            axCache[pid] = list
            return list
        }
        func covers(_ window: BlockerScreenWindow) -> Bool {
            targetWindows.contains { $0.order > window.order && $0.bounds.intersects(window.bounds) }
        }
        func relation(_ window: BlockerScreenWindow, _ text: String) -> (blocks: Bool, reason: String) {
            guard let target = target else { return (false, "on_screen") }
            if window.pid == target.processIdentifier { return (true, "target_is_system_ui") }
            if covers(window) { return (true, "covers_target_window") }
            let name = target.localizedName ?? ""
            if name.count >= 3, text.localizedCaseInsensitiveContains(name) { return (true, "names_target") }
            if let bundle = target.bundleIdentifier, text.contains(bundle) { return (true, "names_target") }
            return (false, "on_screen")
        }
        func report(_ window: BlockerScreenWindow, element: AXUIElement?, kind: String, protected: Bool, scope: String, parent: AXUIElement? = nil) -> ModalBlocker {
            let identity = who(window.pid)
            let axTitle = element.map { blockerText($0, kAXTitleAttribute) } ?? ""
            let title = axTitle.isEmpty ? window.name : axTitle
            let summary = element.map { BlockerSummary($0, pid: window.pid, title: title, deadline: deadline) } ?? BlockerSummary()
            var texts = summary.texts
            var displayTitle = title
            if displayTitle.isEmpty, !texts.isEmpty { displayTitle = texts.removeFirst() }
            let message = String(texts.joined(separator: "\n").prefix(600))
            var resolvedKind = kind
            if identity.bundleId == "com.apple.UserNotificationCenter", ProtectedSystemUI.permissionWording(displayTitle + "\n" + message) { resolvedKind = "system_permission" }
            if identity.bundleId == ProtectedSystemUI.captureUI, element != nil,
               !ProtectedSystemUI.permissionWording(([displayTitle, message] + summary.buttons.map(\.title)).joined(separator: "\n")) {
                resolvedKind = ProtectedSystemUI.captureToolbarKind
            }
            // macOS's Automation prompt for the Scripts helper (AutomationPrompt.swift).
            let automation = protected && (displayTitle + message).contains(AutomationPrompt.helperName)
                ? AutomationPrompt.target(in: [displayTitle, message]) : nil
            var (blocks, reason) = relation(window, displayTitle + "\n" + message)
            if !protected, reason == "covers_target_window" { blocks = false; reason = "occludes_target_window" }
            var info: [String: Any] = [
                "kind": resolvedKind, "scope": scope, "ownerBundleId": identity.bundleId, "ownerPid": Int(window.pid),
                "ownerName": identity.name, "windowId": window.id, "title": String(displayTitle.prefix(200)), "message": message,
                "buttons": summary.buttons.map { $0.title }, "blocksTarget": blocks, "agentMayDismiss": !protected,
                "protected": protected, "reason": reason, "bounds": rectJSON(window.bounds), "layer": window.layer,
                "readable": element != nil, "hasSecureField": summary.secure, "textTruncated": summary.truncated,
            ]
            if protected, (displayTitle + message).contains(AutomationPrompt.helperName) {
                info["automationPrompt"] = ["helper": AutomationPrompt.helperName, "target": automation.map { $0 as Any } ?? NSNull()] as [String: Any]
            }
            if let element = element {
                info["role"] = blockerText(element, kAXRoleAttribute); info["subrole"] = blockerText(element, kAXSubroleAttribute)
                if let button = blockerElement(blockerRead(element, kAXDefaultButtonAttribute)) { info["defaultButton"] = String(blockerText(button, kAXTitleAttribute).prefix(80)) }
                if let button = blockerElement(blockerRead(element, kAXCancelButtonAttribute)) { info["cancelButton"] = String(blockerText(button, kAXTitleAttribute).prefix(80)) }
            }
            return ModalBlocker(info: info, element: element, parent: parent, frame: window.bounds, parentFrame: parent.flatMap(blockerFrame), scope: scope, isProtected: protected, buttons: summary.buttons)
        }
        var result: [ModalBlocker] = []
        var settingsChecked = Set<pid_t>()
        var othersChecked = Set<pid_t>()
        for window in windows where window.alpha > 0.01 && window.bounds.width >= 40 && window.bounds.height >= 40 && window.pid != getpid() && (window.pid != targetPid || targetProtected) {
            guard Date() < deadline else { break }
            let identity = who(window.pid)
            if let kind = ProtectedSystemUI.protectedKind(bundleId: identity.bundleId, pid: window.pid) {
                let element = axList(window.pid).first { blockerFrame($0).map { blockerSameFrame($0, window.bounds) } ?? false }
                result.append(report(window, element: element, kind: kind, protected: true, scope: "system"))
            } else if ProtectedSystemUI.isSettings(identity.bundleId) {
                // System Settings sheets are permission decisions (for example Quit & Reopen).
                guard settingsChecked.insert(window.pid).inserted else { continue }
                let settingsWindows = windows.filter { $0.pid == window.pid }
                var sheets: [(AXUIElement, AXUIElement?)] = []
                for candidate in axList(window.pid) {
                    if blockerText(candidate, kAXRoleAttribute) == kAXSheetRole { sheets.append((candidate, blockerElement(blockerRead(candidate, kAXParentAttribute)))); continue }
                    for child in blockerRead(candidate, kAXChildrenAttribute) as? [AXUIElement] ?? [] where blockerText(child, kAXRoleAttribute) == kAXSheetRole {
                        sheets.append((child, candidate))
                    }
                }
                var seen: [AXUIElement] = []
                // A file chooser and its attached sheets are no permission decision (as for the target).
                let choosers = sheets.map(\.0).filter { blockerFilePanel($0, pid: window.pid) }
                for (sheet, parent) in sheets where !seen.contains(where: { CFEqual($0, sheet) }) {
                    seen.append(sheet)
                    guard !blockerPartOfFileChooser(sheet, parent: parent, choosers: choosers, pid: window.pid) else { continue }
                    guard let frame = blockerFrame(sheet) else { continue }
                    let row = settingsWindows.first { blockerSameFrame($0.bounds, frame) }
                        ?? BlockerScreenWindow(id: 0, pid: window.pid, layer: 0, bounds: frame, name: "", alpha: 1, order: window.order)
                    result.append(report(row, element: sheet, kind: "system_permission", protected: true, scope: "system", parent: parent))
                }
            } else if target != nil, (0...8).contains(window.layer), covers(window), othersChecked.contains(window.pid) || othersChecked.count < 4 {
                // Layers 0-8: normal, floating and modal-panel windows of other apps above the target.
                othersChecked.insert(window.pid)
                guard let element = axList(window.pid).first(where: { blockerFrame($0).map { blockerSameFrame($0, window.bounds) } ?? false }) else { continue }
                let subrole = blockerText(element, kAXSubroleAttribute)
                guard blockerRead(element, "AXModal") as? Bool == true || [kAXDialogSubrole, kAXSystemDialogSubrole].contains(subrole) else { continue }
                // System-attached overlays (sharing indicator, Siri orb dialog) are no one's modal.
                guard !isSharingIndicator(element) else { continue }
                result.append(report(window, element: element, kind: "other_process_modal", protected: false, scope: "visual"))
            }
        }
        return result
    }

    /// The complete report for a target (or only system UI without one). With an observation's
    /// targets, each blocker lists the element IDs of its buttons in that observation.
    func blockerList(target: NSRunningApplication?, targets: [String: Target]? = nil, register: ((AXUIElement) -> String?)? = nil) -> [[String: Any]] {
        let deadline = Date().addingTimeInterval(4)
        var blockers: [ModalBlocker] = []
        if let target = target, ProtectedSystemUI.protectedKind(bundleId: target.bundleIdentifier ?? "", pid: target.processIdentifier) == nil {
            blockers += appModalBlockers(target.processIdentifier, detailed: true, deadline: deadline)
        }
        blockers += systemModalBlockers(target: target, deadline: deadline)
        return blockers.map { blocker in
            var info = blocker.info
            if let targets = targets {
                // Only the observed app's own, unprotected blockers may add their buttons to its observation.
                let own = target.map { (info["ownerPid"] as? Int) == Int($0.processIdentifier) } ?? false
                let add = own && !blocker.isProtected ? register : nil
                func id(_ element: AXUIElement) -> String? { targets.first { CFEqual($0.value.element, element) }?.key ?? add?(element) }
                info["buttonElementIds"] = blocker.buttons.compactMap { id($0.element) }
                if let close = blocker.closeButton, let closeId = id(close) { info["closeButtonElementId"] = closeId }
            }
            return info
        }
    }

    /// Native method `blockers`: read-only, never raises or focuses anything.
    func blockers(_ input: [String: Any]) throws -> [String: Any] {
        try requireAX()
        var target: NSRunningApplication?
        if let identity = input["app"] as? String, !identity.isEmpty { target = try resolve(identity, allowProtected: true) }
        let observed = target.map { ProtectedSystemUI.protectedKind(bundleId: $0.bundleIdentifier ?? "", pid: $0.processIdentifier) == nil } ?? false
        if observed, let app = target {
            try feedback.begin(app: app.localizedName ?? "App", operation: "checking blockers", session: sessionID, pid: app.processIdentifier)
        }
        defer { if observed { feedback.finish() } }
        let list = blockerList(target: target)
        var report: [String: Any] = ["target": target.map(appJSON) ?? NSNull(), "blockers": list, "blocked": list.contains { $0["blocksTarget"] as? Bool == true },
            "checkedAt": ISO8601DateFormatter().string(from: Date()), "windowNamesReadable": CGPreflightScreenCaptureAccess()]
        // Never blocking: windows that appeared after the last action or imitate system dialogs (Distractions.swift).
        if observed, let app = target { report["distractions"] = distractions(pid: app.processIdentifier, axWindows: true) }
        return report
    }

    /// `includeBlockers` on an observation: the same report, with the observation's button IDs.
    func withBlockers(_ input: [String: Any], _ result: [String: Any]) -> [String: Any] {
        guard input["includeBlockers"] as? Bool == true, let id = result["observationId"] as? String,
              let snapshot = snapshots[id], let app = runningApplication(snapshot.pid) else { return result }
        var output = result
        // A blocker's buttons the bounded read did not reach join the observation, so every button
        // has an ID: an open panel's file browser used up the read before its Cancel (blockers,
        // smoke-1 on 6f91869; docs/features/blockers.md).
        var added: [String: Target] = [:]
        let pid = snapshot.pid
        output["blockers"] = blockerList(target: app, targets: snapshot.targets) { element in
            // A remote view of security UI inside the app's own sheet keeps no ID (review of d59fbd7).
            var owner: pid_t = 0
            if AXUIElementGetPid(element, &owner) == .success, owner != pid,
               ProtectedSystemUI.protectedKind(bundleId: ProtectedSystemUI.identity(owner).bundleId, pid: owner) != nil { return nil }
            let key: String
            if let existing = self.stableIDs[pid]?.first(where: { CFEqual($0.0, element) }) { key = existing.1 }
            else {
                key = String(self.nextElementID)
                self.nextElementID += 1
                self.stableIDs[pid, default: []].append((element, key))
            }
            added[key] = Target(element: element, role: textAttribute(element, kAXRoleAttribute), title: textAttribute(element, kAXTitleAttribute), value: "", frame: frame(element))
            return key
        }
        if !added.isEmpty {
            snapshots[id] = Snapshot(id: snapshot.id, pid: snapshot.pid, bundle: snapshot.bundle, created: snapshot.created,
                                     targets: snapshot.targets.merging(added) { current, _ in current }, windows: snapshot.windows,
                                     interventionToken: snapshot.interventionToken, carried: snapshot.carried, image: snapshot.image)
        }
        return output
    }

    func refuseProtectedTarget(_ pid: pid_t, bundleId: String? = nil) throws {
        let identity = ProtectedSystemUI.identity(pid)
        let bundle = bundleId.flatMap { $0.isEmpty ? nil : $0 } ?? identity.bundleId
        guard let kind = ProtectedSystemUI.protectedKind(bundleId: bundle, pid: pid) else { return }
        if bundle == ProtectedSystemUI.captureUI, ProtectedSystemUI.captureToolbar(pid: pid) {
            throw Failure(code: "security_dialog_protected", message: "\(identity.name) (\(bundle)) \(ProtectedSystemUI.captureToolbarMessage)",
                details: ["owner": ["pid": Int(pid), "bundleId": bundle, "name": identity.name], "kind": ProtectedSystemUI.captureToolbarKind])
        }
        throw Failure(code: "security_dialog_protected",
            message: "\(identity.name) (\(bundle)) presents security, permission or Gatekeeper UI (\(kind)). macOS Computer Use never observes, captures, activates or sends input to it. Nothing was sent; ask the user to answer it. macos_observe with includeBlockers reports its text and buttons.",
            details: ["owner": ["pid": Int(pid), "bundleId": bundle, "name": identity.name], "kind": kind])
    }

    /// The protected window under a pointer location, if it sits above the target's window there
    /// (or the target has no on-screen window at that point).
    func protectedWindow(at point: CGPoint, above pid: pid_t) -> (window: BlockerScreenWindow, kind: String, bundleId: String, name: String)? {
        for window in blockerScreenWindows() where window.alpha > 0.01 && window.bounds.contains(point) {
            if window.pid == pid { return nil }
            let identity = ProtectedSystemUI.identity(window.pid)
            if let kind = ProtectedSystemUI.protectedKind(bundleId: identity.bundleId, pid: window.pid) { return (window, kind, identity.bundleId, identity.name) }
        }
        return nil
    }

    /// The app window that receives pointer input at a point: the frontmost on-screen window
    /// containing it (a sheet or alert above its parent), else the first containing window.
    /// `windows` are rows from windowInfo(pid).
    func modalAwareWindow(containing point: CGPoint, in windows: [[String: Any]]) -> [String: Any]? {
        let containing = windows.filter { row in
            guard let bounds = row["bounds"] as? [String: Any], let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { return false }
            return rect.contains(point)
        }
        guard containing.count > 1 else { return containing.first }
        let order = blockerScreenWindows().map { $0.id }
        return containing.min { a, b in
            (order.firstIndex(of: a["windowId"] as? Int ?? -1) ?? Int.max) < (order.firstIndex(of: b["windowId"] as? Int ?? -1) ?? Int.max)
        }
    }

    fileprivate func blockerAncestors(_ element: AXUIElement) -> [AXUIElement] {
        var chain = [element]
        var current = element
        while chain.count < 64, let parent = blockerElement(blockerRead(current, kAXParentAttribute)) {
            chain.append(parent); current = parent
        }
        return chain
    }

    /// Called by `act` before anything is dispatched. Refuses protected targets and pointer input
    /// over protected windows (`security_dialog_protected`), and input into a window blocked by an
    /// app-modal window or a sheet (`blocked_by_modal`). Actions on the blocker itself proceed.
    func enforceBlockers(_ state: Snapshot, _ input: [String: Any], operation: String) throws {
        try refuseProtectedTarget(state.pid, bundleId: state.bundle)
        var elements: [AXUIElement] = []
        var points: [CGPoint] = []
        var pointer: [CGPoint] = []
        let element = input["elementId"] != nil ? try target(input, state) : nil
        func center(_ element: AXUIElement) -> CGPoint? { frame(element).map { CGPoint(x: $0.midX, y: $0.midY) } }
        func coordinate(_ prefix: String) -> CGPoint? {
            guard let x = input[prefix + "x"] as? Double, let y = input[prefix + "y"] as? Double, x.isFinite, y.isFinite else { return nil }
            return CGPoint(x: x, y: y)
        }
        switch operation {
        case "click":
            let special = (input["button"] as? String ?? "left") != "left" || (input["count"] as? Int ?? 1) != 1 || input["key"] != nil || (input["durationMs"] as? Double ?? 0) > 0
            if let element = element {
                elements.append(element)
                if special || !actions(element).contains(kAXPressAction), let point = center(element) { pointer.append(point) }
            } else if let point = coordinate("") { points.append(point); pointer.append(point) }
        case "secondary_action", "set_value", "select_text":
            if let element = element { elements.append(element) }
        case "scroll", "move", "context_menu":
            if let element = element { elements.append(element); if let point = center(element) { pointer.append(point) } }
            else if let point = coordinate("") { points.append(point); pointer.append(point) }
        case "drag":
            for point in [coordinate(""), coordinate("to_")].compactMap({ $0 }) + rawDragPoints(input) { points.append(point); pointer.append(point) }
        case "scroll_to":
            // Accessibility scrolling (no pointer events); its element arrives as targetElementId.
            var lookup = input
            lookup["elementId"] = input["targetElementId"]
            if lookup["elementId"] != nil { elements.append(try target(lookup, state)) }
        case "menu_invoke":
            // A menu command is outside every window: an app-modal session blocks it, a sheet does not.
            if let menu = blockerElement(blockerRead(AXUIElementCreateApplication(state.pid), kAXMenuBarAttribute)) { elements.append(menu) }
        case "type_text", "press_key", "paste":
            let root = AXUIElementCreateApplication(state.pid)
            if let focused = blockerElement(blockerRead(root, kAXFocusedUIElementAttribute)) ?? blockerElement(blockerRead(root, kAXFocusedWindowAttribute)) { elements.append(focused) }
        default: break
        }
        for point in pointer {
            if let hit = protectedWindow(at: point, above: state.pid) {
                if hit.bundleId == ProtectedSystemUI.captureUI, ProtectedSystemUI.captureToolbar(pid: hit.window.pid, bounds: hit.window.bounds) {
                    throw Failure(code: "security_dialog_protected",
                        message: "The point (\(Int(point.x)), \(Int(point.y))) lies in a window that \(ProtectedSystemUI.captureToolbarMessage)",
                        details: ["owner": ["pid": Int(hit.window.pid), "bundleId": hit.bundleId, "name": hit.name], "kind": ProtectedSystemUI.captureToolbarKind, "windowId": hit.window.id, "bounds": rectJSON(hit.window.bounds)])
                }
                throw Failure(code: "security_dialog_protected",
                    message: "The point (\(Int(point.x)), \(Int(point.y))) lies in a \(hit.kind) window of \(hit.name) (\(hit.bundleId)) above the target. Nothing was sent; ask the user to answer that dialog.",
                    details: ["owner": ["pid": Int(hit.window.pid), "bundleId": hit.bundleId, "name": hit.name], "kind": hit.kind, "windowId": hit.window.id, "bounds": rectJSON(hit.window.bounds)])
            }
        }
        let found = appModalBlockers(state.pid, detailed: false, deadline: Date().addingTimeInterval(1.5))
        guard found.contains(where: { $0.scope != "none" }) else { return }
        let appModal = found.filter { $0.scope == "app" }
        var blocking: [AXUIElement] = []
        var protectedHit = false
        func note(_ blocker: ModalBlocker) { if let element = blocker.element, !blocking.contains(where: { CFEqual($0, element) }) { blocking.append(element) } }
        for element in elements {
            let chain = blockerAncestors(element)
            func inside(_ blocker: ModalBlocker) -> Bool { blocker.element.map { item in chain.contains { CFEqual($0, item) } } ?? false }
            if found.contains(where: { $0.isProtected && inside($0) }) { protectedHit = true }
            if !appModal.isEmpty, !appModal.contains(where: inside) { appModal.forEach(note) }
            for blocker in found where blocker.scope == "window" {
                if let parent = blocker.parent, chain.contains(where: { CFEqual($0, parent) }), !inside(blocker) { note(blocker) }
            }
        }
        for point in points {
            func inside(_ blocker: ModalBlocker) -> Bool { blocker.frame?.contains(point) ?? false }
            if found.contains(where: { $0.isProtected && inside($0) }) { protectedHit = true }
            if !appModal.isEmpty, !appModal.contains(where: inside) { appModal.forEach(note) }
            for blocker in found where blocker.scope == "window" {
                if blocker.parentFrame?.contains(point) == true, !inside(blocker) { note(blocker) }
            }
        }
        if protectedHit {
            let identity = ProtectedSystemUI.identity(state.pid)
            throw Failure(code: "security_dialog_protected",
                message: "The target is a System Settings sheet, which asks for a permission decision. Nothing was sent; ask the user to answer it.",
                details: ["owner": ["pid": Int(state.pid), "bundleId": identity.bundleId, "name": identity.name], "kind": "system_permission"])
        }
        guard !blocking.isEmpty else { return }
        let detailed = appModalBlockers(state.pid, detailed: true, deadline: Date().addingTimeInterval(3))
        let reports = detailed.filter { item in item.element.map { element in blocking.contains { CFEqual($0, element) } } ?? false }.map { $0.info }
        let names = reports.map { report -> String in
            let title = (report["title"] as? String).flatMap { $0.isEmpty ? nil : "\"\($0)\"" } ?? "(untitled)"
            let buttons = (report["buttons"] as? [String] ?? []).joined(separator: ", ")
            return "\(report["kind"] as? String ?? "modal") \(title)\(buttons.isEmpty ? "" : " (buttons: \(buttons))")"
        }
        let app = runningApplication(state.pid).map(appJSON) ?? ["pid": Int(state.pid), "bundleId": state.bundle]
        // A dialog with no way out among its buttons (Anaconda Navigator's sign-in prompt, MacArena
        // c377a2d0: Connect to a Repository, Sign In, Sign Up; docs/features/tool-loop.md, 11u).
        let closed = reports.filter { report in
            report["cancelButton"] == nil && !(report["buttons"] as? [String] ?? []).contains(where: Worker.dismisses)
        }
        var way = closed.isEmpty ? "" : closed.contains(where: { $0["closeButton"] as? Bool == true })
            ? " None of its buttons cancels or closes it: Escape (macos_press_key \"escape\") dismisses most dialogs, and so does its window's close button (closeButtonElementId in macos_observe includeBlockers)."
            : " None of its buttons cancels or closes it: Escape (macos_press_key \"escape\" with this observationId, which this refusal left valid) dismisses most dialogs."
        // Qt reports few changes (round 3, Anaconda: Escape closed the sign-in dialog while its result
        // said no visible change): name the dialog's window to look at instead.
        if let window = reports.first?["windowId"] as? Int, window > 0 {
            way += " macos_screenshot {windowId: \(window)} shows it\(QtApps.isQt(state.pid) ? "; Qt apps report few changes, so look there after Escape before trying again" : "")."
        }
        throw Failure(code: "blocked_by_modal",
            message: "The target is blocked by \(names.isEmpty ? "a modal window" : names.joined(separator: "; ")). Nothing was sent. Act on the blocker's own controls (error.details.blockers, macos_blockers or macos_observe includeBlockers), or ask the user.\(way)",
            details: ["blockers": reports, "target": app], sentNothing: true)
    }
    /// A button label that cancels or closes a dialog ("Cancel", "Not Now", "Close Sheet").
    static func dismisses(_ title: String) -> Bool {
        let label = title.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: " .…!"))
        let words = ["cancel", "close", "not now", "skip", "later", "maybe later", "remind me later", "no thanks", "no, thanks",
                     "dismiss", "done", "ok", "got it", "don't allow", "don’t allow", "quit", "exit", "×", "x"]
        return words.contains { label == $0 || label.hasPrefix($0 + " ") }
    }
}
