import AppKit
import ApplicationServices

/// Which app is really in front, and bringing one there (docs/features/tool-loop.md, section 12c).
/// NSRunningApplication.activate from this background worker can move NSWorkspace's frontmost app
/// (LaunchServices' record, what `lsappinfo front` prints) while the app itself has not become
/// active. An app counts as in front when NSWorkspace names it and the app answers Accessibility's
/// AXFrontmost (its NSApp.isActive) with true; the window server's front process, then the
/// system-wide focused application, stand in when that read fails. On the OSWorld lab (macOS
/// 15.6.1) System Events still named the previous app after every route, while NSWorkspace, the
/// window server, the focused application, the frontmost window and the app itself all named the
/// activated one (smoke-1: 1d90419a, 4fb31f99, 8887a199; docs/features/tool-loop.md, 12c).
enum FrontApp {
    /// The system-wide focused application (Accessibility): the app keyboard input goes to.
    static func focusedPid() -> pid_t? {
        let system = AXUIElementCreateSystemWide()
        // A timeout on the system-wide element is the process-wide default for every later AX call:
        // set it for this query only (review of eadeafa).
        AXUIElementSetMessagingTimeout(system, 0.5)
        defer { AXUIElementSetMessagingTimeout(system, 0) }
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(system, kAXFocusedApplicationAttribute as CFString, &value) == .success,
              let value = value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        var pid: pid_t = 0
        return AXUIElementGetPid(value as! AXUIElement, &pid) == .success ? pid : nil
    }

    /// The app's own answer: Accessibility's AXFrontmost, which AppKit gives from NSApp.isActive.
    /// System Events reports it. On macOS 15 the window server's front process, NSWorkspace, the
    /// system-wide focused application and the frontmost window all named System Information while
    /// the app had not become active, and System Events said Finder (OSWorld lab on f0253e5).
    static func appFrontmost(_ pid: pid_t) -> Bool? {
        let root = AXUIElementCreateApplication(pid)
        // Observations set the same 1 s on the app element (it governs that app's elements).
        AXUIElementSetMessagingTimeout(root, 1)
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(root, kAXFrontmostAttribute as CFString, &value) == .success,
              let value = value, CFGetTypeID(value) == CFBooleanGetTypeID() else { return nil }
        return CFBooleanGetValue((value as! CFBoolean))
    }

    static func isFront(_ pid: pid_t) -> Bool {
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return false }
        // Without Accessibility there is no second opinion, and a failed query is no answer: either
        // way NSWorkspace decides that read (a shortcut must not abort over a slow query).
        guard AXIsProcessTrusted() else { return true }
        if let own = appFrontmost(pid) { return own }
        if let server = FrontProcess.frontPid() { return server == pid }
        guard let focused = focusedPid() else { return true }
        return focused == pid
    }

    /// Both views of the front app, for messages and details.
    static func describe() -> [String: Any] {
        func json(_ app: NSRunningApplication?) -> Any {
            app.map { ["pid": Int($0.processIdentifier), "bundleId": $0.bundleIdentifier ?? "", "name": $0.localizedName ?? ""] } ?? NSNull()
        }
        return ["workspace": json(NSWorkspace.shared.frontmostApplication),
                "frontmostAppSays": NSWorkspace.shared.frontmostApplication.flatMap { appFrontmost($0.processIdentifier) } ?? NSNull(),
                "windowServer": json(FrontProcess.frontPid().flatMap { NSRunningApplication(processIdentifier: $0) }),
                "focused": json(focusedPid().flatMap { NSRunningApplication(processIdentifier: $0) })]
    }

    /// The login window, the screen saver and security UI, which the worker never brings forward.
    static func neverBring(_ app: NSRunningApplication) -> Bool {
        let bundle = app.bundleIdentifier ?? ""
        return ["com.apple.loginwindow", "com.apple.ScreenSaver.Engine"].contains(bundle)
            || ProtectedSystemUI.protectedKind(bundleId: bundle, pid: app.processIdentifier) != nil
    }

    enum Route { case open, activate, accessibility, windowServer }

    /// The public call, Accessibility's frontmost attribute and the window server first; each is
    /// confirmed against keyboard focus, so a half activation falls through. LaunchServices' open
    /// (what `open -a` and the Dock do) comes last: a running app also gets the reopen event, and a
    /// windowless TextEdit, Preview or iWork app then shows an Open panel, a new document or the
    /// template chooser (review of eadeafa).
    static let routes: [Route] = [.activate, .accessibility, .windowServer, .open]
    /// The app's frontmost on-screen normal window, for the window server's route.
    static func frontWindow(_ pid: pid_t) -> UInt32 {
        let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        let row = rows.first { ($0[kCGWindowOwnerPID as String] as? Int) == Int(pid) && ($0[kCGWindowLayer as String] as? Int) == 0 }
        return UInt32(row?[kCGWindowNumber as String] as? Int ?? 0)
    }

    /// Brings `app` to the front by the first route that works within `budget` seconds, each
    /// confirmed by isFront. `check` runs while waiting (cancellation, Stop, a lease's input guard).
    static func bring(_ app: NSRunningApplication, routes: [Route], budget: TimeInterval,
                      check: () throws -> Void) rethrows -> (confirmed: Bool, methods: [String]) {
        let pid = app.processIdentifier
        // Never the login window, the screen saver or security UI: bringing loginwindow to the front
        // shows the lock screen (the OSWorld lab locked during these experiments). A guard revert or
        // a lease restore can name it as the previous app after a lock.
        guard !neverBring(app) else { return (false, ["refused_system_ui"]) }
        if isFront(pid) { return (true, ["already_frontmost"]) }
        let deadline = ProcessInfo.processInfo.systemUptime + budget
        var methods: [String] = []
        for route in routes {
            let remaining = deadline - ProcessInfo.processInfo.systemUptime
            guard remaining > 0.05 else { break }
            // The focus guard must not revert an activation the worker asked for.
            FocusGuard.shared.allowActivation(pid)
            let name: String, wait: TimeInterval
            switch route {
            case .open:
                guard let url = app.bundleURL else { continue }
                let configuration = NSWorkspace.OpenConfiguration()
                configuration.activates = true
                configuration.promptsUserIfNeeded = false
                configuration.addsToRecentItems = false
                NSWorkspace.shared.openApplication(at: url, configuration: configuration) { _, _ in }
                name = "open_application"; wait = 1.5
            case .activate:
                guard app.activate(options: []) else { continue }
                name = "activate"; wait = 1
            case .accessibility:
                let root = AXUIElementCreateApplication(pid)
                AXUIElementSetMessagingTimeout(root, 1)
                guard AXUIElementSetAttributeValue(root, kAXFrontmostAttribute as CFString, kCFBooleanTrue) == .success else { continue }
                name = "accessibility_frontmost"; wait = 0.75
            case .windowServer:
                guard FrontProcess.activate(pid, window: frontWindow(pid)) else { continue }
                name = "skylight_front_process"; wait = 0.75
            }
            methods.append(name)
            if try ForegroundLease.wait(min(wait, remaining), { try check(); return isFront(pid) }) { return (true, methods) }
        }
        return (false, methods)
    }
}
