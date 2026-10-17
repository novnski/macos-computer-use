import AppKit
import ScreenCaptureKit
import CoreMedia

final class CaptureResult: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: Result<WindowCapture, Error>?
    func set(_ value: Result<WindowCapture, Error>) { lock.lock(); stored = value; lock.unlock() }
    func get() -> Result<WindowCapture, Error>? { lock.lock(); defer { lock.unlock() }; return stored }
}

/// One window capture at full pixel density. Callers encode (and scale) only what they return.
struct CapturedFrame {
    var image: CGImage
    let windowId: Int
    let pid: pid_t
    let bounds: CGRect
    let pixelWidth: Int
    let pixelHeight: Int
    let capturedAt: Date
    /// Secure-field frames filled in `image`, in screen points, and how they were found
    /// (CapturePrivacy.swift).
    var redactedRegions: [CGRect] = []
    var redaction: [String: Any]? = nil
    /// Set for a whole-display capture (DisplayCapture.swift); `windowId` is then 0.
    var displayId: Int? = nil
    /// Apps whose windows a display capture drew; zoom re-checks them against the never-capture list.
    var pids: [pid_t] = []
    /// Extra metadata returned with the image (the drawn windows of a display capture).
    var extra: [String: Any] = [:]
}

final class ImageResult: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: Result<CapturedFrame, Error>?
    func set(_ value: Result<CapturedFrame, Error>) { lock.lock(); stored = value; lock.unlock() }
    func get() -> Result<CapturedFrame, Error>? { lock.lock(); defer { lock.unlock() }; return stored }
}

/// What ScreenCaptureKit itself last answered. CGPreflightScreenCaptureAccess() reads the stored grant,
/// which stays true while macOS shows its periodic confirmation ("…requesting to bypass the system
/// private window picker…"); until the user answers it ScreenCaptureKit refuses with userDeclined.
/// Only real capture calls and explicit rechecks update this; nothing polls ScreenCaptureKit.
final class ScreenCaptureConsent {
    static let shared = ScreenCaptureConsent()
    enum State: String { case unknown, ok, declined }
    struct Snapshot: Equatable {
        var state: State
        /// The last check ended without an answer (timeout or an unrelated error): not a confirmation.
        var unconfirmed: Bool
    }
    private(set) var state: State = .unknown
    /// "ok", "declined", "timeout" or "error" for the most recent capture call or check.
    private(set) var lastOutcome: String?
    private(set) var declinedSince: Date?
    private(set) var checkedAt: Date?
    private(set) var detail: String?
    private(set) var checking = false
    private var waiting: [(Snapshot) -> Void] = []
    var snapshot: Snapshot { Snapshot(state: state, unconfirmed: state != .ok && (lastOutcome == "timeout" || lastOutcome == "error")) }
    static func isDeclined(_ error: Error) -> Bool {
        let error = error as NSError
        return error.domain == SCStreamErrorDomain && error.code == SCStreamError.Code.userDeclined.rawValue
    }
    static let failure = Failure(code: "screen_recording_consent_required", message: "macOS is asking the user to confirm Screen Recording for macOS Computer Use Worker (\"bypass the system private window picker\"). Ask the user to answer that prompt or check System Settings > Privacy & Security > Screen & System Audio Recording; do not retry capture until they have.")
    /// Records a ScreenCaptureKit outcome (nil = success) on the main thread. Other errors (window
    /// gone, encoding) say nothing about consent and do not change the state.
    func record(_ error: Error?) {
        checkedAt = Date()
        guard let error = error else { state = .ok; lastOutcome = "ok"; declinedSince = nil; detail = nil; return }
        guard ScreenCaptureConsent.isDeclined(error) else { lastOutcome = "error"; detail = (error as NSError).localizedDescription; return }
        if state != .declined { declinedSince = Date() }
        state = .declined; lastOutcome = "declined"; detail = (error as NSError).localizedDescription
    }
    /// One bounded check through the call macOS actually gates: listing shareable content still
    /// succeeds while the confirmation is pending, so this takes a single 2×2-pixel screenshot of the
    /// main display and discards it. Never a stream. Concurrent requests share the running check.
    /// A timeout leaves the state unchanged and is reported as "timeout", never as success. Completion
    /// runs through the main run loop, so callers that wait by spinning it are answered.
    func recheck(timeout: TimeInterval = 4, completion: @escaping (Snapshot) -> Void) {
        guard CGPreflightScreenCaptureAccess() else { completion(snapshot); return }
        waiting.append(completion)
        if checking { return }
        checking = true
        var finished = false
        let finish: (Error?, Bool) -> Void = { [weak self] error, timedOut in
            guard let self = self, !finished else { return }
            finished = true
            if timedOut { self.checkedAt = Date(); self.lastOutcome = "timeout" } else { self.record(error) }
            self.checking = false
            let callbacks = self.waiting; self.waiting = []
            for callback in callbacks { callback(self.snapshot) }
        }
        let onMain: (@escaping () -> Void) -> Void = { body in RunLoop.main.perform(inModes: [.common], block: body); CFRunLoopWakeUp(CFRunLoopGetMain()) }
        Task.detached {
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
                guard let display = content.displays.first else { throw Failure(code: "no_display", message: "No display is available to ScreenCaptureKit") }
                let configuration = SCStreamConfiguration()
                configuration.width = 2; configuration.height = 2; configuration.showsCursor = false; configuration.capturesAudio = false
                _ = try await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(display: display, excludingWindows: []), configuration: configuration)
                onMain { finish(nil, false) }
            }
            catch { onMain { finish(error, false) } }
        }
        let timer = Timer(timeInterval: timeout, repeats: false) { _ in finish(nil, true) }
        RunLoop.main.add(timer, forMode: .common)
    }
    var json: [String: Any] {
        var row: [String: Any] = ["state": state.rawValue, "checking": checking, "unconfirmed": snapshot.unconfirmed]
        let format = ISO8601DateFormatter()
        if let outcome = lastOutcome { row["lastOutcome"] = outcome }
        if let since = declinedSince { row["declinedSince"] = format.string(from: since) }
        if let checked = checkedAt { row["checkedAt"] = format.string(from: checked) }
        if let detail = detail { row["detail"] = detail }
        return row
    }
}

