import AppKit
import Foundation
import Security

/// Per-app consent (docs/features/consent.md). The worker is the only authority: grants come from
/// the native prompt, the Apps view, or an elicitation answer relayed on the connection that is
/// waiting for it. No method writes a grant, tier or setting.
///
/// Requests pass two checks. `gate` runs on the client's own thread before the request reaches the
/// main thread: it asks the user when needed and waits there, so other clients keep being served.
/// `authorize` runs on the main thread right before dispatch and is authoritative: it never asks,
/// and accepts only grants that exist at that moment (or the one-use token the gate issued).
final class Consent: NSObject {
    static let shared = Consent()

    // MARK: Mode and store

    static let workerBundle = Bundle.main.bundleIdentifier ?? "dev.novnski.macos-computer-use.worker"
    static let defaultSocket = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Caches/macos-computer-use/control.sock").path
    /// Test-only grants: the launch flag on a private transport (stdio, or a daemon socket other than
    /// the user's default). See "Test-only grants" in docs/features/consent.md.
    static let testMode: Bool = {
        let arguments = CommandLine.arguments
        guard arguments.contains("--e2e-test-grants") else { return false }
        if arguments.contains("--stdio") { return true }
        guard let index = arguments.firstIndex(of: "--daemon"), arguments.count > index + 1 else { return false }
        return URL(fileURLWithPath: arguments[index + 1]).standardizedFileURL.path != URL(fileURLWithPath: defaultSocket).standardizedFileURL.path
    }()
    static let fixturePrefixes = ["dev.novnski.macos-computer-use.fixture", "dev.novnski.macos-computer-use.setup-preview"]
    /// A test worker never shows a prompt or the Apps view on the user's screen: the window is
    /// fully transparent and lets the pointer through, and stays reachable through Accessibility,
    /// where the suite answers it. Pressing it needs Accessibility, which can drive any app anyway.
    static func hideFromScreenInTests(_ window: NSWindow) {
        guard testMode else { return }
        window.alphaValue = 0
        window.ignoresMouseEvents = true
        window.hasShadow = false
    }
    /// The persistent defaults domain holding Always/Deny choices, tiers and settings. A test worker
    /// keeps its own so suites never touch the user's choices.
    let domain = Consent.workerBundle + (Consent.testMode ? ".e2e" : "")
    static let appsKey = "ConsentApps"
    static let promptSecondsKey = "ConsentPromptSeconds"
    static let elicitationKey = "ConsentAcceptElicitation"
    /// Off by default: the MCP client already asks the user before it calls this server, so the
    /// server adds no second permission layer. On, every rule below applies (prompts, tiers,
    /// default denials, the dangerous-input guard). Only the user changes it, in Apps.
    static let enforcedKey = "ConsentEnforced"

    private func stored(_ key: String) -> Any? { UserDefaults.standard.persistentDomain(forName: domain)?[key] }
    /// Only the Apps view and the prompt's Always/Deny buttons call this.
    func write(_ key: String, _ value: Any?) {
        var values = UserDefaults.standard.persistentDomain(forName: domain) ?? [:]
        values[key] = value
        UserDefaults.standard.setPersistentDomain(values, forName: domain)
        NotificationCenter.default.post(name: Consent.changed, object: nil)
    }
    static let changed = Notification.Name("ConsentChanged")
    var storedApps: [String: [String: Any]] { stored(Consent.appsKey) as? [String: [String: Any]] ?? [:] }
    func setApp(_ key: String, name: String?, path: String?, _ change: (inout [String: Any]) -> Void) {
        var apps = storedApps
        var row = apps[key] ?? [:]
        change(&row)
        if let name = name { row["name"] = name }
        if let path = path { row["path"] = path }
        let meaningful = row.keys.contains { ["decision", "tier", "dangerousInput", "neverCapture"].contains($0) }
        apps[key] = meaningful ? row : nil
        write(Consent.appsKey, apps)
    }
    var promptSeconds: TimeInterval {
        guard let value = (stored(Consent.promptSecondsKey) as? NSNumber)?.doubleValue, value >= 10, value <= 600 else { return 60 }
        return value
    }
    var acceptsElicitation: Bool { (stored(Consent.elicitationKey) as? Bool) ?? true }
    var enforced: Bool { (stored(Consent.enforcedKey) as? Bool) ?? false }

