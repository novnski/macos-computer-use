import AppKit
import Foundation

/// App categories, default tiers and sentinel warnings for consent (docs/features/consent.md).
/// Categories come from bundle-ID lists first, then LSApplicationCategoryType.
enum ConsentCategory: String {
    case passwordManager = "password_manager", keychain, finance, terminal, ide, developerTool = "developer_tool"
    case fileManager = "file_manager", systemSettings = "system_settings", browser, other

    var title: String {
        switch self {
        case .passwordManager: return "Password manager"
        case .keychain: return "Keychain"
        case .finance: return "Banking, trading or crypto"
        case .terminal: return "Terminal"
        case .ide: return "Code editor"
        case .developerTool: return "Developer tool"
        case .fileManager: return "File manager"
        case .systemSettings: return "System settings"
        case .browser: return "Browser"
        case .other: return "App"
        }
    }
    /// Terminals, editors and developer tools can run commands: click-only by default, and
    /// shell-pipe text is refused there.
    var runsCommands: Bool { [.terminal, .ide, .developerTool].contains(self) }
}

/// What an operation does to the app, from least to most capable.
enum ConsentOperationClass: Int, Comparable {
    case read = 0, click = 1, input = 2
    static func < (a: Self, b: Self) -> Bool { a.rawValue < b.rawValue }
    var name: String { ["read", "click", "input"][rawValue] }
}

/// The most an app may be asked to do. `deny` is a decision, not a tier.
enum ConsentTier: String, CaseIterable {
    case full, click, read
    var allows: ConsentOperationClass { self == .full ? .input : self == .click ? .click : .read }
    var title: String { self == .full ? "Full" : self == .click ? "Click only" : "Read only" }
}

enum ConsentStoredDecision: String { case ask, always, deny }

/// The identity a grant is keyed by: the bundle ID, or the executable path for apps without one.
struct ConsentTarget {
    let key: String
    let bundleId: String?
    let name: String
    let pid: pid_t?
    let url: URL?
    /// The app's GUI, scripts against it, or one shortcut (StructuredConsent.swift).
    var kind: ConsentTargetKind = .app

    static func of(_ app: NSRunningApplication) -> ConsentTarget {
        let bundle = app.bundleIdentifier.flatMap { $0.isEmpty ? nil : $0 }
        let path = app.executableURL?.path ?? app.bundleURL?.path ?? "pid:\(app.processIdentifier)"
        return ConsentTarget(key: bundle ?? "path:\(path)", bundleId: bundle, name: app.localizedName ?? bundle ?? path, pid: app.processIdentifier, url: app.bundleURL)
    }
    static func of(installed url: URL) -> ConsentTarget {
        let bundle = Bundle(url: url)
        let id = bundle?.bundleIdentifier.flatMap { $0.isEmpty ? nil : $0 }
        let name = bundle?.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? bundle?.object(forInfoDictionaryKey: "CFBundleName") as? String ?? url.deletingPathExtension().lastPathComponent
        return ConsentTarget(key: id ?? "path:\(url.path)", bundleId: id, name: name, pid: nil, url: url)
    }
    /// A target known only by its key (Apps view rows for apps that are not installed or running).
    static func of(key: String, name: String?) -> ConsentTarget {
        if let structured = StructuredConsent.target(key: key, name: name) { return structured }
        let bundle = key.hasPrefix("path:") ? nil : key
        let url = bundle.flatMap { NSWorkspace.shared.urlForApplication(withBundleIdentifier: $0) }
        return ConsentTarget(key: key, bundleId: bundle, name: name ?? url.map { ConsentTarget.of(installed: $0).name } ?? key, pid: nil, url: url)
    }
    var json: [String: Any] {
        var row: [String: Any] = ["key": key, "name": name]
        if let bundleId = bundleId { row["bundleId"] = bundleId }
        if let pid = pid { row["pid"] = Int(pid) }
        if let url = url { row["path"] = url.path }
        if kind != .app { row["kind"] = kind.rawValue }
        return row
    }
}

