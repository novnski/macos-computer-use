import AppKit
import AVFoundation
import CoreMedia
import ScreenCaptureKit
import VideoToolbox

/// Session video for `macos_record` / `app.record`: per-session recordings with bounded duration
/// and size, stopped on stop requests, turn end, client disconnect, operator Stop/Pause, per-app
/// Stop, the stream ending, application termination and SIGTERM.
final class SessionRecordings {
    static let shared = SessionRecordings()
    static let maxPerSession = 2, maxActive = 4, maxHistory = 20
    private var recordings: [String: SessionRecording] = [:]
    private var order: [String] = []
    private var timer: Timer?
    private var terminationObserver: NSObjectProtocol?
    private var signalSource: DispatchSourceSignal?
    private var active: [SessionRecording] { order.compactMap { recordings[$0] }.filter { $0.isActive } }

    static var capabilities: [String: Any] {
        // recording_output exists on macOS 15+ but cannot fill secure fields, so it is refused.
        let engines = ["asset_writer"]
        return ["engines": engines, "defaultEngine": engines[0], "screenRecording": CGPreflightScreenCaptureAccess(),
            "maxActivePerSession": maxPerSession, "maxActive": maxActive]
    }

    func handle(_ input: [String: Any], worker: Worker) throws -> [String: Any] {
        let session = worker.sessionID
        switch try string(input, "action") {
        case "start": return try start(input, worker: worker)
        case "stop":
            worker.progress.report(["phase": "finalizing the recording"])
            if let id = input["recordingId"] as? String, !id.isEmpty {
                guard let recording = recordings[id], recording.session == session else { try fail("recording_not_found", "No recording \(id) in this session") }
                recording.finish(reason: "stop_requested")
                releaseIfIdle()
                return ["recording": recording.json]
            }
            let mine = order.compactMap { recordings[$0] }.filter { $0.session == session && $0.isActive }
            for recording in mine { recording.finish(reason: "stop_requested") }
            releaseIfIdle()
            return ["recordings": mine.map { $0.json }]
        case "status":
            return ["recordings": order.compactMap { recordings[$0] }.filter { $0.session == session }.map { $0.json },
                "capabilities": Self.capabilities]
        default: try fail("invalid_input", "action must be start, stop or status")
        }
    }

