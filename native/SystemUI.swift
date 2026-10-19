import AppKit
import ApplicationServices
import Foundation

// System UI targets: status items (menu extras), Notification Center banners, Dock items and the
// background-app inventory. Failure modes are listed in docs/features/system-ui.md.
//
// Only public Accessibility calls are used. Attribute strings come from AXAttributeConstants.h
// (kAXExtrasMenuBarAttribute, kAXIsApplicationRunningAttribute, kAXURLAttribute) except
// "AXStatusLabel", which the Dock lists in AXAttributeNames for its items (observed on macOS 27.0.1);
// it is read only and its absence is tolerated.

/// Thread-safe AX reads used by the concurrent owner scan. Unlike the worker's `attribute`, these do
/// not feed paired-observation change tracking, which is main-thread state.
enum SysAX {
    static func value(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
        var result: CFTypeRef?
        return AXUIElementCopyAttributeValue(element, name as CFString, &result) == .success ? result : nil
    }
    static func text(_ element: AXUIElement, _ name: String, limit: Int = 500) -> String {
        guard let value = value(element, name) else { return "" }
        if let value = value as? String { return String(value.prefix(limit)) }
        if let value = value as? NSNumber { return value.stringValue }
        if CFGetTypeID(value) == CFURLGetTypeID() { return String((value as! URL).absoluteString.prefix(limit)) }
        return ""
    }
    static func bool(_ element: AXUIElement, _ name: String) -> Bool? { (value(element, name) as? NSNumber)?.boolValue }
    static func children(_ element: AXUIElement) -> [AXUIElement] { value(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] }
    static func role(_ element: AXUIElement) -> String { text(element, kAXRoleAttribute) }
    static func actions(_ element: AXUIElement) -> [String] {
        var names: CFArray?
        guard AXUIElementCopyActionNames(element, &names) == .success else { return [] }
        // Custom actions arrive as "Name:Remove from Menu Bar\nTarget:0x0\nSelector:(null)".
        return (names as? [String] ?? []).map { name in
            guard name.hasPrefix("Name:") else { return name }
            return String(name.dropFirst(5).split(separator: "\n").first ?? "")
        }
    }
    static func rawActions(_ element: AXUIElement) -> [String] {
        var names: CFArray?
        return AXUIElementCopyActionNames(element, &names) == .success ? names as? [String] ?? [] : []
    }
    static func frame(_ element: AXUIElement) -> CGRect? {
        guard let position = value(element, kAXPositionAttribute), let size = value(element, kAXSizeAttribute),
              CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
        var point = CGPoint.zero
        var dimensions = CGSize.zero
        guard AXValueGetValue(unsafeBitCast(position, to: AXValue.self), .cgPoint, &point),
              AXValueGetValue(unsafeBitCast(size, to: AXValue.self), .cgSize, &dimensions),
              [point.x, point.y, dimensions.width, dimensions.height].allSatisfy(\.isFinite) else { return nil }
        return CGRect(origin: point, size: dimensions)
    }
}

enum SystemUI {
    /// Processes that draw system UI. MenuBarAgent hosts the system menu extras on macOS 27.
    static let systemBundles: Set<String> = ["com.apple.controlcenter", "com.apple.systemuiserver", "com.apple.notificationcenterui", "com.apple.dock", "com.apple.WindowManager", "com.apple.Spotlight", "com.apple.MenuBarAgent", "com.apple.TextInputMenuAgent"]
    static let listLifetime: TimeInterval = 60

    struct ExtraRef {
        let element: AXUIElement
        let pid: pid_t
        let bundle: String
        let launchDate: Date?
        let role: String
        let title: String
        let description: String
        let identifier: String
        let actions: [String]
        let isSelf: Bool
    }
    struct ExtraList {
        let id: String
        let session: String
        let created: Date
        let items: [String: ExtraRef]
    }
    /// Menu-extra lists by ID. Every access is on the main thread (worker requests run there).
    static var lists: [String: ExtraList] = [:]
    /// Stop, Pause, a stopped owner and turn end invalidate a session's lists like its observations.
    static func forget(session: String, pid: pid_t? = nil) {
        lists = lists.filter { $0.value.session != session || (pid != nil && !$0.value.items.values.contains { $0.pid == pid }) }
    }