    func policy(_ target: ConsentTarget) -> ConsentPolicy {
        let (category, source) = ConsentCategories.category(target, testMode: Consent.testMode)
        let (defaultDecision, defaultTier) = ConsentCategories.defaults(category)
        let row = storedApps[target.key] ?? [:]
        let userDecision = (row["decision"] as? String).flatMap(ConsentStoredDecision.init(rawValue:))
        let userTier = (row["tier"] as? String).flatMap(ConsentTier.init(rawValue:))
        let browserAPI = category == .browser && ConsentCategories.extensionConnected(target.bundleId, testMode: Consent.testMode)
        // A connected extension makes pages reachable through the browser API: native input is refused.
        let baseTier: ConsentTier = browserAPI ? .read : defaultTier
        return ConsentPolicy(target: target, category: category, categorySource: source, defaultDecision: defaultDecision, defaultTier: baseTier,
                             decision: userDecision ?? defaultDecision, tier: userTier ?? baseTier,
                             dangerousInputAllowed: row["dangerousInput"] as? Bool ?? false, browserAPI: browserAPI,
                             userChanged: userDecision != nil || userTier != nil || row["dangerousInput"] != nil || row["neverCapture"] != nil)
    }

    // MARK: Session state (main thread)

    struct Grant { let via: String; let at: Date; let name: String }
    private(set) var sessionGrants: [String: [String: Grant]] = [:]
    private(set) var sessionDenials: [String: [String: Grant]] = [:]
    /// Allow Once for a whole MCP tool call: (session, key) → (call id, expiry).
    private var callGrants: [String: [String: (call: String, until: Date)]] = [:]
    /// One-use tokens the gate issues for a request it approved: token → (session, key, expiry).
    private var tokens: [String: (session: String, key: String, until: Date)] = [:]
    private(set) var pending: [ConsentRequest] = []
    /// Decided requests kept briefly so a deferred caller's re-sent request finds its answer.
    private var decided: [String: ConsentRequest] = [:]
    private var clients: [String: String] = [:]
    private var stopHooked = Set<ObjectIdentifier>()

    func sessionEnded(_ session: String) {
        for request in pending where request.session == session { decide(request, .cancelled, via: "session_ended") }
        sessionGrants[session] = nil; sessionDenials[session] = nil; callGrants[session] = nil; clients[session] = nil
        tokens = tokens.filter { $0.value.session != session }
        decided = decided.filter { $0.value.session != session }
    }
    func revoke(session: String, key: String) {
        sessionGrants[session]?[key] = nil; sessionDenials[session]?[key] = nil; callGrants[session]?[key] = nil
        NotificationCenter.default.post(name: Consent.changed, object: nil)
    }
    private func hookStop(_ feedback: Feedback) {
        guard stopHooked.insert(ObjectIdentifier(feedback)).inserted else { return }
        // Pause and Stop all close every open prompt; nothing is approved.
        feedback.registerStop("consent-prompts") { [weak self] in
            guard let self = self else { return }
            for request in self.pending { self.decide(request, .paused, via: "operator") }
        }
    }

    // MARK: What a request targets and does