final class WindowCapture: NSObject, SCStreamOutput, SCStreamDelegate {
    var stream: SCStream?
    var onStop: ((Bool) -> Void)?
    var intentionalStop = false
    // Frames are not used: screenshots are captured on demand. The stream keeps the macOS sharing
    // indicator visible for the task and reports when the user stops sharing.
    func stream(_ stream: SCStream, didOutputSampleBuffer buffer: CMSampleBuffer, of type: SCStreamOutputType) {}
    func stream(_ stream: SCStream, didStopWithError error: Error) {
        if !intentionalStop {
            let stoppedByUser = (error as NSError).domain == SCStreamErrorDomain && (error as NSError).code == -3817
            DispatchQueue.main.async { self.onStop?(stoppedByUser) }
        }
    }
}

final class CaptureManager {
    private var sessions: [Int: WindowCapture] = [:]
    var onUserStop: (() -> Void)?
    var count: Int { sessions.count }
    func ensure(_ windowId: Int) throws {
        if sessions[windowId] != nil { return }
        // A recording of this window already keeps the sharing indicator up; a second stream on
        // the window would break the recording (see SessionRecordings.recording(windowId:)).
        if SessionRecordings.shared.recording(windowId: windowId) != nil { return }
        guard CGPreflightScreenCaptureAccess() else { try fail("screen_recording_permission_required", "Screen Recording permission is required for window capture and its macOS sharing indicator") }
        let result = CaptureResult()
        let stopped: (Bool) -> Void = { [weak self] user in self?.sessions.removeValue(forKey: windowId); if user { self?.onUserStop?() } }
        let task = Task.detached {
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
                guard let window = content.windows.first(where: { $0.windowID == UInt32(windowId) }) else { try fail("window_not_found", "Window is unavailable to ScreenCaptureKit") }
                let filter = SCContentFilter(desktopIndependentWindow: window)
                let configuration = SCStreamConfiguration()
                configuration.width = max(1, Int(window.frame.width * CGFloat(filter.pointPixelScale)))
                configuration.height = max(1, Int(window.frame.height * CGFloat(filter.pointPixelScale)))
                configuration.showsCursor = false
                configuration.capturesAudio = false
                configuration.ignoreShadowsSingleWindow = true
                configuration.minimumFrameInterval = CMTime(value: 1, timescale: 1)
                configuration.queueDepth = 2
                let session = WindowCapture()
                let stream = SCStream(filter: filter, configuration: configuration, delegate: session)
                session.stream = stream
                session.onStop = stopped
                try stream.addStreamOutput(session, type: .screen, sampleHandlerQueue: DispatchQueue(label: "macos-computer-use.capture.\(windowId)"))
                try await stream.startCapture()
                if Task.isCancelled { session.intentionalStop = true; try? await stream.stopCapture(); return }
                result.set(.success(session))
            } catch { result.set(.failure(error)) }
        }
        let deadline = Date().addingTimeInterval(12)
        while result.get() == nil, Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.01)) }
        guard let completed = result.get() else { task.cancel(); try fail("capture_timeout", "ScreenCaptureKit did not start within 12 seconds") }
        do { sessions[windowId] = try completed.get(); ScreenCaptureConsent.shared.record(nil) }
        catch { ScreenCaptureConsent.shared.record(error); if ScreenCaptureConsent.isDeclined(error) { throw ScreenCaptureConsent.failure }; throw error }
    }
    /// Captures the window's current pixels at its current size. The long-lived stream only keeps the
    /// macOS sharing indicator up for the task; its cached frame can predate the last action and keeps
    /// the size the window had when the stream started.
    func capture(_ windowId: Int, timeout: TimeInterval = 8) throws -> CapturedFrame {
        guard timeout > 0 else { try fail("capture_timeout", "The capture budget was exhausted before a screenshot could start") }
        if let recording = SessionRecordings.shared.recording(windowId: windowId) {
            let requested = Date()
            guard let image = recording.frame(after: requested, timeout: min(timeout, 2)) else {
                try fail("capture_timeout", "The window's running recording delivered no current frame within the capture budget")
            }
            let row = (CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(windowId)) as? [[String: Any]])?.first
            let bounds = (row?[kCGWindowBounds as String] as? [String: Any]).flatMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) } ?? .zero
            return CapturedFrame(image: image, windowId: windowId, pid: recording.pid, bounds: bounds,
                                 pixelWidth: image.width, pixelHeight: image.height, capturedAt: Date())
        }
        try? ensure(windowId)
        let result = ImageResult()
        let task = Task.detached {
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
                guard let window = content.windows.first(where: { $0.windowID == UInt32(windowId) }) else { try fail("window_not_found", "Window is unavailable to ScreenCaptureKit") }
                let filter = SCContentFilter(desktopIndependentWindow: window)
                let configuration = SCStreamConfiguration()
                configuration.width = max(1, Int(window.frame.width * CGFloat(filter.pointPixelScale)))
                configuration.height = max(1, Int(window.frame.height * CGFloat(filter.pointPixelScale)))
                configuration.showsCursor = false
                configuration.capturesAudio = false
                configuration.ignoreShadowsSingleWindow = true
                let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
                result.set(.success(CapturedFrame(image: image, windowId: windowId,
                    pid: window.owningApplication?.processID ?? 0, bounds: window.frame,
                    pixelWidth: image.width, pixelHeight: image.height, capturedAt: Date())))
            } catch { result.set(.failure(error)) }
        }
        let deadline = Date().addingTimeInterval(min(8, timeout))
        while result.get() == nil, Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.01)) }
        guard let completed = result.get() else { task.cancel(); try fail("capture_timeout", "ScreenCaptureKit did not return the window image within the capture budget") }
        do { let frame = try completed.get(); ScreenCaptureConsent.shared.record(nil); return frame }
        catch { ScreenCaptureConsent.shared.record(error); if ScreenCaptureConsent.isDeclined(error) { throw ScreenCaptureConsent.failure }; throw error }
    }
    func stopAll() {
        stop(windowIds: Set(sessions.keys))
    }
    func stop(windowIds: Set<Int>) {
        let current = windowIds.compactMap { sessions.removeValue(forKey: $0) }
        for session in current {
            session.intentionalStop = true
            Task { try? await session.stream?.stopCapture() }
        }
    }
}
