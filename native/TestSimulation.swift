import AppKit

/// Test-only: the doctor suite needs a worker that reports Accessibility and Screen Recording as
/// missing. Launching a real ungranted bundle made macOS 27 show its "Device Control and Data
/// Access" dialog, so the already-granted test worker pretends instead
/// (docs/features/distribution.md). The flag is honored only together with the test-only grants on
/// a private transport (Consent.testMode), so the user's worker can never be told to pretend.
/// Nothing here reads or changes TCC, and nothing that can prompt runs: the simulated reply skips
/// the capture check and every Accessibility gate refuses before calling an AX API.
enum TestSimulation {
    static let missingGrants = Consent.testMode && CommandLine.arguments.contains("--e2e-simulate-missing-grants")
    /// The live Accessibility trust flag, unless the simulation hides it.
    static var accessibility: Bool { !missingGrants && AXIsProcessTrusted() }
    /// A permissions reply as a worker without either grant would send it.
    static func apply(_ reply: [String: Any]) -> [String: Any] {
        guard missingGrants else { return reply }
        var simulated = reply
        simulated["accessibility"] = false
        simulated["screenRecording"] = false
        simulated["screenRecordingUsable"] = false
        simulated["testSimulation"] = "missing_grants"
        return simulated
    }
}