    /// Methods that never need a grant: status, inventories and lifecycle.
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
            guard let id = input["observationId"] as? String, let pid = worker.snapshots[id]?.pid, let app = worker.runningApplication(pid) else { return nil }
            return ConsentTarget.of(app)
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
    static func operationClass(_ method: String, _ input: [String: Any]) -> ConsentOperationClass {
        switch method {
        case "act":
            switch input["operation"] as? String ?? "" {
            case "click":
                let plain = (input["button"] as? String ?? "left") == "left" && (input["key"] as? String ?? "").isEmpty
                return plain ? .click : .input
            case "scroll", "scroll_to", "select_text": return .click
            default: return .input
            }
        case "window", "menu_extras", "agent_desk": return .click
        case "shortcut_run", "script_run": return .input
        default: return .read
        }
    }
    static func describe(_ method: String, _ input: [String: Any]) -> String {
        switch method {
        case "observe": return "read its windows, controls and text"
        case "observe_with_screenshot", "screenshot": return "capture its window"
        case "read_text": return "read text in its window (OCR)"
        case "menu": return "read its menus"
        case "blockers": return "check its dialogs"
        case "record": return "record a video of its window"
        case "wait": return "wait for a change in it"
        case "activate_app": return "bring it to the front"
        case "start_app": return "open it"
        case "window": return "move, resize or arrange its windows"
        case "menu_extras": return "open its menu-bar item"
        case "agent_desk": return "move its windows to the Agent Desk"
        case "shortcut_run": return "run the shortcut \"\(input["name"] as? String ?? "")\""
        case "script_run": return "run \((input["language"] as? String) == "javascript" ? "JavaScript (JXA)" : "AppleScript") against it"
        case "act":
            let operation = input["operation"] as? String ?? ""
            switch operation {
            case "click":
                let button = input["button"] as? String ?? "left"
                let key = (input["key"] as? String).map { " with \($0) held" } ?? ""
                return (button == "left" ? "click" : "\(button)-click") + key
            case "type_text": return "type text"
            case "press_key": return "press \(input["key"] as? String ?? "keys")"
            case "paste": return "paste text"
            case "set_value": return "set a value"
            case "select_text": return "select text"
            case "scroll", "scroll_to": return "scroll"
            case "drag": return "drag"
            case "secondary_action": return "perform \(input["action"] as? String ?? "an action")"
            case "menu_invoke": return "choose \((input["path"] as? [String])?.joined(separator: " > ") ?? "a menu command")"
            default: return operation
            }
        default: return method.replacingOccurrences(of: "_", with: " ")
        }
    }

    // MARK: Evaluation

    enum Outcome { case allow(String), deny(Failure), ask(ConsentPolicy) }

    func clientName(_ session: String) -> String { clients[session] ?? "an MCP client" }
    func noteClient(_ session: String, _ input: [String: Any], peer: String?) {
        guard clients[session] == nil else { return }
        if let info = input["consentClient"] as? [String: Any], let name = info["name"] as? String, !name.isEmpty {
            let version = (info["version"] as? String).map { " \($0)" } ?? ""
            clients[session] = String((name + version).prefix(80)) + (peer.map { " (\($0))" } ?? "")
        } else if let peer = peer { clients[session] = peer }
    }

    private func refusal(_ code: String, _ reason: String, _ message: String, _ policy: ConsentPolicy, operation: String) -> Failure {
        var details: [String: Any] = ["reason": reason, "app": policy.target.json, "category": policy.category.rawValue, "tier": policy.tier.rawValue, "operation": operation,
                                      "changeableBy": "the user, in Apps in the macOS Computer Use menu-bar item"]
        if let sentinel = policy.sentinel { details["sentinel"] = sentinel }
        return Failure(code: code, message: message, details: details)
    }

