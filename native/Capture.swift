import AppKit
import ScreenCaptureKit
import CoreMedia

final class CaptureResult: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: Result<WindowCapture, Error>?
    func set(_ value: Result<WindowCapture, Error>) { lock.lock(); stored = value; lock.unlock() }
    func get() -> Result<WindowCapture, Error>? { lock.lock(); defer { lock.unlock() }; return stored }
}

final class ImageResult: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: Result<Data, Error>?
    func set(_ value: Result<Data, Error>) { lock.lock(); stored = value; lock.unlock() }
    func get() -> Result<Data, Error>? { lock.lock(); defer { lock.unlock() }; return stored }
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
                try stream.addStreamOutput(session, type: .screen, sampleHandlerQueue: DispatchQueue(label: "desktop-use.capture.\(windowId)"))
                try await stream.startCapture()
                if Task.isCancelled { session.intentionalStop = true; try? await stream.stopCapture(); return }
                result.set(.success(session))
            } catch { result.set(.failure(error)) }
        }
        let deadline = Date().addingTimeInterval(12)
        while result.get() == nil, Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.01)) }
        guard let completed = result.get() else { task.cancel(); try fail("capture_timeout", "ScreenCaptureKit did not start within 12 seconds") }
        sessions[windowId] = try completed.get()
    }
    /// Captures the window's current pixels at its current size. The long-lived stream only keeps the
    /// macOS sharing indicator up for the task; its cached frame can predate the last action and keeps
    /// the size the window had when the stream started.
    func screenshot(_ windowId: Int) throws -> Data {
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
                guard let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else { try fail("capture_encode_failed", "Could not encode the window image") }
                result.set(.success(png))
            } catch { result.set(.failure(error)) }
        }
        let deadline = Date().addingTimeInterval(8)
        while result.get() == nil, Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.01)) }
        guard let completed = result.get() else { task.cancel(); try fail("capture_timeout", "ScreenCaptureKit did not return the window image within 8 seconds") }
        return try completed.get()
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
