import AppKit
import CoreGraphics

// Independent test process oracle. Public metadata APIs only: no capture, pasteboard content,
// permission request, AX read or product implementation is compiled into this fixture.
enum PasteboardPrivacy {
    static func json() -> [String: Any] {
        var raw: Int?
        #if compiler(>=6.1)
        if #available(macOS 15.4, *) { raw = NSPasteboard.general.accessBehavior.rawValue }
        #endif
        let names = [0: "default", 1: "ask", 2: "always_allow", 3: "always_deny"]
        let behavior = raw.map { names[$0] ?? "unknown" } ?? "not_applicable"
        let reads = ["not_applicable": "allowed", "default": "system_default", "ask": "prompt", "always_allow": "allowed", "always_deny": "denied", "unknown": "unknown"]
        var result: [String: Any] = ["available": raw != nil, "raw": raw.map { $0 as Any } ?? NSNull(), "behavior": behavior, "programmaticReads": reads[behavior] ?? "unknown"]
        if raw != nil {
            result["settingsPane"] = "Privacy_Pasteboard"
            result["settingsURL"] = "x-apple.systempreferences:com.apple.preference.security?Privacy_Pasteboard"
        }
        return result
    }
}
enum ScreenAccessStatus {
    static func json() -> [String: Any] {
        let grant = CGPreflightScreenCaptureAccess()
        let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
        var candidates = 0, visible = false
        for row in rows ?? [] {
            guard let pid = row[kCGWindowOwnerPID as String] as? Int, pid != Int(getpid()), row[kCGWindowLayer as String] as? Int == 0 else { continue }
            candidates += 1
            if let title = row[kCGWindowName as String] as? String, !title.isEmpty { visible = true }
        }
        let titles = visible ? "visible" : candidates > 0 ? "hidden" : "indeterminate"
        let remoteDesktop: Bool
        if #available(macOS 15.0, *) { remoteDesktop = true } else { remoteDesktop = false }
        let state = grant ? "granted" : visible ? (remoteDesktop ? "possibly_remote_desktop" : "unknown") : candidates > 0 ? "missing" : "unknown"
        return ["passive": true, "screenRecordingGrant": grant, "windowTitles": titles, "evidence": "inferred", "remoteDesktopPane": remoteDesktop, "state": state]
    }
}