    /// Never asks. `ask` means a prompt is needed.
    func evaluate(_ worker: Worker, _ method: String, _ input: [String: Any], _ target: ConsentTarget) -> Outcome {
        let session = worker.sessionID
        let name = target.name
        if target.pid == getpid() || target.bundleId == Consent.workerBundle {
            return .deny(refusal("consent_denied", "worker_ui", "macOS Computer Use never operates its own windows (consent prompts, setup). Nothing was sent.", self.policy(target), operation: Consent.describe(method, input)))
        }
        // The user's own block list refuses without asking, with app rules on or off. It is a cached
        // lookup; the app is classified only when a category is blocked or a refusal is built.
        if let reason = UserSettings.shared.blockReason(target) {
            let details: [String: Any] = ["reason": "blocked_by_user", "app": target.json, "operation": Consent.describe(method, input),
                                          "category": self.policy(target).category.rawValue,
                                          "changeableBy": "the user, in Settings > Blocked in the macOS Computer Use menu-bar item"]
            return .deny(Failure(code: "consent_denied", message: "\(reason). macOS Computer Use refuses it without asking; nothing was sent. Do not retry or work around it; only the user can change it, in Settings.", details: details))
        }
        // The client approved this call; with app rules off (the default) there is nothing more to
        // check, so the app is not classified (that reads its Info.plist) on every request: the
        // gate and authorize() each evaluate once per call.
        if !enforced { return .allow("client_approved") }
        let operation = Consent.describe(method, input)
        let policy = self.policy(target)
        if policy.decision == .deny {
            let byDefault = storedApps[target.key]?["decision"] == nil
            let message = byDefault
                ? "\(name) is a \(policy.category.title.lowercased()) app, which macOS Computer Use denies by default. Nothing was sent. Ask the user; only they can allow it, in Apps in the menu-bar item."
                : "The user denied \(name) for computer use. Nothing was sent; do not retry. Only the user can change it, in Apps in the menu-bar item."
            return .deny(refusal("consent_denied", byDefault ? "default_denied_category" : "user_denied", message, policy, operation: operation))
        }
        if let denial = sessionDenials[session]?[target.key] {
            return .deny(refusal("consent_denied", "session_denied", "The user denied \(name) for this session (\(denial.via)). Nothing was sent; do not ask again in this session.", policy, operation: operation))
        }
        let needed = Consent.operationClass(method, input)
        if needed > policy.tier.allows {
            if policy.browserAPI {
                return .deny(refusal("consent_denied", "browser_api", "\(name) has the macOS Computer Use extension connected. Use the browser API (cua.getBrowser() and its tabs) for pages; native \(operation) is refused. Nothing was sent.", policy, operation: operation))
            }
            let allowed = policy.tier == .click ? "reading, left clicks, scrolling and window management" : "reading"
            return .deny(refusal("consent_denied", policy.tier == .click ? "tier_click_only" : "tier_read_only",
                                 "\(name) is \(policy.tier.title.lowercased()) (\(policy.category.title.lowercased())): \(allowed) only, so \(operation) is refused. Nothing was sent. Only the user can change the tier, in Apps in the menu-bar item.", policy, operation: operation))
        }
        if let failure = DangerousInput.check(method, input, policy: policy) { return .deny(failure) }
        if policy.decision == .always { return .allow("always") }
        if sessionGrants[session]?[target.key] != nil { return .allow("session") }
        if let call = input["consentCall"] as? String, let grant = callGrants[session]?[target.key], grant.call == call, grant.until > Date() { return .allow("once") }
        if Consent.testMode, let id = target.bundleId, Consent.fixturePrefixes.contains(where: { id.hasPrefix($0) }) {
            sessionGrants[session, default: [:]][target.key] = Grant(via: "e2e_test_grant", at: Date(), name: name)
            return .allow("e2e_test_grant")
        }
        return .ask(policy)
    }

    /// Main thread, right before dispatch (MandatoryFeedback.swift). Authoritative and never asks.
    func authorize(_ worker: Worker, _ input: [String: Any]) throws {
        let method = input["method"] as? String ?? ""
        guard let target = target(worker, method, input) else { return }
        if let token = input["consentToken"] as? String, let entry = tokens.removeValue(forKey: token) {
            guard entry.session == worker.sessionID, entry.key == target.key, entry.until > Date() else {
                try fail("consent_required", "The approval was for a different app or has expired. Nothing was sent; observe again.")
            }
            // The gate already applied tier and dangerous-input rules; check them again for this request.
            if case .deny(let failure) = evaluate(worker, method, input, target) { throw failure }
            return
        }
        switch evaluate(worker, method, input, target) {
        case .allow: return
        case .deny(let failure): throw failure
        case .ask(let policy):
            throw refusal("consent_required", "no_grant", "No consent for \(target.name) in this session. Nothing was sent. Make the request through the macOS Computer Use server, which asks the user.", policy, operation: Consent.describe(method, input))
        }
    }

    // MARK: Prompts

    enum Decision: String { case allowOnce = "allow_once", allowSession = "allow_session", always, deny, timedOut = "timed_out", cancelled, paused }