    private func start(_ input: [String: Any], worker: Worker) throws -> [String: Any] {
        guard CGPreflightScreenCaptureAccess() else { try fail("screen_recording_permission_required", "Enable Screen & System Audio Recording permission for the launching app or macOS Computer Use Worker, then restart this MCP server.") }
        let app = try worker.resolve(string(input, "app"))
        try CapturePrivacy.refuseExcluded(app)
        try CapturePrivacy.requireAccessibility("A recording")
        let engine: SessionRecording.Engine
        switch input["engine"] as? String ?? "auto" {
        // SCRecordingOutput writes frames straight to the file, so secure fields could not be filled:
        // every recording uses the asset writer (docs/features/capture-privacy.md, item 21).
        case "auto", "asset_writer": engine = .assetWriter
        case "recording_output":
            guard #available(macOS 15.0, *) else { try fail("recording_engine_unavailable", "SCRecordingOutput requires macOS 15; use engine \"asset_writer\" or \"auto\"") }
            try fail("recording_redaction_unsupported", "SCRecordingOutput writes frames straight to the file, so secure text fields could not be filled. Use engine \"auto\" or \"asset_writer\". Nothing was recorded.")
        default: try fail("invalid_input", "engine must be auto, recording_output or asset_writer")
        }
        let directory = try string(input, "directory")
        guard directory.hasPrefix("/") else { try fail("invalid_input", "directory must be an absolute path") }
        let maxDurationMs = input["maxDurationMs"] as? Double ?? 300_000
        guard maxDurationMs.isFinite, maxDurationMs >= 500, maxDurationMs <= 1_800_000 else { try fail("invalid_input", "maxDurationMs must be between 500 and 1800000") }
        let maxBytes = input["maxBytes"] as? Double ?? 512 * 1024 * 1024
        guard maxBytes.isFinite, maxBytes >= 64 * 1024, maxBytes <= 4 * 1024 * 1024 * 1024 else { try fail("invalid_input", "maxBytes must be between 65536 and 4294967296") }
        let fps = input["fps"] as? Int ?? 10
        guard (1...30).contains(fps) else { try fail("invalid_input", "fps must be between 1 and 30") }
        guard active.count < Self.maxActive, active.filter({ $0.session == worker.sessionID }).count < Self.maxPerSession else {
            try fail("recording_limit_reached", "At most \(Self.maxPerSession) recordings per session and \(Self.maxActive) per worker can run; stop one first")
        }
        let windows = worker.windowInfo(app.processIdentifier)
        let windowId: Int
        if let requested = input["windowId"] as? Int {
            guard windows.contains(where: { $0["windowId"] as? Int == requested }) else { try fail("wrong_window", "Requested window does not belong to the app") }
            windowId = requested
        } else {
            guard windows.count == 1, let only = windows.first?["windowId"] as? Int else { try fail("window_required", "Pass one windowId; a recording never picks among \(windows.count) windows: \(Worker.windowList(windows)).") }
            windowId = only
        }
        try worker.feedback.begin(app: app.localizedName ?? "App", operation: "recording", session: worker.sessionID, pid: app.processIdentifier)
        defer { worker.feedback.finish() }
        let folder = URL(fileURLWithPath: directory, isDirectory: true)
        do { try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true) }
        catch { try fail("recording_directory_unavailable", "Cannot create the recording directory: \((error as NSError).localizedDescription)") }
        let label = (app.localizedName ?? app.bundleIdentifier ?? "app").unicodeScalars
            .map { CharacterSet.alphanumerics.contains($0) ? String($0) : "-" }.joined().prefix(40)
        let stamp = ISO8601DateFormatter().string(from: Date()).replacingOccurrences(of: ":", with: "")
        let recording = SessionRecording(session: worker.sessionID, pid: app.processIdentifier, bundleId: app.bundleIdentifier ?? "",
            windowId: windowId, engine: engine, directory: folder, baseName: "\(label)-\(stamp)-\(UUID().uuidString.prefix(8).lowercased())",
            maxDuration: maxDurationMs / 1000, maxBytes: Int64(maxBytes), fps: fps)
        recording.onStreamStopped = { [weak self] recording, reason in recording.finish(reason: reason); self?.releaseIfIdle() }
        // Masks exist before the first frame can be appended.
        _ = recording.refreshMasks()
        do { try recording.start() } catch { releaseIfIdle(); throw error }
        recordings[recording.id] = recording
        order.append(recording.id)
        // start() pumps the main run loop. Installing earlier lets the timer see
        // no registered active recording and cancel mask refresh/duration limits.
        installLifecycleHooks()
        // Keep finished entries for status, bounded.
        while order.count > Self.maxHistory, let index = order.firstIndex(where: { recordings[$0]?.isActive == false }) {
            recordings.removeValue(forKey: order.remove(at: index))
        }
        return ["recording": recording.json, "capabilities": Self.capabilities]
    }

    /// Starting or stopping another ScreenCaptureKit stream on a window being recorded failed the
    /// recording's writer (AVFoundation -11800 / -16341, reproduced on a macOS 14 VM), so window
    /// captures use the recording's own frames while it runs.
    func recording(windowId: Int) -> SessionRecording? { active.first { $0.windowId == windowId && $0.state == "recording" } }
    func stop(session: String, pid: pid_t? = nil, reason: String) {
        for recording in active where recording.session == session && (pid == nil || recording.pid == pid) {
            recording.finish(reason: reason)
        }
        releaseIfIdle()
    }
    func stopAll(reason: String) {
        for recording in active { recording.finish(reason: reason) }
        releaseIfIdle()
    }

    private func installLifecycleHooks() {
        if timer == nil {
            let timer = Timer(timeInterval: 0.25, repeats: true) { [weak self] _ in
                guard let self = self else { return }
                for recording in self.active {
                    if let reason = recording.exceededBound() { recording.finish(reason: reason); continue }
                    if recording.state == "recording", recording.refreshMasks() != nil { recording.finish(reason: "capture_excluded") }
                }
                self.releaseIfIdle()
            }
            RunLoop.main.add(timer, forMode: .common)
            self.timer = timer
        }
        if terminationObserver == nil {
            terminationObserver = NotificationCenter.default.addObserver(forName: NSApplication.willTerminateNotification, object: nil, queue: .main) { [weak self] _ in
                self?.stopAll(reason: "worker_exit")
            }
        }
        // While a recording runs, SIGTERM first finalizes it (bounded), then terminates as before.
        if signalSource == nil {
            signal(SIGTERM, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: SIGTERM, queue: DispatchQueue.global(qos: .userInitiated))
            source.setEventHandler {
                let done = DispatchSemaphore(value: 0)
                RunLoop.main.perform(inModes: [.common]) { SessionRecordings.shared.stopAll(reason: "worker_exit"); done.signal() }
                CFRunLoopWakeUp(CFRunLoopGetMain())
                _ = done.wait(timeout: .now() + 10)
                signal(SIGTERM, SIG_DFL)
                raise(SIGTERM)
            }
            source.resume()
            signalSource = source
        }
    }
    private func releaseIfIdle() {
        guard active.isEmpty else { return }
        timer?.invalidate(); timer = nil
        if let source = signalSource { signal(SIGTERM, SIG_DFL); source.cancel(); signalSource = nil }
    }
}
