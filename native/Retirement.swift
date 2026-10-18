import Foundation

/// Why an observation ID stopped authorizing actions, so `stale_observation` says what happened
/// and which ID to use instead (docs/features/tool-loop.md, sections 11aa and 12). Kept 10
/// minutes, at most 256 IDs.
struct Retirement {
    enum Kind {
        /// A single action used it: `successor` is the observation it returned, `failure` its error code.
        case used(operation: String, failure: String?, note: String?)
        /// A batch used it; `successor` is the batch's observationId.
        case batch(failure: String?)
        /// A newer observation of the same app replaced it.
        case replaced(source: String)
        /// A batch's capture step whose observation a later step or capture replaced.
        case batchCapture
        /// A display screenshot's captureId: never an observation.
        case display
        /// Bringing the app to the front dropped it.
        case activation
        case expired
    }
    let kind: Kind
    let successor: String?
    let at: Date

    func message(_ id: String, live: (String) -> Bool) -> String {
        let next = successor.map { live($0) ? "\($0) is the current observation" : "\($0) was used or replaced since; observe again" }
        switch kind {
        case .used(let operation, let failure, let note):
            let base = "Observation \(id) was used by an earlier \(operation); each observation authorizes one action. Nothing was sent."
            if let successor = successor {
                return live(successor)
                    ? "\(base) Read that action's result first: the observationId it returned (\(successor)) is the current observation."
                    : "\(base) The observationId it returned (\(successor)) was used or replaced since; observe again."
            }
            if let failure = failure { return "\(base) That action failed (\(failure)) and returned no next observation; observe again before deciding what to do." }
            return "\(base) That \(operation) was dispatched and returned no next observation: \(note ?? "observe again before deciding what to do.")"
        case .batch(let failure):
            let base = "Observation \(id) authorized an earlier macos_batch; each observation authorizes one action or batch. Nothing was sent."
            if let next = next { return "\(base) Read the batch's result first: its observationId (\(next))." }
            return "\(base) The batch \(failure.map { "stopped (\($0))" } ?? "ran") with no capture after its last action, so it returned no observationId; observe again."
        case .replaced(let source):
            return "Observation \(id) was replaced by a newer observation of the same app (\(source)). Nothing was sent. \(next.map { "Its ID \($0)." } ?? "Observe again.")"
        case .batchCapture:
            return "Observation \(id) came from a capture step of an earlier macos_batch that a later step or capture replaced (its step had observationValid false). Nothing was sent. \(next.map { "The batch's observationId \($0)." } ?? "Observe again.")"
        case .display:
            return "\(id) is a display screenshot's captureId, which authorizes no action (only a window screenshot's captureId does). Nothing was sent. Observe the app under the point, or take macos_screenshot {app} of its window and use that captureId."
        case .activation:
            return "Observation \(id) was dropped when the app was brought to the front (macos_activate_app), which changes its windows. Nothing was sent; observe again."
        case .expired:
            return "Observation \(id) expired (older than 60 s). Nothing was sent; observe again."
        }
    }
}

extension Worker {
    func retire(_ id: String, _ kind: Retirement.Kind, successor: String? = nil) {
        let now = Date()
        if retired.count >= 256 { retired = retired.filter { now.timeIntervalSince($0.value.at) < 600 } }
        if retired.count >= 256, let oldest = retired.min(by: { $0.value.at < $1.value.at })?.key { retired.removeValue(forKey: oldest) }
        retired[id] = Retirement(kind: kind, successor: successor, at: now)
    }
    /// Drops every other observation of `pid`, and expired ones, remembering why each went, before
    /// `id` (when given) becomes the app's observation.
    func dropObservations(of pid: pid_t, except id: String?, _ kind: Retirement.Kind) {
        let now = Date()
        for (old, state) in snapshots where old != id {
            if state.pid == pid { retire(old, kind, successor: id) }
            else if now.timeIntervalSince(state.created) >= maxAge { retire(old, .expired) }
        }
        snapshots = snapshots.filter { $0.key == id || ($0.value.pid != pid && now.timeIntervalSince($0.value.created) < maxAge) }
    }
}

extension Failure {
    /// A refusal that promises the model "Nothing was sent" (or typed, or pressed) sent no input,
    /// so the observation it named stays valid (docs/features/tool-loop.md, section 12a). Qualified
    /// forms ("Nothing was sent for this step", "Nothing was sent to it") do not count.
    var sentNothing: Bool {
        message.range(of: "\\b[Nn]othing was (sent|typed|pressed)([.;,)]|$)", options: .regularExpression) != nil
    }
}
