import AppKit
import Foundation

/// Legacy name retained for native protocol compatibility. Tool approval belongs exclusively to
/// the MCP host. This class enforces only explicit user blocklists and protection of worker UI,
/// and stores capture exclusions. It never prompts, issues grants or interprets a harness mode.
/// See docs/features/approval-model.md.
final class Consent: NSObject {
    static let shared = Consent()
    static let workerBundle = Bundle.main.bundleIdentifier ?? "dev.novnski.macos-computer-use.worker"
    static let defaultSocket = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Caches/macos-computer-use/control.sock").path
    /// Test-only isolation: the launch flag on a private transport (stdio, or a daemon socket other than
    /// the user's default). Never changes the harness approval boundary.
    static let testMode: Bool = {
        let arguments = CommandLine.arguments
        guard arguments.contains("--e2e-test-grants") else { return false }
        if arguments.contains("--stdio") { return true }
        guard let index = arguments.firstIndex(of: "--daemon"), arguments.count > index + 1 else { return false }
        return URL(fileURLWithPath: arguments[index + 1]).standardizedFileURL.path != URL(fileURLWithPath: defaultSocket).standardizedFileURL.path
    }()
    /// Test privacy settings stay transparent and let the pointer through, while remaining
    /// available to Accessibility for E2E readback.
    static func hideFromScreenInTests(_ window: NSWindow) {
        guard testMode else { return }
        window.alphaValue = 0
        window.ignoresMouseEvents = true
        window.hasShadow = false
    }

    let domain = Consent.workerBundle + (Consent.testMode ? ".e2e" : "")
    static let appsKey = "ConsentApps"
    static let changed = Notification.Name("ConsentChanged")
    var storedApps: [String: [String: Any]] {
        UserDefaults.standard.persistentDomain(forName: domain)?[Consent.appsKey] as? [String: [String: Any]] ?? [:]
    }
    func setApp(_ key: String, name: String?, path: String?, _ change: (inout [String: Any]) -> Void) {
        var apps = storedApps
        var row = apps[key] ?? [:]
        change(&row)
        if let name = name { row["name"] = name }
        if let path = path { row["path"] = path }
        apps[key] = row.keys.contains { !["name", "path"].contains($0) } ? row : nil
        var values = UserDefaults.standard.persistentDomain(forName: domain) ?? [:]
        values[Consent.appsKey] = apps
        UserDefaults.standard.setPersistentDomain(values, forName: domain)
        NotificationCenter.default.post(name: Consent.changed, object: nil)
    }
    /// Methods without an app target: status, inventories and lifecycle.
    static let ungated: Set<String> = ["permissions", "capabilities", "feedback", "shutdown_if_idle", "turn_ended", "list_apps",
                                       "request_permissions", "clipboard", "browser_activity", "macos_layout", "notifications",
                                       "dock_items", "focus_guard", "wait_cancel", "activity", "keep_awake",
                                       "shortcuts", "app_actions", "structured_cancel"]

    /// The app a request acts on, or nil when it targets no app (or cannot be resolved: the normal
    /// path then reports the exact error).
    func target(_ worker: Worker, _ method: String, _ input: [String: Any]) -> ConsentTarget? {
        if Consent.ungated.contains(method) { return nil }
        func running(_ key: String) -> ConsentTarget? {
            guard let identity = input[key] as? String, !identity.isEmpty, let app = try? worker.resolve(identity, allowProtected: true) else { return nil }
            // Security and permission UI is refused by the normal path before anything happens.
            if ProtectedSystemUI.protectedKind(bundleId: app.bundleIdentifier ?? "", pid: app.processIdentifier) != nil { return nil }
            return ConsentTarget.of(app)
        }
        switch method {
        case "act":
            if let id = input["observationId"] as? String, let pid = worker.snapshots[id]?.pid, let app = worker.runningApplication(pid) { return ConsentTarget.of(app) }
            // An observation-free menu command or shortcut names its app instead (tool-loop.md,
            // section 14): the user's rules apply before anything of it is read (review of 0d3c222).
            return running("app")
        case "start_app":
            guard let identity = input["app"] as? String, let url = try? worker.installedApp(identity) else { return nil }
            if let app = NSWorkspace.shared.runningApplications.first(where: { $0.bundleURL?.standardizedFileURL == url.standardizedFileURL }) { return ConsentTarget.of(app) }
            return ConsentTarget.of(installed: url)
        case "record":
            return (input["action"] as? String ?? "status") == "start" ? running("app") : nil
        case "menu_extras":
            guard ["open", "select"].contains(input["operation"] as? String ?? "list"),
                  let list = (input["listId"] as? String).flatMap({ SystemUI.lists[$0] }), let ref = (input["itemId"] as? String).flatMap({ list.items[$0] }),
                  !ref.isSelf, let app = worker.runningApplication(ref.pid) else { return nil }
            return ConsentTarget.of(app)
        case "agent_desk":
            return ["move", "release"].contains(input["action"] as? String ?? "status") ? running("app") : nil
        case "shortcut_run": return StructuredConsent.shortcutTarget(input)
        case "script_run": return StructuredConsent.scriptTarget(worker, input)
        case "quit_app":
            // System UI the worker never quits is refused before anything is sent (NativeActions.swift);
            // asking the user first would only show a prompt for a refusal.
            guard let identity = input["app"] as? String, let app = try? worker.resolve(identity, allowProtected: true),
                  !Worker.unquittable.contains(app.bundleIdentifier ?? "") else { return nil }
            return running("app")
        default:
            return running("app")
        }
    }

