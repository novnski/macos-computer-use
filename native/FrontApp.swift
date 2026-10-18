import AppKit
import ApplicationServices

/// Which app is really in front, and bringing one there (docs/features/tool-loop.md, section 12c).
/// NSRunningApplication.activate from this background worker can move NSWorkspace's frontmost app
/// (LaunchServices' record, what `lsappinfo front` prints) while keyboard focus and the window
/// server's front process stay with the previous app, which System Events, graders and the user's
/// keys still see: the OSWorld lab on 6f91869 reported System Information in front by NSWorkspace
/// and Safari by System Events (smoke-1: 1d90419a, 4fb31f99, 8887a199). An app is in front only
/// when NSWorkspace and the system-wide focused application agree.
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

    static func isFront(_ pid: pid_t) -> Bool {
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return false }
        // Without Accessibility there is no second opinion, and a failed query is no answer: either
        // way NSWorkspace decides that read (a shortcut must not abort over a slow query).
        guard AXIsProcessTrusted(), let focused = focusedPid() else { return true }
        return focused == pid
    }

    /// Both views of the front app, for messages and details.
    static func describe() -> [String: Any] {
        func json(_ app: NSRunningApplication?) -> Any {
            app.map { ["pid": Int($0.processIdentifier), "bundleId": $0.bundleIdentifier ?? "", "name": $0.localizedName ?? ""] } ?? NSNull()
        }
        return ["workspace": json(NSWorkspace.shared.frontmostApplication),
                "focused": json(focusedPid().flatMap { NSRunningApplication(processIdentifier: $0) })]
    }

    enum Route { case open, activate, accessibility, windowServer }

    /// The public call, Accessibility's frontmost attribute and the window server first; each is
    /// confirmed against keyboard focus, so a half activation falls through. LaunchServices' open
    /// (what `open -a` and the Dock do) comes last: a running app also gets the reopen event, and a
    /// windowless TextEdit, Preview or iWork app then shows an Open panel, a new document or the
    /// template chooser (review of eadeafa).
    static let routes: [Route] = [.activate, .accessibility, .windowServer, .open]

    /// Brings `app` to the front by the first route that works within `budget` seconds, each
    /// confirmed by isFront. `check` runs while waiting (cancellation, Stop, a lease's input guard).
    static func bring(_ app: NSRunningApplication, routes: [Route], budget: TimeInterval,
                      check: () throws -> Void) rethrows -> (confirmed: Bool, methods: [String]) {
        let pid = app.processIdentifier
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
                guard FrontProcess.activate(pid) else { continue }
                name = "skylight_front_process"; wait = 0.75
            }
            methods.append(name)
            if try ForegroundLease.wait(min(wait, remaining), { try check(); return isFront(pid) }) { return (true, methods) }
        }
        return (false, methods)
    }
}