    func open(_ worker: Worker, _ method: String, _ input: [String: Any], _ policy: ConsentPolicy) -> ConsentRequest {
        hookStop(worker.feedback)
        var timeout = promptSeconds
        if let requested = (input["consentTimeoutMs"] as? NSNumber)?.doubleValue, requested >= 1000 { timeout = min(timeout, requested / 1000) }
        let call = (input["consentCall"] as? String).flatMap { $0.count <= 80 ? $0 : nil }
        let request = ConsentRequest(session: worker.sessionID, policy: policy, method: method, operation: Consent.describe(method, input),
                                     operationClass: Consent.operationClass(method, input), client: clientName(worker.sessionID),
                                     call: call, timeout: timeout, elicitation: acceptsElicitation)
        pending.append(request)
        request.panel = ConsentPrompt(request: request, index: pending.count - 1) { [weak self] decision in
            self?.decide(request, decision, via: "prompt")
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + timeout) { [weak self] in
            if request.decision == nil { self?.decide(request, .timedOut, via: "timeout") }
        }
        NotificationCenter.default.post(name: Consent.changed, object: nil)
        return request
    }
    func decide(_ request: ConsentRequest, _ decision: Decision, via: String) {
        guard request.decision == nil else { return }
        request.finish(decision, via: via)
        let policy = request.policy
        let grant = Grant(via: via, at: Date(), name: policy.target.name)
        switch decision {
        case .allowSession: sessionGrants[request.session, default: [:]][policy.target.key] = grant
        case .always:
            setApp(policy.target.key, name: policy.target.name, path: policy.target.url?.path) { $0["decision"] = ConsentStoredDecision.always.rawValue }
            sessionGrants[request.session, default: [:]][policy.target.key] = grant
        case .deny: sessionDenials[request.session, default: [:]][policy.target.key] = grant
        case .allowOnce:
            if let call = request.call { callGrants[request.session, default: [:]][policy.target.key] = (call, Date().addingTimeInterval(600)) }
        default: break
        }
        request.panel?.close()
        request.panel = nil
        pending.removeAll { $0 === request }
        for (index, other) in pending.enumerated() { other.panel?.place(index: index) }
        decided[request.id] = request
        let cutoff = Date().addingTimeInterval(-300)
        decided = decided.filter { $0.value.decidedAt ?? .distantFuture > cutoff }
        NotificationCenter.default.post(name: Consent.changed, object: nil)
    }
    /// After a decision: the gate's verdict for the request that asked.
    func verdict(_ request: ConsentRequest, _ worker: Worker, _ method: String, _ input: [String: Any]) -> Outcome {
        let name = request.policy.target.name
        switch request.decision {
        case .allowOnce?, .allowSession?, .always?:
            return .allow(request.decision!.rawValue)
        case .deny?:
            return .deny(refusal("consent_denied", "user_denied", "The user denied \(name) for this session\(request.via == "elicitation" ? " (answered in the MCP client)" : ""). Nothing was sent; do not ask again in this session.", request.policy, operation: request.operation))
        case .timedOut?:
            return .deny(refusal("consent_timeout", "no_answer", "Nobody answered the consent prompt for \(name) within \(Int(request.timeout)) s. Nothing was sent. Ask the user to answer it, then try again.", request.policy, operation: request.operation))
        case .paused?:
            return .deny(Failure(code: "operator_paused", message: "The user paused computer use while the consent prompt for \(name) was open. Nothing was sent."))
        case .cancelled?, nil:
            return .deny(Failure(code: "cancelled", message: "The consent request for \(name) was cancelled (\(request.via ?? "client gone")). Nothing was sent."))
        }
    }
    func issueToken(_ session: String, _ key: String) -> String {
        let token = Consent.randomHex(16)
        let now = Date()
        tokens = tokens.filter { $0.value.until > now }
        tokens[token] = (session, key, now.addingTimeInterval(30))
        return token
    }
    static func randomHex(_ bytes: Int) -> String {
        var data = [UInt8](repeating: 0, count: bytes)
        if SecRandomCopyBytes(kSecRandomDefault, bytes, &data) != errSecSuccess { data = (0..<bytes).map { _ in UInt8.random(in: 0...255) } }
        return data.map { String(format: "%02x", $0) }.joined()
    }
    func find(_ id: String) -> ConsentRequest? { pending.first { $0.id == id } ?? decided[id] }

    // MARK: Status (read-only)

