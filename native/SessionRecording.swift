import AppKit
import AVFoundation
import CoreMedia
import ScreenCaptureKit
import VideoToolbox

/// A one-shot result filled on ScreenCaptureKit/AVFoundation queues and read on the main thread.
final class RecordingSignal: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Result<Void, Error>?
    func set(_ result: Result<Void, Error>) { lock.lock(); if value == nil { value = result }; lock.unlock() }
    var result: Result<Void, Error>? { lock.lock(); defer { lock.unlock() }; return value }
}

/// Spins the current run loop until `done` or the deadline; returns whether `done` became true.
func recordingWait(_ deadline: Date, _ done: () -> Bool) -> Bool {
    while !done() {
        if Date() >= deadline { return false }
        RunLoop.current.run(until: Date().addingTimeInterval(0.01))
    }
    return true
}

@available(macOS 15.0, *)
final class RecordingOutputObserver: NSObject, SCRecordingOutputDelegate {
    let started = RecordingSignal()
    let finished = RecordingSignal()
    func recordingOutputDidStartRecording(_ recordingOutput: SCRecordingOutput) { started.set(.success(())) }
    func recordingOutput(_ recordingOutput: SCRecordingOutput, didFailWithError error: Error) {
        started.set(.failure(error)); finished.set(.failure(error))
    }
    func recordingOutputDidFinishRecording(_ recordingOutput: SCRecordingOutput) { finished.set(.success(())) }
}

/// One window recorded to an .mp4: SCRecordingOutput on macOS 15+, or AVAssetWriter fed with the
/// stream's sample buffers (the macOS 14 path, selectable everywhere with engine "asset_writer").
/// Frames go to `<name>.partial.mp4`, renamed to `<name>.mp4` only after the file is finalized.
final class SessionRecording: NSObject, SCStreamOutput, SCStreamDelegate {
    enum Engine: String { case recordingOutput = "recording_output", assetWriter = "asset_writer" }
    let id = UUID().uuidString.lowercased()
    let session: String
    let pid: pid_t
    let bundleId: String
    let windowId: Int
    let engine: Engine
    let finalURL: URL
    let partialURL: URL
    let maxDuration: TimeInterval
    let maxBytes: Int64
    let fps: Int
    let startedAt = Date()
    let startedUptime = ProcessInfo.processInfo.systemUptime
    private(set) var state = "starting"
    private(set) var stopReason: String?
    private(set) var failure: Failure?
    private(set) var stoppedAt: Date?
    private(set) var finalBytes: Int64?
    private(set) var recordedSeconds: Double?
    private(set) var pixelWidth = 0
    private(set) var pixelHeight = 0
    private var stream: SCStream?
    var onStreamStopped: ((SessionRecording, String) -> Void)?
    // Confined to `queue`, the sample handler queue.
    private let queue: DispatchQueue
    private var writer: AVAssetWriter?
    private var writerInput: AVAssetWriterInput?
    private var firstPTS: CMTime?
    private var lastAppendUptime: TimeInterval = 0
    private var accepting = true
    private var completeFrames = 0, idleFrames = 0, appendedFrames = 0, droppedFrames = 0
    /// The newest complete frame and when any frame (complete or idle) last arrived, so screenshots
    /// of a recorded window come from this stream instead of a second one.
    private var latestFrame: CVPixelBuffer?
    private var lastFrameEvent = Date.distantPast
    // macOS 15+: SCRecordingOutput and its observer, untyped for the 14.2 deployment target.
    private var recordingOutput: AnyObject?
    private var recordingObserver: AnyObject?
    /// Secure-field frames as fractions of the window (CapturePrivacy.swift), refreshed from the main
    /// thread; a frame is appended only while they are fresh. Confined to `queue`.
    private var masks: [CGRect] = []
    private var masksUptime: TimeInterval = 0
    private var maskedFrames = 0, staleFrames = 0, maxRegions = 0, scans = 0, incompleteScans = 0
    private var lastScanReason: String?
    static let maskLifetime: TimeInterval = 1

