import Foundation

/// Opt-in per-phase timings for one action (`timings: true`, sent by the server when
/// MACOS_COMPUTER_USE_TIMINGS=1; docs/features/batch.md). Main thread only, like every action.
/// Off by default: every mark is a nil check.
enum PhaseTimings {
    private static var phases: [String: Double]?
    private static var last: TimeInterval = 0
    private static var started: TimeInterval = 0
    static func start(_ input: [String: Any]) {
        phases = input["timings"] as? Bool == true ? [:] : nil
        started = ProcessInfo.processInfo.systemUptime
        last = started
    }
    /// Time since the previous mark, added to `name`.
    static func mark(_ name: String) {
        guard phases != nil else { return }
        let now = ProcessInfo.processInfo.systemUptime
        phases?[name, default: 0] += (now - last) * 1000
        last = now
    }
    static func finish(into result: inout [String: Any]) {
        guard var phases = phases else { return }
        phases["workerTotal"] = (ProcessInfo.processInfo.systemUptime - started) * 1000
        result["timings"] = phases.mapValues { ($0 * 10).rounded() / 10 }
        self.phases = nil
    }
}

extension Worker {
    /// The `act` method: text and mark targets, native-action preparation, an optional foreground
    /// lease, then the action with its effect. Phases: prepare, lease (waiting and activation),
    /// validate, effectBefore, dispatch, settle (full effect only), effectAfter, leaseRestore.
    func actEntry(_ input: [String: Any]) throws -> [String: Any] {
        PhaseTimings.start(input)
        let prepared = try resolveTextTarget(prepareNativeAction(resolveMarkTarget(input)))
        PhaseTimings.mark("prepare")
        var result = try ForegroundLease.run(self, prepared) { input in
            PhaseTimings.mark("lease")
            return try self.actWithEffect(input)
        }
        PhaseTimings.mark("leaseRestore")
        PhaseTimings.finish(into: &result)
        return result
    }
}
