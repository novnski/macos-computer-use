import AppKit
import Foundation
import Darwin

/// The consent gate on the client's own thread (Daemon.swift serve loop, stdio loop): it asks the
/// user and waits there, so the main run loop and other clients are never blocked by a prompt.
/// Also answers the consent methods: `consent` (read-only status), and for a caller waiting on its
/// own prompt `consent_wait` and `consent_answer` (both need that prompt's nonce and connection).
extension Consent {
    private enum GateStep { case pass, proceed(String), refuse(Failure), wait(ConsentRequest), deferred(ConsentRequest) }

    static func gate(_ line: String, worker: Worker, client: Int32?) -> (reply: Data?, line: String) {
        guard line.utf8.count <= 1_000_000, line.contains("\"method\""), let data = line.data(using: .utf8),
              let input = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let method = input["method"] as? String else { return (nil, line) }
        let id = input["id"] ?? NSNull()
        return autoreleasepool {
            do {
                switch method {
                case "consent": return (reply(id, try Waits.onMain { shared.status(worker, input) }), line)
                case "consent_wait": return (reply(id, try shared.wait(input, worker: worker)), line)
                case "consent_answer": return (reply(id, try Waits.onMain { try shared.answer(input, worker: worker) }), line)
                case "consent_open_apps":
                    guard testMode else { try fail("unknown_method", "Unknown native method") }
                    return (reply(id, try Waits.onMain { ConsentApps.shared.show(activate: false); return ["shown": true, "windowNumber": ConsentApps.shared.windowNumber] }), line)
                default: break
                }
                if ungated.contains(method) { return (nil, line) }
                let peer = client.flatMap(peerName) ?? (client == nil ? processName(getppid()) : nil)
                var step = try Waits.onMain { shared.firstStep(worker, method, input, peer: peer) }
                if case .wait(let request) = step {
                    while request.decision == nil {
                        if worker.isCancelled() {
                            _ = try? Waits.onMain { shared.decide(request, .cancelled, via: "client disconnected") }
                            break
                        }
                        usleep(40_000)
                    }
                    step = try Waits.onMain { shared.afterAnswer(request, worker, method, input) }
                }
                switch step {
                case .pass: return (nil, line)
                case .proceed(let token):
                    let trimmed = line.drop { $0 == " " || $0 == "\t" }
                    guard trimmed.first == "{" else { return (nil, line) }
                    return (nil, "{\"consentToken\":\"\(token)\"," + trimmed.dropFirst())
                case .refuse(let failure): throw failure
                case .deferred(let request):
                    var details = request.json(includeSession: true)
                    details["nonce"] = request.nonce
                    throw Failure(code: "consent_pending", message: "Waiting for the user to answer the consent prompt for \(request.policy.target.name).", details: details)
                case .wait: return (nil, line)
                }
            } catch let failure as Failure {
                return (errorReply(id, failure), line)
            } catch {
                return (errorReply(id, Failure(code: "native_error", message: String(describing: error))), line)
            }
        }
    }

    private func firstStep(_ worker: Worker, _ method: String, _ input: [String: Any], peer: String?) -> GateStep {
        noteClient(worker.sessionID, input, peer: peer)
        // App rules off (the default): the client's approval is enough. authorize() still runs
        // right before dispatch and refuses the worker's own windows, so the gate does not
        // resolve and check the app a second time on every request.
        if !enforced, input["consentRequestId"] == nil { return .pass }
        guard let target = target(worker, method, input) else { return .pass }
        // A deferred caller re-sends its request with the prompt it waited on.
        if let requestId = input["consentRequestId"] as? String, let nonce = input["consentNonce"] as? String, let request = find(requestId),
           request.session == worker.sessionID, Consent.same(request.nonce, nonce), request.policy.target.key == target.key {
            return request.decision == nil ? .wait(request) : afterAnswer(request, worker, method, input)
        }
        switch evaluate(worker, method, input, target) {
        case .allow: return .pass
        case .deny(let failure): return .refuse(failure)
        case .ask(let policy):
            if worker.feedback.paused { return .refuse(Failure(code: "operator_paused", message: "Computer use is paused from the menu bar; no consent prompt was shown and nothing was sent.")) }
            if input["consentPrompt"] as? Bool == false {
                return .refuse(Failure(code: "consent_required", message: "No consent for \(target.name) in this session, and the request asked not to prompt. Nothing was sent.", details: ["reason": "no_grant", "app": target.json]))
            }
            let request = open(worker, method, input, policy)
            return input["consentDefer"] as? Bool == true ? .deferred(request) : .wait(request)
        }
    }
    private func afterAnswer(_ request: ConsentRequest, _ worker: Worker, _ method: String, _ input: [String: Any]) -> GateStep {
        switch verdict(request, worker, method, input) {
        case .allow: return .proceed(issueToken(worker.sessionID, request.policy.target.key))
        case .deny(let failure): return .refuse(failure)
        case .ask: return .refuse(Failure(code: "consent_required", message: "No consent decision."))
        }
    }