    init(session: String, pid: pid_t, bundleId: String, windowId: Int, engine: Engine, directory: URL, baseName: String,
         maxDuration: TimeInterval, maxBytes: Int64, fps: Int) {
        self.session = session; self.pid = pid; self.bundleId = bundleId; self.windowId = windowId; self.engine = engine
        self.finalURL = directory.appendingPathComponent("\(baseName).mp4")
        self.partialURL = directory.appendingPathComponent("\(baseName).partial.mp4")
        self.maxDuration = maxDuration; self.maxBytes = maxBytes; self.fps = fps
        self.queue = DispatchQueue(label: "macos-computer-use.recording.\(windowId)")
    }
    var isActive: Bool { state == "starting" || state == "recording" }

    /// Starts capture synchronously (bounded); ScreenCaptureKit consent errors map to Capture.swift's.
    func start() throws {
        guard !FileManager.default.fileExists(atPath: finalURL.path), !FileManager.default.fileExists(atPath: partialURL.path) else {
            try fail("recording_output_exists", "A file already exists at the generated recording path; nothing was overwritten")
        }
        let signal = RecordingSignal()
        let windowId = self.windowId, pid = self.pid
        let task = Task.detached { [self] in
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
                guard let window = content.windows.first(where: { $0.windowID == UInt32(windowId) }),
                      window.owningApplication?.processID == pid else { try fail("window_not_found", "Window is unavailable to ScreenCaptureKit or no longer belongs to the app") }
                let filter = SCContentFilter(desktopIndependentWindow: window)
                let scale = CGFloat(filter.pointPixelScale)
                var width = window.frame.width * scale, height = window.frame.height * scale
                // H.264 encoders accept at most 4096 px; keep the long side within 3840.
                let limit = min(1, 3840 / max(width, height, 1))
                width *= limit; height *= limit
                let even = { (value: CGFloat) in max(2, Int(value) & ~1) }
                let configuration = SCStreamConfiguration()
                configuration.width = even(width); configuration.height = even(height)
                configuration.pixelFormat = kCVPixelFormatType_32BGRA
                configuration.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(fps))
                configuration.showsCursor = false
                configuration.capturesAudio = false
                configuration.ignoreShadowsSingleWindow = true
                configuration.queueDepth = 6
                pixelWidth = configuration.width; pixelHeight = configuration.height
                let stream = SCStream(filter: filter, configuration: configuration, delegate: self)
                try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
                if engine == .recordingOutput {
                    guard #available(macOS 15.0, *) else { try fail("recording_engine_unavailable", "SCRecordingOutput requires macOS 15") }
                    let output = SCRecordingOutputConfiguration()
                    output.outputURL = partialURL
                    output.outputFileType = .mp4
                    output.videoCodecType = .h264
                    let observer = RecordingOutputObserver()
                    let recorder = SCRecordingOutput(configuration: output, delegate: observer)
                    try stream.addRecordingOutput(recorder)
                    recordingOutput = recorder; recordingObserver = observer
                } else {
                    let writer = try AVAssetWriter(outputURL: partialURL, fileType: .mp4)
                    // Fragments keep everything up to the last second readable if the worker dies.
                    writer.movieFragmentInterval = CMTime(seconds: 1, preferredTimescale: 600)
                    let input = AVAssetWriterInput(mediaType: .video, outputSettings: [AVVideoCodecKey: AVVideoCodecType.h264,
                        AVVideoWidthKey: configuration.width, AVVideoHeightKey: configuration.height])
                    input.expectsMediaDataInRealTime = true
                    guard writer.canAdd(input) else { try fail("recording_writer_failed", "AVAssetWriter refused the H.264 video input") }
                    writer.add(input)
                    guard writer.startWriting() else { throw writer.error ?? Failure(code: "recording_writer_failed", message: "AVAssetWriter did not start") }
                    queue.sync { self.writer = writer; self.writerInput = input }
                }
                self.stream = stream
                try await stream.startCapture()
                signal.set(.success(()))
            } catch { signal.set(.failure(error)) }
        }
        guard recordingWait(Date().addingTimeInterval(12), { signal.result != nil }), let result = signal.result else {
            task.cancel(); cleanupAfterFailedStart()
            try fail("capture_timeout", "ScreenCaptureKit did not start recording within 12 seconds")
        }
        do {
            try result.get()
            ScreenCaptureConsent.shared.record(nil)
            state = "recording"
        } catch {
            cleanupAfterFailedStart()
            ScreenCaptureConsent.shared.record(error)
            if ScreenCaptureConsent.isDeclined(error) { throw ScreenCaptureConsent.failure }
            if let failure = error as? Failure { throw failure }
            try fail("recording_start_failed", (error as NSError).localizedDescription)
        }
    }
    private func cleanupAfterFailedStart() {
        state = "failed"; stoppedAt = Date()
        if let stream = stream { Task { try? await stream.stopCapture() } }
        queue.sync { writer?.cancelWriting() }
        try? FileManager.default.removeItem(at: partialURL)
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer buffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, CMSampleBufferIsValid(buffer),
              let attachments = CMSampleBufferGetSampleAttachmentsArray(buffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let raw = attachments.first?[.status] as? Int, let status = SCFrameStatus(rawValue: raw) else { return }
        lastFrameEvent = Date()
        let pts = CMSampleBufferGetPresentationTimeStamp(buffer)
        // An unchanged window yields idle frames without an image; they still advance the clock.
        guard status == .complete else { idleFrames += 1; fillSlots(through: slot(pts)); return }
        completeFrames += 1
        guard let image = CMSampleBufferGetImageBuffer(buffer) else { return }
        latestFrame = image
        guard engine == .assetWriter, accepting, let writer = writer, writer.status == .writing else { return }
        // A frame of another size than the input was configured for fails the whole writer.
        guard CVPixelBufferGetWidth(image) == pixelWidth, CVPixelBufferGetHeight(image) == pixelHeight else { droppedFrames += 1; return }
        // Never append a frame whose secure-field masks may be out of date (capture-privacy.md, item 21).
        guard ProcessInfo.processInfo.systemUptime - masksUptime <= Self.maskLifetime else { staleFrames += 1; return }
        if firstPTS == nil { writer.startSession(atSourceTime: .zero); firstPTS = pts }
        let target = slot(pts)
        if let last = lastSlot, target <= last { droppedFrames += 1; return }
        guard let copy = copyFrame(image) else { droppedFrames += 1; return }
        if !masks.isEmpty { CapturePrivacy.fill(copy, normalized: masks); maskedFrames += 1 }
        fillSlots(through: target - 1)
        if appendFrame(copy, slot: target) { previousFrame = copy; lastAppendUptime = ProcessInfo.processInfo.systemUptime; appendedFrames += 1 }
        else { droppedFrames += 1 }
    }
    // Constant frame rate. The software H.264 encoder of a macOS VM failed the whole session (-11800 /
    // -16341, 14 and 15) on ScreenCaptureKit's irregular frame times, also once snapped to 1/fps slots
    // with gaps; with every slot filled it never failed. Frames are copied because the stream reuses
    // its buffers and a repeated frame must keep its pixels. Confined to `queue`.
    private var lastSlot: Int64?
    private var previousFrame: CVPixelBuffer?
    private var repeatedFrames = 0
    private func slot(_ pts: CMTime) -> Int64 {
        guard let first = firstPTS, pts.isNumeric else { return lastSlot ?? 0 }
        let seconds = CMTimeGetSeconds(CMTimeSubtract(pts, first))
        guard seconds.isFinite, seconds >= 0, seconds < 86_400 else { return lastSlot ?? 0 }
        return Int64((seconds * Double(fps)).rounded())
    }
    private func appendFrame(_ frame: CVPixelBuffer, slot: Int64) -> Bool {
        guard let input = writerInput, writer?.status == .writing else { return false }
        var format: CMVideoFormatDescription?
        guard CMVideoFormatDescriptionCreateForImageBuffer(allocator: nil, imageBuffer: frame, formatDescriptionOut: &format) == noErr, let format = format else { return false }
        var timing = CMSampleTimingInfo(duration: CMTime(value: 1, timescale: CMTimeScale(fps)), presentationTimeStamp: CMTime(value: slot, timescale: CMTimeScale(fps)), decodeTimeStamp: .invalid)
        var sample: CMSampleBuffer?
        guard CMSampleBufferCreateReadyWithImageBuffer(allocator: nil, imageBuffer: frame, formatDescription: format, sampleTiming: &timing, sampleBufferOut: &sample) == noErr, let sample = sample else { return false }
        // Waits briefly rather than skipping: a skipped slot would make the timing irregular again.
        let deadline = Date().addingTimeInterval(0.5)
        while !input.isReadyForMoreMediaData, Date() < deadline { usleep(2000) }
        guard input.isReadyForMoreMediaData, input.append(sample) else { return false }
        lastSlot = slot
        return true
    }
    /// Repeats the previous frame in every slot up to `through`, at most ten seconds' worth at once.
    private func fillSlots(through target: Int64) {
        guard accepting, let previous = previousFrame, let last = lastSlot, target > last else { return }
        for fill in (last + 1)...min(target, last + Int64(fps * 10)) {
            guard appendFrame(previous, slot: fill) else { return }
            repeatedFrames += 1
        }
    }
    private func copyFrame(_ image: CVPixelBuffer) -> CVPixelBuffer? {
        var copy: CVPixelBuffer?
        guard CVPixelBufferCreate(nil, CVPixelBufferGetWidth(image), CVPixelBufferGetHeight(image), CVPixelBufferGetPixelFormatType(image),
                                  [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &copy) == kCVReturnSuccess, let copy = copy else { return nil }
        CVPixelBufferLockBaseAddress(image, .readOnly); CVPixelBufferLockBaseAddress(copy, [])
        defer { CVPixelBufferUnlockBaseAddress(copy, []); CVPixelBufferUnlockBaseAddress(image, .readOnly) }
        guard let source = CVPixelBufferGetBaseAddress(image), let destination = CVPixelBufferGetBaseAddress(copy) else { return nil }
        let rows = CVPixelBufferGetHeight(image), sourceRow = CVPixelBufferGetBytesPerRow(image), destinationRow = CVPixelBufferGetBytesPerRow(copy)
        for row in 0..<rows { memcpy(destination + row * destinationRow, source + row * sourceRow, min(sourceRow, destinationRow)) }
        return copy
    }
    /// A frame no older than `requested`: the first complete frame after it, or the latest complete
    /// frame once an idle frame after it shows the window has not changed since.
    func frame(after requested: Date, timeout: TimeInterval) -> CGImage? {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            let (event, buffer) = queue.sync { (lastFrameEvent, latestFrame) }
            if event > requested, let buffer = buffer {
                var image: CGImage?
                VTCreateCGImageFromCVPixelBuffer(buffer, options: nil, imageOut: &image)
                return image
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.01))
        }
        return nil
    }
    /// Main thread: rescans the recorded window for secure fields and hands the masks to the sample
    /// queue. Returns the never-capture reason when the app was added to the list.
    func refreshMasks() -> String? {
        if let reason = CapturePrivacy.exclusion(pid: pid) { return reason }
        let row = (CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(windowId)) as? [[String: Any]])?.first
        let bounds = (row?[kCGWindowBounds as String] as? [String: Any]).flatMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) } ?? .zero
        guard bounds.width > 0, bounds.height > 0 else { return nil }
        let (scan, axFrame) = CapturePrivacy.scanWindow(pid: pid, windowId: windowId, captureBounds: bounds, timeLimit: 0.1)
        let origin = axFrame?.origin ?? bounds.origin
        let normalized = scan.regions.map { rect in
            CGRect(x: (rect.minX - origin.x) / bounds.width, y: (rect.minY - origin.y) / bounds.height,
                   width: rect.width / bounds.width, height: rect.height / bounds.height)
        }.filter { $0.intersects(CGRect(x: 0, y: 0, width: 1, height: 1)) }
        let now = ProcessInfo.processInfo.systemUptime
        queue.async { [self] in
            masks = normalized; masksUptime = now; scans += 1
            maxRegions = max(maxRegions, normalized.count)
            if !scan.complete { incompleteScans += 1; lastScanReason = scan.reason }
        }
        return nil
    }
    func stream(_ stream: SCStream, didStopWithError error: Error) {
        let nsError = error as NSError
        let reason = nsError.domain == SCStreamErrorDomain && nsError.code == -3817 ? "user_stopped_sharing" : "stream_stopped"
        DispatchQueue.main.async { self.onStreamStopped?(self, reason) }
    }

    var currentBytes: Int64 {
        if let bytes = finalBytes { return bytes }
        if #available(macOS 15.0, *), let output = recordingOutput as? SCRecordingOutput { return Int64(output.recordedFileSize) }
        return (try? FileManager.default.attributesOfItem(atPath: partialURL.path)[.size] as? NSNumber)?.int64Value ?? 0
    }
    /// The reason the recording must stop now, if a bound was reached.
    func exceededBound() -> String? {
        guard state == "recording" else { return nil }
        if ProcessInfo.processInfo.systemUptime - startedUptime >= maxDuration { return "max_duration" }
        if currentBytes >= maxBytes { return "max_bytes" }
        return nil
    }

    /// Stops capture and finalizes the file within `timeout` on the main thread.
    func finish(reason: String, timeout: TimeInterval = 8) {
        guard isActive else { return }
        state = "finishing"; stopReason = reason
        let deadline = Date().addingTimeInterval(timeout)
        var outcome: Result<Void, Error> = .failure(Failure(code: "recording_finish_timeout", message: "The recording was not finalized in time; the partial file was kept"))
        if engine == .assetWriter {
            let done = RecordingSignal()
            queue.async { [self] in
                accepting = false
                guard let writer = writer, let input = writerInput, writer.status == .writing, firstPTS != nil, let last = lastSlot else {
                    // A writer that failed after frames were appended is an encoder failure, not a missing frame.
                    if let failed = self.writer, failed.status == .failed {
                        let error = failed.error as NSError?
                        let underlying = (error?.userInfo[NSUnderlyingErrorKey] as? NSError).map { " (\($0.domain) \($0.code))" } ?? ""
                        failed.cancelWriting()
                        done.set(.failure(Failure(code: "recording_writer_failed", message: "AVAssetWriter failed while recording: \(error?.localizedDescription ?? "unknown error") [\(error?.domain ?? "") \(error?.code ?? 0)]\(underlying)")))
                        return
                    }
                    let detail = self.writer?.error?.localizedDescription ?? "ScreenCaptureKit delivered no complete frame of the window"
                    self.writer?.cancelWriting()
                    done.set(.failure(Failure(code: "recording_no_frames", message: detail)))
                    return
                }
                // Hold the last frame until the stop time (in whole slots), so an unchanged window keeps
                // its duration.
                let held = max(0, ProcessInfo.processInfo.systemUptime - lastAppendUptime)
                accepting = true
                fillSlots(through: last + Int64((held * Double(fps)).rounded()))
                accepting = false
                input.markAsFinished()
                let end = CMTime(value: (lastSlot ?? last) + 1, timescale: CMTimeScale(fps))
                writer.endSession(atSourceTime: end)
                recordedSeconds = CMTimeGetSeconds(end)
                writer.finishWriting {
                    done.set(writer.status == .completed ? .success(()) : .failure(writer.error ?? Failure(code: "recording_writer_failed", message: "AVAssetWriter did not complete")))
                }
            }
            if recordingWait(deadline, { done.result != nil }), let result = done.result { outcome = result }
            stopStream(deadline)
        } else if #available(macOS 15.0, *), let output = recordingOutput as? SCRecordingOutput, let observer = recordingObserver as? RecordingOutputObserver, let stream = stream {
            recordedSeconds = CMTimeGetSeconds(output.recordedDuration)
            do { try stream.removeRecordingOutput(output) } catch { observer.finished.set(.failure(error)) }
            // Removing the output finalizes the file; stopping the stream also does if it did not.
            if !recordingWait(min(deadline, Date().addingTimeInterval(4)), { observer.finished.result != nil }) {
                stopStream(deadline)
                _ = recordingWait(deadline) { observer.finished.result != nil }
            }
            if let result = observer.finished.result { outcome = result }
            stopStream(deadline)
        }
        stoppedAt = Date()
        do {
            try outcome.get()
            let size = (try? FileManager.default.attributesOfItem(atPath: partialURL.path)[.size] as? NSNumber)?.int64Value ?? 0
            guard size > 0 else { try fail("recording_empty", "The finalized recording is empty") }
            guard !FileManager.default.fileExists(atPath: finalURL.path) else { try fail("recording_output_exists", "A file appeared at the recording path; the partial file was kept") }
            try FileManager.default.moveItem(at: partialURL, to: finalURL)
            finalBytes = size
            state = "finished"
        } catch {
            state = "failed"
            failure = error as? Failure ?? Failure(code: "recording_failed", message: (error as NSError).localizedDescription)
        }
    }
    private var streamStopped = false
    private func stopStream(_ deadline: Date) {
        guard !streamStopped, let stream = stream else { return }
        streamStopped = true
        let done = RecordingSignal()
        Task.detached { try? await stream.stopCapture(); done.set(.success(())) }
        _ = recordingWait(min(deadline, Date().addingTimeInterval(2)), { done.result != nil })
    }

    var json: [String: Any] {
        let format = ISO8601DateFormatter()
        let frames: [String: Any] = queue.sync {
            ["complete": completeFrames, "idle": idleFrames, "appended": appendedFrames, "repeated": repeatedFrames, "dropped": droppedFrames]
        }
        var row: [String: Any] = ["recordingId": id, "state": state, "engine": engine.rawValue, "pid": Int(pid), "bundleId": bundleId,
            "windowId": windowId, "path": state == "finished" ? finalURL.path : partialURL.path, "finalPath": finalURL.path,
            "startedAt": format.string(from: startedAt), "maxDurationMs": Int(maxDuration * 1000), "maxBytes": maxBytes, "fps": fps,
            "pixelWidth": pixelWidth, "pixelHeight": pixelHeight, "bytes": currentBytes,
            "elapsedMs": Int(((stoppedAt ?? Date()).timeIntervalSince(startedAt)) * 1000)]
        if engine == .assetWriter { row["frames"] = frames } else { row["frames"] = ["complete": frames["complete"] ?? 0, "idle": frames["idle"] ?? 0] }
        var redaction: [String: Any] = queue.sync {
            ["maskedFrames": maskedFrames, "staleFramesSkipped": staleFrames, "maxRegions": maxRegions, "scans": scans, "incompleteScans": incompleteScans,
             "currentRegions": masks.count, "fill": CapturePrivacy.fillHex]
        }
        if let reason = queue.sync(execute: { lastScanReason }) { redaction["lastIncompleteReason"] = reason }
        row["redactions"] = redaction["maxRegions"]
        row["redaction"] = redaction
        if #available(macOS 15.0, *), let observer = recordingObserver as? RecordingOutputObserver { row["recordingStarted"] = observer.started.result != nil }
        if let seconds = recordedSeconds, seconds.isFinite { row["recordedMs"] = Int(seconds * 1000) }
        if let reason = stopReason { row["stopReason"] = reason }
        if let stopped = stoppedAt { row["stoppedAt"] = format.string(from: stopped) }
        if let failure = failure { row["error"] = ["code": failure.code, "message": failure.message] }
        return row
    }
}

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
        installLifecycleHooks()
        // Masks exist before the first frame can be appended.
        _ = recording.refreshMasks()
        do { try recording.start() } catch { releaseIfIdle(); throw error }
        recordings[recording.id] = recording
        order.append(recording.id)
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
