import AppKit

/// The user's interface settings (docs/features/interface.md): menu-bar visibility, sounds, cursor
/// appearance, the window shadow and the block lists. They live in the worker's own persistent
/// defaults domain, next to foreground policy and capture privacy; MCP callers read them through
/// `feedback` and no worker method writes them, so only the Settings window changes them. A test
/// worker uses the `.e2e` domain and never touches the user's settings.
///
/// Reads are cached: an action's block check costs a lock and a dictionary lookup, and the domain is
/// read again only after a write or at most once a second.
final class UserSettings: @unchecked Sendable {
    static let shared = UserSettings()
    static let changed = Notification.Name("dev.novnski.macos-computer-use.settings.changed")
    static var testMode: Bool { Consent.testMode || ActivityLaunch.testMode }
    let domain = Consent.workerBundle + (UserSettings.testMode ? ".e2e" : "")
    static let key = "InterfaceSettings"
    static let soundEvents = ["started", "finished", "failed", "blocked", "stopped"]
    static let soundNames = ["Tink", "Pop", "Glass", "Purr", "Submarine", "Funk"]

    struct BlockedApp: Equatable {
        /// The consent key: bundle ID, else "path:<executable>".
        let key: String
        let name: String
        let path: String?
        var json: [String: Any] { ["key": key, "name": name, "path": path as Any? ?? NSNull()] }
    }

    struct Values: Equatable {
        /// Show the menu-bar icon while idle too (default: only while computer use is active).
        var menuBarAlways = false
        var soundsEnabled = false
        var soundName = "Tink"
        var soundEvents: Set<String> = ["finished", "blocked", "stopped"]
        /// Agent cursor scale, 0.75…1.75.
        var cursorScale = 1.0
        /// "wallpaper" (first session from the wallpaper), "accent", or "palette".
        var cursorColor = "wallpaper"
        /// "client", "client_app" or "none".
        var cursorLabel = "client"
        var cursorThinking = true
        var clickRipples = true
        /// A soft shadow in the session's color around the window an agent is using.
        var windowShadow = true
        var blockedApps: [BlockedApp] = []
        var blockedSites: [String] = []
        var blockPasswordManagers = false
        var blockFinance = false
        var blockDeveloperTools = false

        init() {}
        init(_ json: [String: Any]) {
            menuBarAlways = json["menuBarAlways"] as? Bool ?? false
            soundsEnabled = json["soundsEnabled"] as? Bool ?? false
            if let name = json["soundName"] as? String, UserSettings.soundNames.contains(name) { soundName = name }
            if let events = json["soundEvents"] as? [String] { soundEvents = Set(events.filter(UserSettings.soundEvents.contains)) }
            if let scale = (json["cursorScale"] as? NSNumber)?.doubleValue, scale.isFinite { cursorScale = min(1.75, max(0.75, scale)) }
            if let color = json["cursorColor"] as? String, ["wallpaper", "accent", "palette"].contains(color) { cursorColor = color }
            if let label = json["cursorLabel"] as? String, ["client", "client_app", "none"].contains(label) { cursorLabel = label }
            cursorThinking = json["cursorThinking"] as? Bool ?? true
            clickRipples = json["clickRipples"] as? Bool ?? true
            windowShadow = json["windowShadow"] as? Bool ?? true
            blockedApps = (json["blockedApps"] as? [[String: Any]] ?? []).prefix(500).compactMap { row in
                guard let key = row["key"] as? String, !key.isEmpty else { return nil }
                return BlockedApp(key: key, name: (row["name"] as? String).map { ActivityStore.clean($0, limit: 120) } ?? key, path: row["path"] as? String)
            }
            blockedSites = (json["blockedSites"] as? [String] ?? []).compactMap(SitePattern.normalize).prefix(1000).map { $0 }
            blockPasswordManagers = json["blockPasswordManagers"] as? Bool ?? false
            blockFinance = json["blockFinance"] as? Bool ?? false
            blockDeveloperTools = json["blockDeveloperTools"] as? Bool ?? false
        }
        var json: [String: Any] {
            ["menuBarAlways": menuBarAlways, "soundsEnabled": soundsEnabled, "soundName": soundName, "soundEvents": soundEvents.sorted(),
             "cursorScale": cursorScale, "cursorColor": cursorColor, "cursorLabel": cursorLabel, "cursorThinking": cursorThinking,
             "clickRipples": clickRipples, "windowShadow": windowShadow, "blockedApps": blockedApps.map(\.json), "blockedSites": blockedSites,
             "blockPasswordManagers": blockPasswordManagers, "blockFinance": blockFinance, "blockDeveloperTools": blockDeveloperTools]
        }
    }