    static func kind(_ app: NSRunningApplication) -> String? {
        if systemBundles.contains(app.bundleIdentifier ?? "") { return "system_ui" }
        switch app.activationPolicy {
        case .regular: return "regular"
        case .accessory: return "accessory"
        default: return nil
        }
    }
    static func policyName(_ policy: NSApplication.ActivationPolicy) -> String {
        switch policy {
        case .regular: return "regular"
        case .accessory: return "accessory"
        case .prohibited: return "prohibited"
        @unknown default: return "unknown"
        }
    }
    static func activeDisplays() -> [CGDirectDisplayID] {
        var count: UInt32 = 0
        guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return [] }
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
        guard CGGetActiveDisplayList(count, &ids, &count) == .success else { return [] }
        return Array(ids.prefix(Int(count)))
    }
    static func displaysJSON() -> [[String: Any]] {
        activeDisplays().map { ["displayId": Int($0), "bounds": rectJSON(CGDisplayBounds($0)), "isMain": CGDisplayIsMain($0) != 0] }
    }
    /// The display containing the rect's center, in the global top-left coordinates AX uses.
    static func display(for rect: CGRect?) -> [String: Any]? {
        guard let rect = rect, rect.width > 0, rect.height > 0 else { return nil }
        var id: CGDirectDisplayID = 0
        var count: UInt32 = 0
        guard CGGetDisplaysWithPoint(CGPoint(x: rect.midX, y: rect.midY), 1, &id, &count) == .success, count > 0 else { return nil }
        return ["displayId": Int(id), "isMain": CGDisplayIsMain(id) != 0]
    }
    static func displayValue(_ rect: CGRect?) -> Any {
        if let display = display(for: rect) { return display }
        return NSNull()
    }
    static func onScreen(_ rect: CGRect?) -> Bool {
        guard let rect = rect, rect.width > 1, rect.height > 1 else { return false }
        return display(for: rect) != nil
    }
    static func frontmostJSON() -> [String: Any] {
        guard let app = NSWorkspace.shared.frontmostApplication else { return ["pid": 0] }
        return ["pid": Int(app.processIdentifier), "bundleId": app.bundleIdentifier ?? "", "name": app.localizedName ?? ""]
    }
    /// Spin the main run loop (taps, feedback UI and timers keep running) until `done` or timeout.
    static func wait(_ seconds: TimeInterval, check: () throws -> Void, until done: () -> Bool) throws -> Bool {
        let deadline = Date().addingTimeInterval(seconds)
        while Date() < deadline {
            if done() { return true }
            try check()
            RunLoop.current.run(until: min(deadline, Date().addingTimeInterval(0.02)))
        }
        return done()
    }
    static func wait(_ seconds: TimeInterval, until done: () -> Bool) -> Bool {
        (try? wait(seconds, check: {}, until: done)) ?? done()
    }

    // MARK: Menus

    static func menuChild(_ element: AXUIElement) -> AXUIElement? {
        SysAX.children(element).first { SysAX.role($0) == kAXMenuRole }
    }
    /// The open menu of a status item: its own AXMenu child once on screen, otherwise an on-screen
    /// AXMenu child of the owner app (menus shown with popUpMenu are not attached to the item).
    static func openMenu(of item: AXUIElement, pid: pid_t) -> AXUIElement? {
        if let menu = menuChild(item), onScreen(SysAX.frame(menu)) { return menu }
        let root = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(root, 0.5)
        return SysAX.children(root).first { SysAX.role($0) == kAXMenuRole && onScreen(SysAX.frame($0)) }
    }
    static func menuItems(_ menu: AXUIElement) -> [AXUIElement] {
        SysAX.children(menu).filter { SysAX.role($0) == kAXMenuItemRole }
    }
    /// Bounded menu rows. Reading a closed attached menu runs the owner's menu-update code.
    static func menuRows(_ menu: AXUIElement, depth: Int = 0, budget: inout Int, deadline: Date, truncated: inout Bool) -> [[String: Any]] {
        var rows: [[String: Any]] = []
        for item in menuItems(menu) {
            guard budget > 0, Date() < deadline else { truncated = true; break }
            budget -= 1
            let title = SysAX.text(item, kAXTitleAttribute, limit: 300)
            let children = SysAX.children(item)
            let submenu = children.first { SysAX.role($0) == kAXMenuRole }
            let texts = children.filter { SysAX.role($0) == kAXStaticTextRole }.prefix(4).map { SysAX.text($0, kAXValueAttribute, limit: 200) }.filter { !$0.isEmpty }
            var row: [String: Any] = ["title": title, "enabled": SysAX.bool(item, kAXEnabledAttribute) ?? true]
            if title.isEmpty && submenu == nil && texts.isEmpty && children.isEmpty { row["separator"] = true }
            let identifier = SysAX.text(item, kAXIdentifierAttribute, limit: 200)
            if !identifier.isEmpty { row["identifier"] = identifier }
            let mark = SysAX.text(item, kAXMenuItemMarkCharAttribute, limit: 4)
            if !mark.isEmpty { row["markChar"] = mark }
            let key = SysAX.text(item, kAXMenuItemCmdCharAttribute, limit: 4)
            if !key.isEmpty { row["shortcut"] = ["key": key, "modifiers": (SysAX.value(item, kAXMenuItemCmdModifiersAttribute) as? NSNumber)?.intValue ?? 0] }
            if !texts.isEmpty { row["texts"] = Array(texts) }
            if let submenu = submenu {
                if depth < 3 { row["submenu"] = menuRows(submenu, depth: depth + 1, budget: &budget, deadline: deadline, truncated: &truncated) }
                else { row["submenu"] = []; truncated = true }
            }
            rows.append(row)
        }
        return rows
    }
    /// Resolve a title path to one enabled leaf item; refuse ambiguous, missing or disabled items.
    static func resolve(_ path: [String], in menu: AXUIElement) throws -> AXUIElement {
        var current = menu
        for (index, title) in path.enumerated() {
            let items = menuItems(current)
            let matches = items.filter { SysAX.text($0, kAXTitleAttribute, limit: 10_000) == title }
            guard matches.count == 1, let item = matches.first else {
                let available = items.map { SysAX.text($0, kAXTitleAttribute, limit: 60) }.filter { !$0.isEmpty }.prefix(30)
                if matches.isEmpty { try fail("menu_item_not_found", "No menu item titled \(String(reflecting: title)) at level \(index + 1). Available: \(available.joined(separator: " | "))") }
                try fail("ambiguous_menu_item", "\(matches.count) menu items are titled \(String(reflecting: title)) at level \(index + 1); nothing was pressed")
            }
            guard SysAX.bool(item, kAXEnabledAttribute) != false else { try fail("menu_item_disabled", "Menu item \(String(reflecting: title)) is disabled; nothing was pressed") }
            let submenu = menuChild(item)
            if index == path.count - 1 {
                guard submenu == nil else { try fail("menu_item_has_submenu", "\(String(reflecting: title)) opens a submenu; add the submenu item's title to the path") }
                return item
            }
            guard let next = submenu else { try fail("menu_item_not_found", "\(String(reflecting: title)) has no submenu, so the rest of the path cannot be resolved") }
            current = next
        }
        try fail("invalid_input", "path must name at least one menu item")
    }
    static func postEscape(_ pid: pid_t) {
        for down in [true, false] {
            guard let event = CGEvent(keyboardEventSource: nil, virtualKey: 53, keyDown: down) else { continue }
            event.flags = []
            event.postToPid(pid)
        }
    }
    /// Whether the owner answered and which menu (if any) is open. An owner whose main thread is busy
    /// (for example still preparing the menu) does not answer, so "no menu" cannot be concluded.
    static func menuState(of item: AXUIElement, pid: pid_t) -> (menu: AXUIElement?, responsive: Bool) {
        AXUIElementSetMessagingTimeout(item, 0.25)
        var raw: CFTypeRef?
        let code = AXUIElementCopyAttributeValue(item, kAXChildrenAttribute as CFString, &raw)
        if code == .cannotComplete { return (nil, false) }
        if let menu = (raw as? [AXUIElement] ?? []).first(where: { SysAX.role($0) == kAXMenuRole }), onScreen(SysAX.frame(menu)) { return (menu, true) }
        let root = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(root, 0.25)
        raw = nil
        let rootCode = AXUIElementCopyAttributeValue(root, kAXChildrenAttribute as CFString, &raw)
        if rootCode == .cannotComplete { return (nil, false) }
        return ((raw as? [AXUIElement] ?? []).first { SysAX.role($0) == kAXMenuRole && onScreen(SysAX.frame($0)) }, true)
    }
    /// Close any open menu of the item: AXCancel first, then Escape posted to the owner PID only.
    /// AppKit commits a pending selection when tracking ends (verified on the fixture). With
    /// `settle`, a press may still be opening a menu, so success needs the owner to answer with no
    /// open menu for 250 ms; a menu that appears late is closed too.
    static func close(item: AXUIElement, pid: pid_t, settle: Bool) -> [String: Any] {
        let deadline = Date().addingTimeInterval(settle ? 3 : 1.5)
        var closedBy = "menu"
        var cancels = 0
        var escapes = 0
        var quietSince: Date?
        while Date() < deadline {
            let state = menuState(of: item, pid: pid)
            if let menu = state.menu {
                quietSince = nil
                if cancels < 2 { _ = AXUIElementPerformAction(menu, kAXCancelAction as CFString); cancels += 1; closedBy = "AXCancel" }
                else if escapes < 2 { postEscape(pid); escapes += 1; closedBy = "escape" }
                RunLoop.current.run(until: Date().addingTimeInterval(0.15))
                continue
            }
            if state.responsive {
                let since = quietSince ?? Date()
                quietSince = since
                if !settle || Date().timeIntervalSince(since) >= 0.25 { return ["closed": true, "closedBy": closedBy] }
            } else { quietSince = nil }
            RunLoop.current.run(until: Date().addingTimeInterval(0.05))
        }
        let state = menuState(of: item, pid: pid)
        return ["closed": state.menu == nil && state.responsive, "closedBy": closedBy, "ownerResponsive": state.responsive]
    }

    // MARK: Enumeration

    struct Scanned {
        let element: AXUIElement
        let json: [String: Any]
        let ref: ExtraRef
    }
    /// Collect AXMenuBarItem descendants of one owner's AXExtrasMenuBar (bounded).
    static func scan(_ app: NSRunningApplication, includeMenus: Bool, deadline: Date) -> (items: [Scanned], error: String?, truncated: Bool) {
        let pid = app.processIdentifier
        let root = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(root, 0.25)
        var raw: CFTypeRef?
        let code = AXUIElementCopyAttributeValue(root, kAXExtrasMenuBarAttribute as CFString, &raw)
        guard code == .success, let value = raw, CFGetTypeID(value) == AXUIElementGetTypeID() else {
            if [.noValue, .attributeUnsupported, .notImplemented].contains(code) { return ([], nil, false) }
            return ([], code == .cannotComplete ? "timeout" : "ax_error_\(code.rawValue)", false)
        }
        let bar = unsafeBitCast(value, to: AXUIElement.self)
        AXUIElementSetMessagingTimeout(bar, 0.25)
        var found: [AXUIElement] = []
        var budget = 64
        var truncated = false
        func visit(_ element: AXUIElement, _ depth: Int) {
            for child in SysAX.children(element) {
                guard budget > 0, Date() < deadline else { truncated = true; return }
                budget -= 1
                AXUIElementSetMessagingTimeout(child, 0.25)
                if SysAX.role(child) == kAXMenuBarItemRole { found.append(child) }
                else if depth < 3 { visit(child, depth + 1) }
            }
        }
        visit(bar, 0)
        let owner: [String: Any] = ["pid": Int(pid), "bundleId": app.bundleIdentifier ?? "", "name": app.localizedName ?? "", "kind": kind(app) ?? policyName(app.activationPolicy)]
        let items: [Scanned] = found.map { element in
            let title = SysAX.text(element, kAXTitleAttribute)
            let description = SysAX.text(element, kAXDescriptionAttribute)
            let identifier = SysAX.text(element, kAXIdentifierAttribute)
            let role = SysAX.role(element)
            let frame = SysAX.frame(element)
            let actions = SysAX.actions(element)
            let menu = menuChild(element)
            var row: [String: Any] = ["owner": owner, "role": role, "subrole": SysAX.text(element, kAXSubroleAttribute), "title": title, "description": description, "help": SysAX.text(element, kAXHelpAttribute), "identifier": identifier, "value": SysAX.text(element, kAXValueAttribute, limit: 200), "enabled": SysAX.bool(element, kAXEnabledAttribute) ?? true, "actions": actions, "hasAttachedMenu": menu != nil, "visible": onScreen(frame), "display": displayValue(frame)]
            if let frame = frame { row["frame"] = rectJSON(frame) }
            if includeMenus, let menu = menu {
                var menuBudget = 300
                var menuTruncated = false
                row["attachedMenu"] = menuRows(menu, budget: &menuBudget, deadline: min(deadline, Date().addingTimeInterval(3)), truncated: &menuTruncated)
                row["attachedMenuTruncated"] = menuTruncated
            }
            let ref = ExtraRef(element: element, pid: pid, bundle: app.bundleIdentifier ?? "", launchDate: app.launchDate, role: role, title: title, description: description, identifier: identifier, actions: SysAX.rawActions(element), isSelf: false)
            return Scanned(element: element, json: row, ref: ref)
        }
        return (items, nil, truncated)
    }
}