/// The effective rules for one app: category defaults overlaid by the user's Apps-view choices.
struct ConsentPolicy {
    let target: ConsentTarget
    let category: ConsentCategory
    let categorySource: String
    let defaultDecision: ConsentStoredDecision
    let defaultTier: ConsentTier
    let decision: ConsentStoredDecision
    let tier: ConsentTier
    let dangerousInputAllowed: Bool
    let browserAPI: Bool
    let userChanged: Bool

    var sentinel: String? {
        if target.kind != .app { return StructuredConsent.sentinel(self) }
        switch category {
        case .terminal, .ide, .developerTool:
            return "Equivalent to shell access: commands typed here run with your permissions." + (tier == .full ? "" : " Typing and keys are blocked unless you change this app's tier in Apps.")
        case .fileManager: return "Can read, move or delete any of your files."
        case .systemSettings: return "Can change system, privacy and security settings."
        case .browser where browserAPI: return "The macOS Computer Use extension is connected: the agent uses the browser API for pages, and native input is refused."
        default: return nil
        }
    }
    var json: [String: Any] {
        var row = target.json
        row["category"] = category.rawValue
        row["categorySource"] = categorySource
        row["decision"] = decision.rawValue
        row["defaultDecision"] = defaultDecision.rawValue
        row["tier"] = tier.rawValue
        row["defaultTier"] = defaultTier.rawValue
        row["dangerousInputAllowed"] = dangerousInputAllowed
        row["userChanged"] = userChanged
        if browserAPI { row["browserAPI"] = true }
        if let sentinel = sentinel { row["sentinel"] = sentinel }
        return row
    }
}

enum ConsentCategories {
    static let passwordManagers: Set<String> = [
        "com.1password.1password", "com.agilebits.onepassword7", "com.agilebits.onepassword-osx", "com.agilebits.onepassword4",
        "com.bitwarden.desktop", "com.lastpass.LastPass", "com.dashlane.Dashlane", "com.dashlane.dashlanephonefinal",
        "org.keepassxc.keepassxc", "com.keepassium.mac", "in.sinew.Enpass-Desktop", "com.callpod.keepermac.lite",
        "com.keepersecurity.keeper", "com.nordpass.macos.NordPass", "me.proton.pass.electron", "com.apple.Passwords",
        "com.markmcguill.strongbox.mac", "com.siber.roboform", "com.roboform.desktop", "com.agilebits.onepassword",
    ]
    static let keychain: Set<String> = ["com.apple.keychainaccess"]
    static let finance: Set<String> = [
        "com.coinbase.Coinbase", "com.coinbase.wallet", "com.ledger.live", "io.trezor.TrezorSuite", "com.electron.exodus",
        "org.electrum.electrum", "com.binance.BinanceDesktop", "com.kraken.desktop", "com.tradingview.tradingviewapp.desktop",
        "com.interactivebrokers.tws", "com.interactivebrokers.ibkr", "com.webull.desktop.v1", "com.webull.trade",
        "com.robinhood.desktop", "com.tdameritrade.thinkorswim", "com.schwab.thinkorswim", "net.metaquotes.MetaTrader5",
        "com.etoro.desktop", "com.revolut.desktop", "com.wise.desktop", "com.paypal.desktop",
    ]
    static let terminals: Set<String> = [
        "com.apple.Terminal", "com.googlecode.iterm2", "dev.warp.Warp-Stable", "dev.warp.Warp", "dev.warp.Warp-Preview",
        "com.mitchellh.ghostty", "net.kovidgoyal.kitty", "org.alacritty", "io.alacritty", "com.github.wez.wezterm",
        "co.zeit.hyper", "org.tabby", "com.raphaelamorim.rio", "com.termius-dmg.mac", "com.panic.Prompt3",
    ]
    static let ides: Set<String> = [
        "com.apple.dt.Xcode", "com.microsoft.VSCode", "com.microsoft.VSCodeInsiders", "com.visualstudio.code.oss",
        "com.vscodium", "com.todesktop.230313mzl4w4u92", "com.exafunction.windsurf", "dev.zed.Zed", "dev.zed.Zed-Preview",
        "com.sublimetext.4", "com.sublimetext.3", "com.panic.Nova", "com.google.android.studio", "org.vim.MacVim",
        "org.gnu.Emacs", "com.barebones.bbedit",
    ]
    static let idePrefixes = ["com.jetbrains."]
    static let fileManagers: Set<String> = ["com.apple.finder", "com.cocoatech.PathFinder", "com.binarynights.ForkLift", "com.binarynights.ForkLift-3"]
    static let systemSettings: Set<String> = ["com.apple.systempreferences", "com.apple.Settings"]
    static let browsers: Set<String> = [
        "com.google.Chrome", "com.google.Chrome.beta", "com.google.Chrome.dev", "com.google.Chrome.canary",
        "com.google.chrome.for.testing", "org.chromium.Chromium", "com.microsoft.edgemac", "com.brave.Browser",
        "company.thebrowser.Browser", "com.vivaldi.Vivaldi", "com.operasoftware.Opera", "com.apple.Safari", "org.mozilla.firefox",
    ]
    /// E2E-only: fixtures in this namespace may declare a category in their Info.plist
    /// (MacOSComputerUseE2EConsentCategory). Every category is at least as restrictive as `other`.
    static let e2eFixtureNamespace = "dev.novnski.macos-computer-use.consent."

