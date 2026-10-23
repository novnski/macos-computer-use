import AppKit
import AVFoundation
import CoreMedia
import ScreenCaptureKit
import VideoToolbox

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
    let queue: DispatchQueue
    var writer: AVAssetWriter?
    var writerInput: AVAssetWriterInput?
    var firstPTS: CMTime?
    var lastAppendUptime: TimeInterval = 0
    var accepting = true
    private var completeFrames = 0, idleFrames = 0, appendedFrames = 0, droppedFrames = 0
    /// The newest complete frame and when any frame (complete or idle) last arrived, so screenshots
    /// of a recorded window come from this stream instead of a second one.
    var latestFrame: CVPixelBuffer?
    var lastFrameEvent = Date.distantPast
    // macOS 15+: SCRecordingOutput and its observer, untyped for the 14.2 deployment target.
    private var recordingOutput: AnyObject?
    private var recordingObserver: AnyObject?
    /// Secure-field frames as fractions of the window (CapturePrivacy.swift), refreshed from the main
    /// thread; a frame is appended only while they are fresh. Confined to `queue`.
    var masks: [CGRect] = []
    var masksUptime: TimeInterval = 0
    var maskedFrames = 0, staleFrames = 0, maxRegions = 0, scans = 0, incompleteScans = 0
    var lastScanReason: String?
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
        if appendFrame(copy, slot: target) { previousFrame = copy; appendedFrames += 1 }
        else { droppedFrames += 1 }
    }
    // Constant frame rate. The software H.264 encoder of a macOS VM failed the whole session (-11800 /
    // -16341, 14 and 15) on ScreenCaptureKit's irregular frame times, also once snapped to 1/fps slots
    // with gaps; with every slot filled it never failed. Frames are copied because the stream reuses
    // its buffers and a repeated frame must keep its pixels. Confined to `queue`.
    var lastSlot: Int64?
    var previousFrame: CVPixelBuffer?
    var repeatedFrames = 0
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
