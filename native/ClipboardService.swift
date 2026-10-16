import AppKit
import Darwin

/// Browser clipboard requests (tab.clipboard.*) arrive here over the worker socket. Each one runs
/// in a short-lived child of this signed binary (`--clipboard-child`), so macOS attributes the
/// pasteboard access to macOS Computer Use Worker, and a hung data provider or a paste alert cannot
/// block the worker's main thread for other clients. Contents never touch disk or logs.
enum ClipboardService {
    /// One request line may carry a 24 MiB clipboard payload plus its JSON envelope. Every other
    /// method keeps the 1 MB limit (WorkerMain.response).
    static let lineLimit = ClipboardCore.requestLimit + 64 * 1024
    static let deadline: TimeInterval = 5
    static let operations: Set<String> = ["read", "readText", "write", "writeText"]

    static func handle(_ input: [String: Any]) throws -> [String: Any] {
        guard let operation = input["operation"] as? String, operations.contains(operation) else { try fail("clipboard_invalid", "Unknown clipboard operation") }
        let writes = operation.hasPrefix("write")
        var request = input
        request["id"] = nil; request["method"] = nil; request["requester"] = nil
        let payload = try JSONSerialization.data(withJSONObject: request)
        guard payload.count <= ClipboardCore.requestLimit else { try fail("clipboard_request_too_large", "Clipboard request exceeds 24 MiB") }
        guard let executable = Bundle.main.executableURL else { try fail("clipboard_unavailable", "The worker executable is unavailable; nothing was changed") }
        let process = Process()
        let stdin = Pipe(), stdout = Pipe()
        process.executableURL = executable
        process.arguments = ["--clipboard-child"]
        process.standardInput = stdin; process.standardOutput = stdout
        process.standardError = FileHandle.nullDevice
        do { try process.run() } catch { try fail("clipboard_unavailable", "Could not start the worker's clipboard helper; nothing was changed") }
        try? stdin.fileHandleForReading.close(); try? stdout.fileHandleForWriting.close()
        let child = process.processIdentifier
        // Read while the child is alive: it waits for stdin, so it cannot have exited yet.
        let responsible = PrivateAPI.responsiblePid(for: child)
        let uncertain = writes ? " A write may have completed; read the clipboard before retrying." : ""
        // A pipe holds 64 KiB, so a large payload is written off the main thread. A killed child
        // makes the write fail with EPIPE instead of signalling the worker.
        let writer = stdin.fileHandleForWriting
        _ = fcntl(writer.fileDescriptor, F_SETNOSIGPIPE, 1)
        DispatchQueue.global(qos: .userInitiated).async {
            payload.withUnsafeBytes { buffer in
                guard let base = buffer.baseAddress else { return }
                var offset = 0
                while offset < buffer.count {
                    let count = Darwin.write(writer.fileDescriptor, base.advanced(by: offset), buffer.count - offset)
                    if count < 0 && errno == EINTR { continue }
                    if count <= 0 { break }
                    offset += count
                }
            }
            try? writer.close()
        }
        let fd = stdout.fileHandleForReading.fileDescriptor
        _ = fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK)
        var output = Data()
        var bytes = [UInt8](repeating: 0, count: 65536)
        var eof = false
        let end = Date().addingTimeInterval(deadline)
        while !eof {
            while true {
                let count = Darwin.read(fd, &bytes, bytes.count)
                if count == 0 { eof = true; break }
                if count < 0 { break }
                output.append(contentsOf: bytes.prefix(count))
                guard output.count <= 32 * 1024 * 1024 else {
                    process.terminate(); kill(child, SIGKILL)
                    try fail("clipboard_too_large", "Clipboard response exceeds 32 MiB.\(uncertain)")
                }
            }
            if eof { break }
            guard Date() < end else {
                kill(child, SIGKILL)
                let prompt = [PasteboardPrivacy.Behavior.ask, .systemDefault].contains(PasteboardPrivacy.current) ? " macOS may be asking whether macOS Computer Use Worker can paste from other apps." : ""
                try fail("clipboard_timeout", "Clipboard request timed out.\(uncertain)\(prompt)")
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.005))
        }
        try? stdout.fileHandleForReading.close()
        // The reply is complete at EOF; never wait unboundedly for the child to exit.
        let exitDeadline = Date().addingTimeInterval(1)
        while process.isRunning, Date() < exitDeadline { RunLoop.current.run(until: Date().addingTimeInterval(0.005)) }
        if process.isRunning { kill(child, SIGKILL) }
        guard let reply = try? JSONSerialization.jsonObject(with: output) as? [String: Any] else {
            // terminationStatus raises while the process is still running, so read it only after exit.
            let status = process.isRunning ? "still running" : "status \(process.terminationStatus)"
            try fail("clipboard_failed", "The clipboard helper ended (\(status)) without a reply.\(uncertain)")
        }
        guard reply["ok"] as? Bool == true, var result = reply["result"] as? [String: Any] else {
            try fail(reply["code"] as? String ?? "clipboard_failed", reply["error"] as? String ?? "Clipboard request failed")
        }
        let identity: [String: Any] = ["workerPid": Int(getpid()), "childPid": Int(child), "responsiblePid": responsible.map { Int($0) as Any } ?? NSNull(), "bundleId": Bundle.main.bundleIdentifier ?? NSNull()]
        served += 1; last = identity.merging(["operation": operation]) { current, _ in current }
        result["identity"] = identity
        return result
    }
    /// Requests this worker process completed and the identity of the last one (no contents),
    /// reported by `permissions` as evidence of which process touched the pasteboard.
    private(set) static var served = 0
    private(set) static var last: [String: Any]?
    static func json() -> [String: Any] { ["served": served, "last": last ?? NSNull()] }
}