    /// `consent_wait`: up to 2 s for the caller's own prompt to be answered.
    func wait(_ input: [String: Any], worker: Worker) throws -> [String: Any] {
        let request = try Waits.onMain { try self.owned(input, worker: worker) }
        let waitMs = min(max((input["waitMs"] as? NSNumber)?.doubleValue ?? 500, 0), 2000)
        let deadline = Date().addingTimeInterval(waitMs / 1000)
        while request.decision == nil, Date() < deadline, !worker.isCancelled() { usleep(25_000) }
        return ["requestId": request.id, "state": request.decision?.rawValue ?? "pending", "via": request.via ?? NSNull(),
                "expiresInMs": max(0, Int(request.deadline.timeIntervalSinceNow * 1000))]
    }
    /// `consent_answer`: an elicitation answer the server relays for the caller's own prompt. It can
    /// allow once or for the session, or deny; Always needs the worker's own prompt or Apps view.
    func answer(_ input: [String: Any], worker: Worker) throws -> [String: Any] {
        let request = try owned(input, worker: worker)
        guard acceptsElicitation else { try fail("elicitation_disabled", "The user turned off answers from MCP clients in Apps; only the macOS Computer Use prompt can answer.") }
        guard let raw = input["decision"] as? String, let decision = Decision(rawValue: raw), [.allowOnce, .allowSession, .deny].contains(decision) else {
            try fail("invalid_input", "decision must be allow_once, allow_session or deny; Always Allow needs the macOS Computer Use prompt")
        }
        let applied = request.decision == nil
        if applied { decide(request, decision, via: "elicitation") }
        return ["requestId": request.id, "applied": applied, "decision": request.decision?.rawValue ?? NSNull(), "via": request.via ?? NSNull()]
    }
    private func owned(_ input: [String: Any], worker: Worker) throws -> ConsentRequest {
        guard let requestId = input["requestId"] as? String, let nonce = input["nonce"] as? String, let request = find(requestId),
              request.session == worker.sessionID, Consent.same(request.nonce, nonce) else {
            try fail("consent_request_unknown", "No consent prompt with that id and nonce belongs to this connection.")
        }
        return request
    }

    static func same(_ a: String, _ b: String) -> Bool {
        let x = Array(a.utf8), y = Array(b.utf8)
        guard x.count == y.count else { return false }
        var difference: UInt8 = 0
        for index in 0..<x.count { difference |= x[index] ^ y[index] }
        return difference == 0
    }
    static func processName(_ pid: pid_t) -> String? {
        var buffer = [CChar](repeating: 0, count: 4096)
        guard pid > 0, proc_pidpath(pid, &buffer, UInt32(buffer.count)) > 0 else { return nil }
        return "\((String(cString: buffer) as NSString).lastPathComponent), pid \(pid)"
    }
    /// The process on the other end of a daemon connection (same user, checked at accept).
    static func peerName(_ client: Int32) -> String? {
        var pid: pid_t = 0
        var length = socklen_t(MemoryLayout<pid_t>.size)
        guard getsockopt(client, 0 /* SOL_LOCAL */, 0x002 /* LOCAL_PEERPID */, &pid, &length) == 0 else { return nil }
        return processName(pid)
    }
    private static func reply(_ id: Any, _ result: [String: Any]) -> Data {
        (try? JSONSerialization.data(withJSONObject: ["id": id, "ok": true, "result": result], options: [.sortedKeys])) ?? Data("{}".utf8)
    }
    private static func errorReply(_ id: Any, _ failure: Failure) -> Data {
        var error: [String: Any] = ["code": failure.code, "message": failure.message]
        if let details = failure.details, JSONSerialization.isValidJSONObject(details) { error["details"] = details }
        return (try? JSONSerialization.data(withJSONObject: ["id": id, "ok": false, "error": error], options: [.sortedKeys])) ?? Data("{}".utf8)
    }
}