    enum Outcome { case allow(String), deny(Failure) }
    func evaluate(_ worker: Worker, _ method: String, _ input: [String: Any], _ target: ConsentTarget) -> Outcome {
        if target.pid == getpid() || target.bundleId == Consent.workerBundle {
            return .deny(Failure(code: "consent_denied", message: "macOS Computer Use never operates its own settings or setup windows. Nothing was sent.", details: ["reason": "worker_ui", "app": target.json]))
        }
        if let reason = UserSettings.shared.blockReason(target) {
            return .deny(Failure(code: "consent_denied", message: "\(reason). Nothing was sent. Only the user can change this explicit blocklist in Settings.",
                details: ["reason": "blocked_by_user", "app": target.json, "operation": method,
                          "changeableBy": "the user, in Settings > Blocked in the macOS Computer Use menu-bar item"]))
        }
        return .allow("harness")
    }
    func authorize(_ worker: Worker, _ input: [String: Any]) throws {
        let method = input["method"] as? String ?? ""
        guard let target = target(worker, method, input) else { return }
        if case .deny(let failure) = evaluate(worker, method, input, target) { throw failure }
    }
    func status(_ worker: Worker, _ input: [String: Any]) -> [String: Any] {
        var result: [String: Any] = [
            "approvalAuthority": "harness", "harnessMode": "unknown", "legacyAppRulesIgnored": true,
            "alwaysAllowed": [], "denied": [], "changed": [], "pending": [],
            "session": ["id": worker.sessionID, "grants": [], "denials": []] as [String: Any],
            "settings": ["enforced": false, "acceptElicitation": false, "domain": domain] as [String: Any],
            "abortHotkey": AbortHotkey.shared.json, "blocklists": UserSettings.shared.json,
            "neverCapture": ["defaults": ["password_manager", "keychain"],
                             "apps": storedApps.filter { $0.value["neverCapture"] as? Bool == true }.keys.sorted(),
                             "removedDefaults": storedApps.filter { $0.value["neverCapture"] as? Bool == false }.keys.sorted()],
            "testMode": Consent.testMode,
            "changeableBy": "Tool approvals belong to the MCP host. Only the user changes blocklists and capture privacy in the menu-bar settings; callers can only read.",
        ]
        if let ids = input["classify"] as? [String] {
            result["classified"] = ids.prefix(50).map { id -> [String: Any] in
                let target = NSRunningApplication.runningApplications(withBundleIdentifier: id).first.map(ConsentTarget.of)
                    ?? NSWorkspace.shared.urlForApplication(withBundleIdentifier: id).map { ConsentTarget.of(installed: $0) }
                    ?? ConsentTarget(key: id, bundleId: id, name: id, pid: nil, url: nil)
                var row = target.json
                let (category, source) = ConsentCategories.category(target, testMode: Consent.testMode)
                row["category"] = category.rawValue; row["categorySource"] = source
                row["installed"] = target.url != nil
                row["blockedByUser"] = UserSettings.shared.blockReason(target) != nil
                let never = CapturePrivacy.exclusion(target)
                row["neverCapture"] = never != nil
                if let never = never { row["neverCaptureReason"] = never }
                return row
            }
        }
        return result
    }
}