    func status(_ worker: Worker, _ input: [String: Any]) -> [String: Any] {
        let session = worker.sessionID
        var always: [[String: Any]] = [], denied: [[String: Any]] = [], restricted: [[String: Any]] = []
        for (key, row) in storedApps.sorted(by: { $0.key < $1.key }) {
            var entry: [String: Any] = ["key": key, "name": row["name"] as? String ?? key, "decision": row["decision"] as? String ?? "ask", "tier": row["tier"] as? String ?? NSNull(),
                                        "dangerousInputAllowed": row["dangerousInput"] as? Bool ?? false]
            if let never = row["neverCapture"] as? Bool { entry["neverCapture"] = never }
            switch row["decision"] as? String {
            case "always": always.append(entry)
            case "deny": denied.append(entry)
            default: restricted.append(entry)
            }
        }
        func rows(_ map: [String: Grant]?) -> [[String: Any]] {
            (map ?? [:]).sorted { $0.key < $1.key }.map { ["key": $0.key, "name": $0.value.name, "via": $0.value.via, "at": ISO8601DateFormatter().string(from: $0.value.at)] }
        }
        var result: [String: Any] = [
            "alwaysAllowed": always, "denied": denied, "changed": restricted,
            "session": ["id": session, "client": clientName(session), "grants": rows(sessionGrants[session]), "denials": rows(sessionDenials[session])],
            "pending": pending.map { $0.json(includeSession: $0.session == session) },
            "settings": ["enforced": enforced, "promptSeconds": Int(promptSeconds), "acceptElicitation": acceptsElicitation, "domain": domain],
            "abortHotkey": AbortHotkey.shared.json,
            "neverCapture": ["defaults": ["password_manager", "keychain"],
                             "apps": storedApps.filter { $0.value["neverCapture"] as? Bool == true }.keys.sorted(),
                             "removedDefaults": storedApps.filter { $0.value["neverCapture"] as? Bool == false }.keys.sorted()],
            "testMode": Consent.testMode,
            "changeableBy": "the user, in Apps in the macOS Computer Use menu-bar item; callers can only read",
        ]
        if let ids = input["classify"] as? [String] {
            result["classified"] = ids.prefix(50).map { id -> [String: Any] in
                let target = NSRunningApplication.runningApplications(withBundleIdentifier: id).first.map(ConsentTarget.of)
                    ?? NSWorkspace.shared.urlForApplication(withBundleIdentifier: id).map { ConsentTarget.of(installed: $0) }
                    ?? ConsentTarget(key: id, bundleId: id, name: id, pid: nil, url: nil)
                var row = policy(target).json
                row["installed"] = target.url != nil
                let never = CapturePrivacy.exclusion(target)
                row["neverCapture"] = never != nil
                if let never = never { row["neverCaptureReason"] = never }
                return row
            }
        }
        return result
    }
}

/// One open or answered prompt. `decision` is written on the main thread and read by the waiting
/// client thread, so it is guarded by a lock.
final class ConsentRequest {
    let id = UUID().uuidString
    let nonce = Consent.randomHex(16)
    let session: String
    let policy: ConsentPolicy
    let method: String
    let operation: String
    let operationClass: ConsentOperationClass
    let client: String
    let call: String?
    let created = Date()
    let timeout: TimeInterval
    let elicitation: Bool
    var panel: ConsentPrompt?
    private let lock = NSLock()
    private var storedDecision: Consent.Decision?
    private var storedVia: String?
    private(set) var decidedAt: Date?
    init(session: String, policy: ConsentPolicy, method: String, operation: String, operationClass: ConsentOperationClass, client: String, call: String?, timeout: TimeInterval, elicitation: Bool) {
        self.session = session; self.policy = policy; self.method = method; self.operation = operation
        self.operationClass = operationClass; self.client = client; self.call = call; self.timeout = timeout; self.elicitation = elicitation
    }
    var decision: Consent.Decision? { lock.lock(); defer { lock.unlock() }; return storedDecision }
    var via: String? { lock.lock(); defer { lock.unlock() }; return storedVia }
    func finish(_ decision: Consent.Decision, via: String) {
        lock.lock(); storedDecision = decision; storedVia = via; decidedAt = Date(); lock.unlock()
    }
    var deadline: Date { created.addingTimeInterval(timeout) }
    func json(includeSession: Bool) -> [String: Any] {
        var row: [String: Any] = ["requestId": id, "app": policy.target.json, "operation": operation, "operationClass": operationClass.name,
                                  "category": policy.category.rawValue, "tier": policy.tier.rawValue, "client": client,
                                  "expiresInMs": max(0, Int(deadline.timeIntervalSinceNow * 1000)), "elicitation": elicitation,
                                  "choices": elicitation ? ["allow_once", "allow_session", "deny"] : []]
        if let sentinel = policy.sentinel { row["sentinel"] = sentinel }
        row["ownSession"] = includeSession
        return row
    }
}