extension Worker {
    func listAppsIncludingBackground() -> [String: Any] {
        let running = NSWorkspace.shared.runningApplications.filter { !$0.isTerminated }
        var result: [[String: Any]] = []
        for app in running {
            guard let kind = SystemUI.kind(app) else { continue }
            var row = appJSON(app)
            row["kind"] = kind
            row["activationPolicy"] = SystemUI.policyName(app.activationPolicy)
            result.append(row)
        }
        let paths = Set(running.compactMap { $0.bundleURL?.path })
        for url in installedApps() where !paths.contains(url.path) {
            let bundle = Bundle(url: url)
            let agent = (bundle?.object(forInfoDictionaryKey: "LSUIElement") as? Bool ?? false) || (bundle?.object(forInfoDictionaryKey: "LSUIElement") as? String == "1")
            result.append(["pid": 0, "bundleId": bundle?.bundleIdentifier ?? url.path, "name": bundle?.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? url.deletingPathExtension().lastPathComponent, "path": url.path, "isRunning": false, "isFrontmost": false, "kind": agent ? "accessory" : "regular"])
        }
        return ["apps": result]
    }

    func menuExtras(_ input: [String: Any]) throws -> [String: Any] {
        try requireAX()
        let operation = input["operation"] as? String ?? "list"
        switch operation {
        case "list": return try listMenuExtras(input)
        case "open", "select":
            // Opening the menu starts menu tracking, which takes the user's keyboard and pointer input:
            // the user's foreground policy decides. The attached_menu route presses without opening.
            var input = input
            // macOS Computer Use's own item is refused by actOnMenuExtra with a precise error; no policy check.
            let listed = (input["listId"] as? String).flatMap { SystemUI.lists[$0] }.flatMap { list in (input["itemId"] as? String).flatMap { list.items[$0] } }
            if listed?.isSelf == true { return try actOnMenuExtra(input, operation: operation) }
            if operation == "select", input["route"] == nil {
                // No route requested: when the policy would refuse opening the menu, choose the item
                // through the menu-free route instead of failing.
                do { try ForegroundPolicy.shared.authorizeForegroundInput("status-item menu \(operation)") }
                catch { input["route"] = "attached_menu" }
            }
            if (input["route"] as? String ?? "open_menu") == "open_menu" {
                try ForegroundPolicy.shared.authorizeForegroundInput("status-item menu \(operation)")
            }
            return try actOnMenuExtra(input, operation: operation)
        default: try fail("unknown_operation", "menu extras operation must be list, open or select")
        }
    }

