import AppKit
import Foundation

/// Read-only compatibility methods. There is no server approval gate, token or prompt.
extension Consent {
    static func gate(_ line: String, worker: Worker, client: Int32?) -> (reply: Data?, line: String) {
        guard line.utf8.count <= 1_000_000, let data = line.data(using: .utf8),
              let input = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let method = input["method"] as? String,
              ["consent", "consent_wait", "consent_answer", "consent_open_apps"].contains(method) else { return (nil, line) }
        let id = input["id"] ?? NSNull()
        var response: [String: Any]
        do {
            let result: [String: Any]
            switch method {
            case "consent": result = try Waits.onMain { shared.status(worker, input) }
            case "consent_open_apps":
                guard testMode else { try fail("unknown_method", "Unknown native method") }
                result = try Waits.onMain { ConsentApps.shared.show(activate: false); return ["shown": true, "windowNumber": ConsentApps.shared.windowNumber] }
            default: try fail("consent_not_supported", "Approval is owned by the MCP host; this server has no app-approval prompts or grants.")
            }
            response = ["id": id, "ok": true, "result": result]
        } catch let failure as Failure {
            response = ["id": id, "ok": false, "error": ["code": failure.code, "message": failure.message]]
        } catch {
            response = ["id": id, "ok": false, "error": ["code": "native_error", "message": String(describing: error)]]
        }
        return (try? JSONSerialization.data(withJSONObject: response, options: [.sortedKeys]), line)
    }
}