    private let lock = NSLock()
    private var cached = Values()
    private var raw: [String: Any] = [:]
    private var readAt = Date.distantPast
    private var refreshing = false
    private let refreshQueue = DispatchQueue(label: "dev.novnski.macos-computer-use.settings", qos: .utility)

    init() { reload() }

    /// The current settings (any thread). Never reads `cfprefsd` on the caller's thread: a read that
    /// finds the copy over a second old returns it and refreshes it in the background, so an outside
    /// `defaults write` applies within about a second. The Settings window updates the copy at once.
    var values: Values {
        lock.lock(); defer { lock.unlock() }
        if !refreshing, Date().timeIntervalSince(readAt) > 1 {
            refreshing = true
            refreshQueue.async { self.reload() }
        }
        return cached
    }

    private func reload() {
        let stored = UserDefaults.standard.persistentDomain(forName: domain)?[UserSettings.key] as? [String: Any] ?? [:]
        let values = Values(stored)
        lock.lock()
        let changed = values != cached
        cached = values; raw = stored; readAt = Date(); refreshing = false
        lock.unlock()
        if changed { DispatchQueue.main.async { NotificationCenter.default.post(name: UserSettings.changed, object: nil) } }
    }

    /// Only the Settings window calls this. Unknown keys written by another build are kept.
    func update(_ change: (inout Values) -> Void) {
        lock.lock()
        var values = cached
        var stored = raw
        lock.unlock()
        change(&values)
        for (key, value) in values.json { stored[key] = value }
        var domainValues = UserDefaults.standard.persistentDomain(forName: domain) ?? [:]
        domainValues[UserSettings.key] = stored
        UserDefaults.standard.setPersistentDomain(domainValues, forName: domain)
        lock.lock()
        cached = Values(stored); raw = stored; readAt = Date()
        lock.unlock()
        NotificationCenter.default.post(name: UserSettings.changed, object: nil)
    }

    func reset() {
        var domainValues = UserDefaults.standard.persistentDomain(forName: domain) ?? [:]
        domainValues.removeValue(forKey: UserSettings.key)
        UserDefaults.standard.setPersistentDomain(domainValues, forName: domain)
        reload()
        NotificationCenter.default.post(name: UserSettings.changed, object: nil)
    }

    // MARK: Block lists

    /// Why the user's block list refuses this app, or nil. Any thread; no prompt, ever.
    func blockReason(_ target: ConsentTarget) -> String? {
        let values = self.values
        if values.blockedApps.contains(where: { $0.key == target.key }) { return "\(target.name) is on your Blocked Apps list" }
        guard values.blockPasswordManagers || values.blockFinance || values.blockDeveloperTools else { return nil }
        let (category, _) = ConsentCategories.category(target, testMode: Consent.testMode)
        switch category {
        case .passwordManager, .keychain: return values.blockPasswordManagers ? "\(target.name) is a password manager, which you block" : nil
        case .finance: return values.blockFinance ? "\(target.name) is a banking, finance or crypto app, which you block" : nil
        case .terminal, .ide, .developerTool: return values.blockDeveloperTools ? "\(target.name) is a terminal or code editor, which you block" : nil
        default: return nil
        }
    }

    var json: [String: Any] {
        var row = values.json
        row["domain"] = domain
        row["changeableBy"] = "the user, in Settings in the macOS Computer Use menu-bar item; callers can only read"
        return row
    }
}

/// Website block patterns: a host ("example.com", which also covers "www.example.com"),
/// "*.example.com" for every subdomain, and an optional path prefix ("example.com/admin"). Scheme,
/// port, query and fragment are ignored. The extension compares hosts in punycode (`URL.hostname`),
/// so a pattern typed with Unicode letters matches the encoded host.
enum SitePattern {
    static func normalize(_ raw: String) -> String? {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if let range = text.range(of: "://") { text = String(text[range.upperBound...]) }
        if let cut = text.firstIndex(where: { $0 == "?" || $0 == "#" }) { text = String(text[..<cut]) }
        var host = text, path = ""
        if let slash = text.firstIndex(of: "/") { host = String(text[..<slash]); path = String(text[slash...]) }
        if let at = host.lastIndex(of: "@") { host = String(host[host.index(after: at)...]) }
        if let colon = host.lastIndex(of: ":"), !host.hasSuffix("]") { host = String(host[..<colon]) }
        let wildcard = host.hasPrefix("*.")
        if wildcard { host.removeFirst(2) }
        guard !host.isEmpty, host.count <= 253, host.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "." || $0 == "-" }) else { return nil }
        while path.hasSuffix("/") { path.removeLast() }
        return (wildcard ? "*." : "") + host + path
    }
}