    private func ownItem() -> SystemUI.Scanned? {
        guard let button = feedback.item.button, let window = button.window, feedback.item.isVisible else { return nil }
        let cocoa = window.convertToScreen(button.convert(button.bounds, to: nil))
        let top = NSScreen.screens.first?.frame.maxY ?? 0
        let frame = CGRect(x: cocoa.minX, y: top - cocoa.maxY, width: cocoa.width, height: cocoa.height)
        let app = NSRunningApplication.current
        let owner: [String: Any] = ["pid": Int(getpid()), "bundleId": app.bundleIdentifier ?? "", "name": app.localizedName ?? "macOS Computer Use Worker", "kind": "accessory"]
        let title = button.title
        let description = button.accessibilityLabel() ?? ""
        let row: [String: Any] = ["owner": owner, "role": kAXMenuBarItemRole, "subrole": "AXMenuExtra", "title": title, "description": description, "help": button.toolTip ?? "", "identifier": "", "value": "", "enabled": true, "actions": [], "hasAttachedMenu": feedback.item.menu != nil, "visible": SystemUI.onScreen(frame), "display": SystemUI.displayValue(frame), "frame": rectJSON(frame), "isMacOSComputerUse": true]
        let ref = SystemUI.ExtraRef(element: AXUIElementCreateApplication(getpid()), pid: getpid(), bundle: app.bundleIdentifier ?? "", launchDate: app.launchDate, role: kAXMenuBarItemRole, title: title, description: description, identifier: "", actions: [], isSelf: true)
        return SystemUI.Scanned(element: ref.element, json: row, ref: ref)
    }

