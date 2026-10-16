import AppKit
import Foundation

/// What a consent grant covers (docs/features/structured-actions.md, items 2, 3 and 19): an app's
/// GUI, scripts run against an app, or one shortcut. Scripting and shortcut grants are separate
/// targets with their own keys, prompts, sentinels and Apps rows; a GUI grant never implies them.
enum ConsentTargetKind: String { case app, scripting, shortcut }

enum StructuredConsent {
    static let scriptingPrefix = "script:"
    static let shortcutPrefix = "shortcut:"
    static let scriptingSuffix = " (scripts)"
    /// Scripting these reaches every other app (UI scripting, keystrokes) or runs shortcuts and
    /// scripts outside consent.
    static let scriptingHubs: Set<String> = [
        "com.apple.systemevents", "com.apple.shortcuts", "com.apple.shortcuts.events", "com.apple.ScriptEditor2",
        "com.apple.Automator", "com.apple.ScriptMenuApp", "com.apple.FolderActionsDispatcher", "com.apple.FolderActionsSetup",
    ]
    /// Categories whose scripting is denied by default even when their GUI is allowed.
    static let scriptingDeniedCategories: Set<ConsentCategory> = [.passwordManager, .keychain, .finance, .terminal, .systemSettings]

    static var shortcutsAppURL: URL? { NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.apple.shortcuts") }

    static func scriptingTarget(_ app: ConsentTarget) -> ConsentTarget {
        ConsentTarget(key: scriptingPrefix + app.key, bundleId: app.bundleId, name: app.name + scriptingSuffix, pid: app.pid, url: app.url, kind: .scripting)
    }
    static func shortcutTarget(id: String, name: String) -> ConsentTarget {
        ConsentTarget(key: shortcutPrefix + id, bundleId: nil, name: "Shortcuts: \(name)", pid: nil, url: shortcutsAppURL, kind: .shortcut)
    }
    /// The consent target of a `shortcut_run` request, from the worker's own listing (never from the
    /// caller's string). Nil when the shortcut is unknown: the request then fails before any prompt.
    static func shortcutTarget(_ input: [String: Any]) -> ConsentTarget? {
        guard (try? ShortcutsCLI.validate(input)) != nil, let resolved = try? ShortcutsCLI.resolve(input, refresh: false) else { return nil }
        return shortcutTarget(id: resolved.id, name: resolved.name)
    }
    /// The consent target of a `script_run` request, or nil when the request is invalid or the static
    /// check refuses the script: it then fails before any prompt with the same error.
    static func scriptTarget(_ worker: Worker, _ input: [String: Any]) -> ConsentTarget? {
        guard let identity = input["app"] as? String, !identity.isEmpty, let app = try? worker.resolve(identity, allowProtected: true),
              ProtectedSystemUI.protectedKind(bundleId: app.bundleIdentifier ?? "", pid: app.processIdentifier) == nil,
              (try? ScriptRuns.validate(input, ScriptTarget(app))) != nil else { return nil }
        return scriptingTarget(ConsentTarget.of(app))
    }
    /// Targets of stored keys (Apps view rows, `classify`).
    static func target(key: String, name: String?) -> ConsentTarget? {
        if key.hasPrefix(scriptingPrefix) {
            let appKey = String(key.dropFirst(scriptingPrefix.count))
            guard !appKey.hasPrefix(scriptingPrefix), !appKey.hasPrefix(shortcutPrefix) else { return nil }
            let app = ConsentTarget.of(key: appKey, name: name.map(appName))
            return scriptingTarget(app)
        }
        if key.hasPrefix(shortcutPrefix) {
            let id = String(key.dropFirst(shortcutPrefix.count))
            return ConsentTarget(key: key, bundleId: nil, name: name ?? "Shortcuts: \(id)", pid: nil, url: shortcutsAppURL, kind: .shortcut)
        }
        return nil
    }
    static func appName(_ name: String) -> String { name.hasSuffix(scriptingSuffix) ? String(name.dropLast(scriptingSuffix.count)) : name }
    static func appTarget(_ target: ConsentTarget) -> ConsentTarget {
        ConsentTarget(key: String(target.key.dropFirst(scriptingPrefix.count)), bundleId: target.bundleId, name: appName(target.name), pid: target.pid, url: target.url)
    }

    /// Effective rules for a scripting or shortcut target. Scripting starts from the app's own
    /// policy: its category decides the default, and the tier must be full.
    static func policy(_ consent: Consent, _ target: ConsentTarget) -> ConsentPolicy {
        let row = consent.storedApps[target.key] ?? [:]
        let userDecision = (row["decision"] as? String).flatMap(ConsentStoredDecision.init(rawValue:))
        switch target.kind {
        case .scripting:
            let app = consent.policy(appTarget(target))
            let defaultDecision: ConsentStoredDecision = defaultDenial(app) == nil ? .ask : .deny
            return ConsentPolicy(target: target, category: app.category, categorySource: app.categorySource, defaultDecision: defaultDecision, defaultTier: .full,
                                 decision: userDecision ?? defaultDecision, tier: .full, dangerousInputAllowed: false, browserAPI: app.browserAPI,
                                 userChanged: userDecision != nil)
        default:
            return ConsentPolicy(target: target, category: .other, categorySource: target.kind.rawValue, defaultDecision: .ask, defaultTier: .full,
                                 decision: userDecision ?? .ask, tier: .full, dangerousInputAllowed: false, browserAPI: false, userChanged: userDecision != nil)
        }
    }
    /// Why scripting this app is denied unless the user allows it in Apps, or nil.
    static func defaultDenial(_ app: ConsentPolicy) -> String? {
        if let id = app.target.bundleId, scriptingHubs.contains(id) { return "it is a system scripting hub that reaches every other app" }
        if scriptingDeniedCategories.contains(app.category) { return "it is a \(app.category.title.lowercased()) app" }
        if app.browserAPI { return "the macOS Computer Use extension is connected, so pages go through the browser API" }
        if app.tier != .full { return "it is \(app.tier.title.lowercased()) for computer use (\(app.category.title.lowercased()))" }
        return nil
    }
    static func sentinel(_ policy: ConsentPolicy) -> String? {
        switch policy.target.kind {
        case .app: return nil
        case .shortcut:
            return "Shortcuts can do anything their actions allow: send messages, change or delete files and settings, run scripts, without showing it on screen. Allow only shortcuts you know."
        case .scripting:
            let name = appName(policy.target.name)
            var text = "Scripts run without showing anything on screen and can do whatever \(name)'s scripting dictionary allows, including reading, changing or deleting its data."
            switch policy.category {
            case .fileManager: text += " Finder scripts can move or delete any of your files."
            case .browser: text += " Browser scripts can run JavaScript in your signed-in pages."
            case .terminal, .ide, .developerTool: text += " Equivalent to shell access."
            default: break
            }
            return text
        }
    }

    /// Scripting refusals with their own reasons (consent_denied): the app itself denied, scripting
    /// denied by default, or denied by the user. Session denials follow the generic path.
    static func scriptingDenial(_ consent: Consent, _ policy: ConsentPolicy, operation: String) -> Failure? {
        let app = consent.policy(appTarget(policy.target))
        let name = app.target.name
        func failure(_ reason: String, _ message: String) -> Failure {
            var details: [String: Any] = ["reason": reason, "app": policy.target.json, "category": policy.category.rawValue, "operation": operation,
                                          "changeableBy": "the user, in Apps in the macOS Computer Use menu-bar item (\(policy.target.name))"]
            if let sentinel = policy.sentinel { details["sentinel"] = sentinel }
            return Failure(code: "consent_denied", message: message, details: details)
        }
        if app.decision == .deny {
            return failure("app_denied", "\(name) is denied for computer use, so scripts against it are refused too. Nothing ran.")
        }
        guard policy.decision == .deny else { return nil }
        if consent.storedApps[policy.target.key]?["decision"] == nil {
            let why = defaultDenial(app) ?? "of its category"
            return failure("scripting_default_denied", "Scripting \(name) is denied by default because \(why). Nothing ran. Ask the user; only they can allow it, in Apps in the menu-bar item (\(policy.target.name)).")
        }
        return failure("user_denied", "The user denied scripts in \(name). Nothing ran; do not retry. Only the user can change it, in Apps in the menu-bar item.")
    }

    /// Apps view: installed apps whose scripting is denied by default although their GUI is not, so
    /// the user can see and change that default too.
    static func installedDefaultRows(_ app: ConsentTarget) -> [ConsentTarget] {
        guard app.kind == .app else { return [] }
        let policy = Consent.shared.policy(app)
        guard policy.decision != .deny, defaultDenial(policy) != nil else { return [] }
        return [scriptingTarget(app)]
    }
}
