import AppKit
import CoreGraphics

/// A Screen Recording grant made while the worker runs (docs/features/tool-loop.md, section 8).
/// CGPreflightScreenCaptureAccess() keeps answering false in the running process until it
/// restarts (macOS 15.6.1, docs/BENCHMARK-2026-10-17.md bug 2), but a new process of the same app
/// reads the stored grant: the worker asks a child of itself (`--screen-access-probe`, which only
/// preflights and never prompts), and restarts when it is idle.
enum ScreenAccessRestart {
    static let probeArgument = "--screen-access-probe"
    static let showSetupArgument = "--show-setup"
    /// The child's whole job: print the stored grant and exit.
    static func runProbe() {
        print(CGPreflightScreenCaptureAccess() ? "granted" : "denied")
    }

    private static let queue = DispatchQueue(label: "screen-access-probe")
    private static var last: (at: Date, granted: Bool)?
    private static let lock = NSLock()

    /// Whether a new process of this app may capture. Blocks for the child's run (bounded).
    static func grantedInNewProcess(timeout: TimeInterval = 2) -> Bool {
        guard let executable = Bundle.main.executableURL else { return false }
        let process = Process()
        process.executableURL = executable
        process.arguments = [probeArgument]
        let output = Pipe()
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        do { try process.run() } catch { return false }
        let deadline = Date().addingTimeInterval(timeout)
        while process.isRunning, Date() < deadline { usleep(10_000) }
        if process.isRunning { process.terminate(); return false }
        let text = String(data: output.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        return text.trimmingCharacters(in: .whitespacesAndNewlines) == "granted"
    }
    /// The grant is stored but this process cannot use it yet. One child per 2 s at most.
    static func pending() -> Bool {
        guard !CGPreflightScreenCaptureAccess() else { return false }
        lock.lock()
        if let last = last, Date().timeIntervalSince(last.at) < 2 { lock.unlock(); return last.granted }
        lock.unlock()
        let granted = grantedInNewProcess()
        lock.lock(); last = (Date(), granted); lock.unlock()
        return granted
    }
    /// `pending()` off the main thread; the completion runs on the main thread.
    static func checkPending(_ completion: @escaping (Bool) -> Void) {
        queue.async {
            let result = pending()
            DispatchQueue.main.async { completion(result) }
        }
    }

    /// Nothing of this worker is in flight: no task, wait or script/shortcut run.
    static var idle: Bool {
        !(Feedback.current?.hasActiveTasks ?? false) && Waits.activeCount == 0 && StructuredActions.activeCount == 0
    }
    private static var scheduled = false
    /// After a refusal: restart once idle. With setup showing it reopens with setup; otherwise it
    /// exits and the next MCP request starts it again (src/native.ts).
    static func restartWhenIdle() {
        DispatchQueue.main.async {
            guard !scheduled else { return }
            scheduled = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
                scheduled = false
                guard idle else { return }
                if PermissionSetup.shared.isShowing { PermissionSetup.shared.reopenForScreenRecording(); return }
                if ConsentKeepAlive.deferExit() != nil { return }
                NSApp.terminate(nil)
            }
        }
    }
    /// The arguments a reopened worker starts with: the same mode and socket, with setup shown.
    static var reopenArguments: [String] {
        Array(CommandLine.arguments.dropFirst()).filter { $0 != showSetupArgument && $0 != probeArgument } + [showSetupArgument]
    }
    static let restartMessage = "Screen Recording is allowed in System Settings, but macOS applies it to macOS Computer Use Worker only after it restarts. It restarts by itself when idle (within a second); call again. Nothing was captured."
}