    func listMenuExtras(_ input: [String: Any]) throws -> [String: Any] {
        try feedback.check()
        let started = Date()
        let includeMenus = input["includeMenus"] as? Bool ?? false
        let limit = min(max(input["limit"] as? Int ?? 200, 1), 500)
        var owners: [NSRunningApplication]
        if let identity = input["app"] as? String, !identity.isEmpty {
            owners = [try resolve(identity)]
        } else {
            guard !includeMenus else { try fail("app_required", "includeMenus reads menus through the owner's own update code; pass one exact app to read its attached menus") }
            owners = NSWorkspace.shared.runningApplications.filter { app in
                !app.isTerminated && (app.activationPolicy != .prohibited || SystemUI.systemBundles.contains(app.bundleIdentifier ?? ""))
            }
        }
        // An AX request from the worker to itself would wait on its own main thread.
        let includeSelf = input["app"] == nil || owners.contains { $0.processIdentifier == getpid() }
        owners.removeAll { $0.processIdentifier == getpid() }
        let deadline = Date().addingTimeInterval(6)
        typealias Scan = (items: [SystemUI.Scanned], error: String?, truncated: Bool)
        final class Results { let lock = NSLock(); var rows: [Int: Scan] = [:] }
        let results = Results()
        let snapshot = owners
        DispatchQueue.concurrentPerform(iterations: snapshot.count) { index in
            let scanned: Scan = Date() < deadline ? SystemUI.scan(snapshot[index], includeMenus: includeMenus, deadline: deadline) : ([], "deadline", true)
            results.lock.lock(); results.rows[index] = scanned; results.lock.unlock()
        }
        var all: [SystemUI.Scanned] = []
        var errors: [[String: Any]] = []
        var truncated = false
        for index in snapshot.indices {
            guard let row = results.rows[index] else { continue }
            all.append(contentsOf: row.items)
            truncated = truncated || row.truncated
            if let error = row.error {
                errors.append(["pid": Int(snapshot[index].processIdentifier), "bundleId": snapshot[index].bundleIdentifier ?? "", "code": error])
                if error == "deadline" || error == "timeout" { truncated = true }
            }
        }
        if includeSelf, let own = ownItem() { all.append(own) }
        // Left-to-right per display, like the menu bar.
        all.sort { a, b in
            let fa = (a.json["frame"] as? [String: Double]) ?? [:], fb = (b.json["frame"] as? [String: Double]) ?? [:]
            return (fa["y"] ?? 0, fa["x"] ?? 0) < (fb["y"] ?? 0, fb["x"] ?? 0)
        }
        if all.count > limit { all = Array(all.prefix(limit)); truncated = true }
        let id = UUID().uuidString
        var refs: [String: SystemUI.ExtraRef] = [:]
        var rows: [[String: Any]] = []
        for (index, item) in all.enumerated() {
            let key = "e\(index + 1)"
            refs[key] = item.ref
            var row = item.json
            row["itemId"] = key
            rows.append(row)
        }
        SystemUI.lists = SystemUI.lists.filter { Date().timeIntervalSince($0.value.created) < SystemUI.listLifetime }
        SystemUI.lists[id] = SystemUI.ExtraList(id: id, session: sessionID, created: Date(), items: refs)
        return ["listId": id, "observedAt": ISO8601DateFormatter().string(from: Date()), "expiresInSeconds": Int(SystemUI.listLifetime), "items": rows, "displays": SystemUI.displaysJSON(), "scannedOwners": snapshot.count, "errors": errors, "truncated": truncated, "elapsedMs": Int(Date().timeIntervalSince(started) * 1000)]
    }

