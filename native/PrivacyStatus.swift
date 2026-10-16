import AppKit
import CoreGraphics

/// Paste from Other Apps (macOS 15.4+). Reading the setting never reads pasteboard content,
/// so checking it cannot raise the paste alert.
enum PasteboardPrivacy {
    enum Behavior: String {
        case notApplicable = "not_applicable", systemDefault = "default", ask, alwaysAllow = "always_allow", alwaysDeny = "always_deny", unknown
    }
    static let settingsAnchor = "Privacy_Pasteboard"
    static let settingsURL = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(settingsAnchor)")
    /// The raw value as AppKit reported it, or nil before macOS 15.4.
    static var raw: Int? {
        // The API is in the macOS 15.4 SDK (Swift 6.1); older toolchains still build the rest.
        #if compiler(>=6.1)
        guard #available(macOS 15.4, *) else { return nil }
        return NSPasteboard.general.accessBehavior.rawValue
        #else
        return nil
        #endif
    }
    static func behavior(raw: Int?) -> Behavior {
        switch raw {
        case nil: return .notApplicable
        case 0: return .systemDefault
        case 1: return .ask
        case 2: return .alwaysAllow
        case 3: return .alwaysDeny
        default: return .unknown
        }
    }
    static var current: Behavior { behavior(raw: raw) }
    static func json() -> [String: Any] {
        let raw = raw
        let behavior = behavior(raw: raw)
        var row: [String: Any] = ["available": raw != nil, "behavior": behavior.rawValue, "raw": raw.map { $0 as Any } ?? NSNull()]
        // What a programmatic read (lease backup, tab.clipboard.read) will meet.
        let reads: [Behavior: String] = [.notApplicable: "allowed", .systemDefault: "system_default", .ask: "prompt", .alwaysAllow: "allowed", .alwaysDeny: "denied", .unknown: "unknown"]
        row["programmaticReads"] = reads[behavior]
        if raw != nil {
            row["settingsPane"] = settingsAnchor
            row["settingsURL"] = settingsURL?.absoluteString ?? NSNull()
        }
        if behavior == .systemDefault { row["note"] = "macOS Computer Use Worker has not triggered a paste alert, so System Settings does not list it yet." }
        return row
    }
}

/// Screen Recording status from passive reads only: the stored grant and window metadata.
/// Nothing here captures pixels or calls ScreenCaptureKit, so it cannot raise the monthly
/// "bypass the system private window picker" confirmation.
enum ScreenAccessStatus {
    enum Titles: String { case visible, hidden, indeterminate }
    /// macOS withholds other apps' window titles from processes without screen capture access.
    /// Inferred evidence only: verified on macOS 27.0.1 (an ungranted app saw 0 of 11 titles).
    static func otherAppWindowTitles() -> Titles {
        let me = getpid()
        guard let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return .indeterminate }
        var candidates = 0
        for row in rows {
            guard let pid = row[kCGWindowOwnerPID as String] as? Int, pid != Int(me), row[kCGWindowLayer as String] as? Int == 0 else { continue }
            candidates += 1
            if let name = row[kCGWindowName as String] as? String, !name.isEmpty { return .visible }
        }
        return candidates == 0 ? .indeterminate : .hidden
    }
    static var remoteDesktopPane: Bool { if #available(macOS 15.0, *) { return true }; return false }
    /// "granted", "possibly_remote_desktop", "missing" or "unknown".
    static func state(preflight: Bool, titles: Titles) -> String {
        if preflight { return "granted" }
        switch titles {
        case .visible: return remoteDesktopPane ? "possibly_remote_desktop" : "unknown"
        case .hidden: return "missing"
        case .indeterminate: return "unknown"
        }
    }
    static func json() -> [String: Any] {
        let preflight = CGPreflightScreenCaptureAccess()
        let titles = otherAppWindowTitles()
        var row: [String: Any] = ["passive": true, "screenRecordingGrant": preflight, "windowTitles": titles.rawValue, "evidence": "inferred", "remoteDesktopPane": remoteDesktopPane, "state": state(preflight: preflight, titles: titles)]
        if !preflight && titles == .visible && remoteDesktopPane {
            row["note"] = "macOS reports no Screen Recording grant, yet other apps' window titles are visible. A Remote Desktop grant may apply; capture still requires Screen & System Audio Recording."
        }
        return row
    }
}

/// The permission fields this feature adds to the worker's read-only `permissions` reply.
enum PrivacyStatus {
    static func report() -> [String: Any] {
        ["pasteboard": PasteboardPrivacy.json(), "screenAccess": ScreenAccessStatus.json()]
    }
}