    static func category(_ target: ConsentTarget, testMode: Bool) -> (ConsentCategory, String) {
        if let id = target.bundleId {
            if passwordManagers.contains(id) { return (.passwordManager, "bundle_list") }
            if keychain.contains(id) { return (.keychain, "bundle_list") }
            if finance.contains(id) { return (.finance, "bundle_list") }
            if terminals.contains(id) { return (.terminal, "bundle_list") }
            if ides.contains(id) || idePrefixes.contains(where: { id.hasPrefix($0) }) { return (.ide, "bundle_list") }
            if fileManagers.contains(id) { return (.fileManager, "bundle_list") }
            if systemSettings.contains(id) { return (.systemSettings, "bundle_list") }
            if browsers.contains(id) { return (.browser, "bundle_list") }
        }
        let info = target.url.flatMap { Bundle(url: $0)?.infoDictionary }
        if testMode, let id = target.bundleId, id.hasPrefix(e2eFixtureNamespace),
           let raw = info?["MacOSComputerUseE2EConsentCategory"] as? String, let declared = ConsentCategory(rawValue: raw) {
            return (declared, "e2e_fixture")
        }
        switch info?["LSApplicationCategoryType"] as? String {
        case "public.app-category.finance": return (.finance, "ls_category")
        case "public.app-category.developer-tools": return (.developerTool, "ls_category")
        default: return (.other, "none")
        }
    }
    static func defaults(_ category: ConsentCategory) -> (ConsentStoredDecision, ConsentTier) {
        switch category {
        case .passwordManager, .keychain, .finance: return (.deny, .full)
        case .terminal, .ide, .developerTool: return (.ask, .click)
        default: return (.ask, .full)
        }
    }
    /// Browsers whose macOS Computer Use extension is connected right now: a live native-host
    /// helper registered for a browser process of this bundle ID (the browser registry). A test
    /// worker also reads `e2e-browsers/`, so a suite can stand in for a connected browser without
    /// writing into the registry the user's own clients read.
    static func extensionConnected(_ bundleId: String?, testMode: Bool) -> Bool {
        guard let bundleId = bundleId else { return false }
        let cache = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Caches/macos-computer-use")
        var files = (try? FileManager.default.contentsOfDirectory(at: cache.appendingPathComponent("browsers"), includingPropertiesForKeys: nil)) ?? []
        if testMode { files += (try? FileManager.default.contentsOfDirectory(at: cache.appendingPathComponent("e2e-browsers"), includingPropertiesForKeys: nil)) ?? [] }
        for file in files.prefix(64) where file.pathExtension == "json" {
            guard let data = try? Data(contentsOf: file), let row = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  let pid = row["pid"] as? Int, kill(pid_t(pid), 0) == 0 || errno == EPERM,
                  let browserPid = row["browserPid"] as? Int,
                  NSRunningApplication(processIdentifier: pid_t(browserPid))?.bundleIdentifier == bundleId else { continue }
            return true
        }
        return false
    }
}