    func actOnMenuExtra(_ input: [String: Any], operation: String) throws -> [String: Any] {
        return try withActionLock {
            let listId = try string(input, "listId")
            let itemId = try string(input, "itemId")
            guard let list = SystemUI.lists[listId], list.session == sessionID, Date().timeIntervalSince(list.created) <= SystemUI.listLifetime else {
                try fail("stale_observation", "Menu-extra list expired, consumed, or belongs to another session. Call macos_menu_extras with operation list again.")
            }
            // Any attempted action consumes the list, including an uncertain one.
            SystemUI.lists.removeValue(forKey: listId)
            guard let ref = list.items[itemId] else { try fail("unknown_element", "Item is not in this menu-extra list") }
            guard !ref.isSelf else { try fail("self_target_refused", "macOS Computer Use's own status item is controlled by the user, not through this tool") }
            guard let app = runningApplication(ref.pid), !app.isTerminated else { try fail("app_terminated", "The status item's owner process no longer exists") }
            guard (app.bundleIdentifier ?? "") == ref.bundle, app.launchDate == ref.launchDate else { try fail("app_changed", "Process \(ref.pid) is no longer the listed owner \(ref.bundle). List again.") }
            AXUIElementSetMessagingTimeout(ref.element, 0.5)
            guard SysAX.role(ref.element) == ref.role, SysAX.text(ref.element, kAXTitleAttribute) == ref.title,
                  SysAX.text(ref.element, kAXDescriptionAttribute) == ref.description, SysAX.text(ref.element, kAXIdentifierAttribute) == ref.identifier else {
                try fail("element_changed", "The status item changed since it was listed; list again")
            }
            let path = (input["path"] as? [Any] ?? []).compactMap { $0 as? String }
            if operation == "select" { guard !path.isEmpty, path.count == (input["path"] as? [Any])?.count, path.count <= 8 else { try fail("invalid_input", "select needs a path of 1-8 menu item titles") } }
            let route = input["route"] as? String ?? "open_menu"
            guard ["open_menu", "attached_menu"].contains(route) else { try fail("invalid_input", "route must be open_menu or attached_menu") }
            if operation == "open", route != "open_menu" { try fail("invalid_input", "open always uses the open_menu route; read attached menus with list includeMenus") }
            let action = input["action"] as? String ?? kAXPressAction
            guard [kAXPressAction, kAXShowMenuAction].contains(action) else { try fail("invalid_input", "action must be AXPress or AXShowMenu") }
            if route == "open_menu" { guard ref.actions.contains(action) else { try fail("unsupported_action", "The status item does not expose \(action)") } }

            try feedback.begin(app: app.localizedName ?? ref.bundle, operation: operation == "select" ? "click" : "secondary_action", session: sessionID, pid: ref.pid)
            defer { feedback.finish() }
            // Input reaching the owner while its menu is open aborts the sequence. The validation
            // above is this action's fresh state read; within 750 ms of earlier external input the
            // monitor refuses. Like app observations, the monitor lives until Stop or turn end.
            let read = interventions.begin(app, owner: sessionID)
            _ = interventions.finish(read, owner: sessionID, acknowledge: true)
            let check: () throws -> Void = { [unowned self] in
                try self.feedback.check()
                if self.isCancelled() { try fail("cancelled", "The client disconnected; the status-item menu is being closed") }
                do { try self.interventions.check(pid: ref.pid, owner: self.sessionID, token: read.token, checkControl: self.feedback.check) }
                catch let failure as Failure {
                    // Name the input source (never its content) so a refusal can be diagnosed.
                    let status = self.interventions.status(owner: self.sessionID).first { ($0["pid"] as? Int) == Int(ref.pid) }
                    let source = status?["lastSource"] as? String ?? "unknown"
                    let type = (status?["lastEventType"] as? UInt32).map { " event type \($0)" } ?? ""
                    throw Failure(code: failure.code, message: "\(failure.message) Input source: \(source)\(type).")
                }
            }
            try check()
            let frontBefore = SystemUI.frontmostJSON()
            let started = Date()
            var result: [String: Any] = ["status": "dispatched", "operation": operation, "route": route, "item": ["itemId": itemId, "title": ref.title, "description": ref.description, "owner": ["pid": Int(ref.pid), "bundleId": ref.bundle]], "requiresObservation": true]
            var pressedItem = false
            var pressedLeaf = false
            var menuOpened = false
            func finishCleanup(settle: Bool) throws -> [String: Any] {
                let cleanup = SystemUI.close(item: ref.element, pid: ref.pid, settle: settle)
                guard cleanup["closed"] as? Bool == true else {
                    let reason = cleanup["ownerResponsive"] as? Bool == false ? "The owner app stopped answering Accessibility requests, so its menu state is unknown." : "The status-item menu is still open after AXCancel and Escape."
                    try fail("menu_cleanup_failed", "\(reason) The user's next click closes an open menu. Outcome of any selection is uncertain; observe before acting and do not replay.")
                }
                return cleanup
            }
            do {
                if route == "attached_menu" {
                    guard let attached = SystemUI.menuChild(ref.element) else { try fail("no_attached_menu", "The status item exposes no attached menu; use the open_menu route") }
                    let leaf = try SystemUI.resolve(path, in: attached)
                    try check()
                    pressedLeaf = true
                    try axCheck(AXUIElementPerformAction(leaf, kAXPressAction as CFString), "menu item press")
                } else {
                    try check()
                    AXUIElementSetMessagingTimeout(ref.element, 0.3)
                    // A menu that opens synchronously keeps this request open until it closes, so a
                    // timeout (kAXErrorCannotComplete) is expected; the menu frame decides.
                    pressedItem = true
                    let code = AXUIElementPerformAction(ref.element, action as CFString)
                    if code != .success, code != .cannotComplete { try axCheck(code, "status item \(action)") }
                    var menu: AXUIElement?
                    _ = try SystemUI.wait(1.5, check: check) { menu = SystemUI.openMenu(of: ref.element, pid: ref.pid); return menu != nil }
                    menuOpened = menu != nil
                    result["menuOpened"] = menuOpened
                    if menu == nil, operation == "select" { try fail("menu_not_opened", "The status item was pressed but no menu opened; its own action may have run. Observe before acting; do not replay.") }
                    if let open = menu, let frame = SysAX.frame(open) { result["menuFrame"] = rectJSON(frame) }
                    if let open = menu, operation == "open" {
                        var budget = 300
                        var truncated = false
                        result["menu"] = SystemUI.menuRows(open, budget: &budget, deadline: Date().addingTimeInterval(3), truncated: &truncated)
                        result["menuTruncated"] = truncated
                    } else if let open = menu {
                        let leaf = try SystemUI.resolve(path, in: open)
                        try check()
                        pressedLeaf = true
                        try axCheck(AXUIElementPerformAction(leaf, kAXPressAction as CFString), "menu item press")
                        // AppKit flashes the selection, then closes the menu and runs the action.
                        // The press is committed; later input cannot undo it, so do not abort here.
                        _ = SystemUI.wait(2.5) { SystemUI.openMenu(of: ref.element, pid: ref.pid) == nil }
                    }
                }
            } catch {
                let failure = error as? Failure ?? Failure(code: "native_error", message: String(describing: error))
                let cleanup = try? finishCleanup(settle: pressedItem)
                let closed = cleanup != nil
                let base = failure.message.hasSuffix(".") ? failure.message : failure.message + "."
                var message = base + (closed ? " The status-item menu is closed." : " The status-item menu could not be closed; the user's next click closes it.")
                if pressedLeaf { message += " The menu item was pressed, so its command may have run; do not replay." }
                throw Failure(code: closed ? failure.code : "menu_cleanup_failed", message: message)
            }
            // A press that opened nothing yet may still open a menu late; settle before reporting.
            let cleanup = try finishCleanup(settle: pressedItem && !menuOpened)
            result["menuClosed"] = true
            result["closedBy"] = cleanup["closedBy"] ?? "menu"
            if operation == "select" {
                result["path"] = path
                result["message"] = "The menu item was pressed and the menu is closed. Observe the owner app to verify the command's effect; do not replay."
            } else if menuOpened {
                result["message"] = "The menu was read and closed without choosing an item. Use select with a title path to choose one."
            } else {
                result["message"] = "The status item was pressed but no menu opened; its own action (for example a popover or window) may have run. Observe before acting; do not replay."
            }
            result["frontmostBefore"] = frontBefore
            let frontAfter = SystemUI.frontmostJSON()
            result["frontmostAfter"] = frontAfter
            result["frontmostUnchanged"] = (frontAfter["pid"] as? Int) == (frontBefore["pid"] as? Int)
            result["elapsedMs"] = Int(Date().timeIntervalSince(started) * 1000)
            return result
        }
    }

    // MARK: Notifications (read-only)

    func notifications(_ input: [String: Any]) throws -> [String: Any] {
        try requireAX()
        try feedback.check()
        guard let center = NSWorkspace.shared.runningApplications.first(where: { $0.bundleIdentifier == "com.apple.notificationcenterui" && !$0.isTerminated }) else {
            return ["running": false, "notifications": [], "windows": 0, "truncated": false]
        }
        let limit = min(max(input["limit"] as? Int ?? 20, 1), 50)
        let root = AXUIElementCreateApplication(center.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.5)
        // Windows only: the process's menu bar holds unrelated Apple-menu data (Recent Items).
        let windows = SysAX.value(root, kAXWindowsAttribute) as? [AXUIElement] ?? []
        let deadline = Date().addingTimeInterval(3)
        var budget = 800
        var truncated = false
        var found: [[String: Any]] = []
        func texts(_ element: AXUIElement, _ depth: Int, into list: inout [String], buttons: inout [String], images: inout [String]) {
            for child in SysAX.children(element) {
                guard budget > 0, Date() < deadline, list.count < 8 else { if list.count >= 8 { truncated = true }; return }
                budget -= 1
                switch SysAX.role(child) {
                case kAXStaticTextRole:
                    let text = SysAX.text(child, kAXValueAttribute, limit: 500)
                    if !text.isEmpty { list.append(text) }
                case kAXButtonRole:
                    let title = SysAX.text(child, kAXTitleAttribute, limit: 100)
                    let label = title.isEmpty ? SysAX.text(child, kAXDescriptionAttribute, limit: 100) : title
                    if !label.isEmpty, buttons.count < 8 { buttons.append(label) }
                case kAXImageRole:
                    let label = SysAX.text(child, kAXDescriptionAttribute, limit: 100)
                    if !label.isEmpty, images.count < 4 { images.append(label) }
                default: break
                }
                if depth < 5 { texts(child, depth + 1, into: &list, buttons: &buttons, images: &images) }
            }
        }
        func visit(_ element: AXUIElement, _ depth: Int, window: String) {
            guard budget > 0, Date() < deadline, found.count < limit else { truncated = true; return }
            budget -= 1
            let subrole = SysAX.text(element, kAXSubroleAttribute)
            if subrole.hasPrefix("AXNotificationCenter"), !subrole.contains("Widget"), !subrole.hasSuffix("Stack") {
                var list: [String] = []
                var buttons: [String] = []
                var images: [String] = []
                texts(element, 0, into: &list, buttons: &buttons, images: &images)
                let frame = SysAX.frame(element)
                var row: [String: Any] = ["subrole": subrole, "kind": subrole.contains("Alert") ? "alert" : "banner", "description": SysAX.text(element, kAXDescriptionAttribute, limit: 1000), "texts": list, "buttons": buttons, "actions": SysAX.actions(element), "window": window, "display": SystemUI.displayValue(frame)]
                if let frame = frame { row["frame"] = rectJSON(frame) }
                let identifier = SysAX.text(element, kAXIdentifierAttribute, limit: 200)
                if !identifier.isEmpty { row["identifier"] = identifier }
                // Best effort: the app icon's label names the app; the first text is the title.
                row["app"] = images.first.map { $0 as Any } ?? NSNull()
                row["title"] = list.first ?? ""
                row["body"] = list.dropFirst().joined(separator: "\n")
                found.append(row)
                return
            }
            guard depth < 14 else { truncated = true; return }
            for child in SysAX.children(element) { visit(child, depth + 1, window: window) }
        }
        for window in windows { visit(window, 0, window: SysAX.text(window, kAXTitleAttribute, limit: 100)) }
        return ["running": true, "process": ["pid": Int(center.processIdentifier), "bundleId": center.bundleIdentifier ?? ""], "windows": windows.count, "notifications": found, "truncated": truncated, "readOnly": true]
    }

    // MARK: Dock (read-only)

    func dockItems(_ input: [String: Any]) throws -> [String: Any] {
        try requireAX()
        try feedback.check()
        guard let dock = NSWorkspace.shared.runningApplications.first(where: { $0.bundleIdentifier == "com.apple.dock" && !$0.isTerminated }) else {
            return ["running": false, "items": []]
        }
        let root = AXUIElementCreateApplication(dock.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.5)
        guard let list = SysAX.children(root).first(where: { SysAX.role($0) == kAXListRole }) else {
            return ["running": true, "process": ["pid": Int(dock.processIdentifier)], "items": [], "message": "The Dock exposes no item list (it may be hidden on another display or reorganised)."]
        }
        let kinds = ["AXApplicationDockItem": "application", "AXFolderDockItem": "folder", "AXDocumentDockItem": "document", "AXURLDockItem": "url", "AXMinimizedWindowDockItem": "minimized_window", "AXTrashDockItem": "trash", "AXSeparatorDockItem": "separator", "AXProcessDockItem": "process", "AXDesktopAppDockItem": "desktop_app"]
        var section = 0
        var rows: [[String: Any]] = []
        let items = SysAX.children(list)
        for item in items.prefix(200) {
            let subrole = SysAX.text(item, kAXSubroleAttribute)
            let kind = kinds[subrole] ?? (subrole.isEmpty ? "unknown" : subrole)
            if kind == "separator" { section += 1 }
            let frame = SysAX.frame(item)
            var row: [String: Any] = ["title": SysAX.text(item, kAXTitleAttribute, limit: 200), "kind": kind, "subrole": subrole, "section": section, "running": SysAX.bool(item, kAXIsApplicationRunningAttribute).map { $0 as Any } ?? NSNull(), "display": SystemUI.displayValue(frame)]
            if let frame = frame { row["frame"] = rectJSON(frame) }
            if let url = SysAX.value(item, kAXURLAttribute), CFGetTypeID(url) == CFURLGetTypeID() {
                let value = url as! URL
                row["url"] = value.isFileURL ? value.path : value.absoluteString
                if kind == "application", let bundle = Bundle(url: value)?.bundleIdentifier { row["bundleId"] = bundle }
            }
            let badge = SysAX.text(item, "AXStatusLabel", limit: 50)
            if !badge.isEmpty { row["badge"] = badge }
            rows.append(row)
        }
        var orientation = "unknown"
        if let frame = SysAX.frame(list), let screen = SystemUI.activeDisplays().map(CGDisplayBounds).first(where: { $0.intersects(frame) }) {
            orientation = frame.width >= frame.height ? "bottom" : (frame.midX < screen.midX ? "left" : "right")
        }
        return ["running": true, "process": ["pid": Int(dock.processIdentifier), "bundleId": dock.bundleIdentifier ?? ""], "orientation": orientation, "items": rows, "truncated": items.count > 200, "readOnly": true]
    }
}
