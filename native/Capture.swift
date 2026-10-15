import AppKit
import ScreenCaptureKit
import CoreMedia
import CoreImage

final class CaptureResult: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: Result<WindowCapture, Error>?
    func set(_ value: Result<WindowCapture, Error>) { lock.lock(); stored = value; lock.unlock() }
    func get() -> Result<WindowCapture, Error>? { lock.lock(); defer { lock.unlock() }; return stored }
}

final class WindowCapture: NSObject, SCStreamOutput, SCStreamDelegate {
    var stream: SCStream?
    private let lock = NSLock()
    private var frame: CVPixelBuffer?
    var onStop: ((Bool) -> Void)?
    var intentionalStop = false
    func stream(_ stream: SCStream, didOutputSampleBuffer buffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, buffer.isValid, let image = buffer.imageBuffer else { return }
        lock.lock(); frame = image; lock.unlock()
    }
    func stream(_ stream: SCStream, didStopWithError error: Error) {
        if !intentionalStop {
            let stoppedByUser = (error as NSError).domain == SCStreamErrorDomain && (error as NSError).code == -3817
            DispatchQueue.main.async { self.onStop?(stoppedByUser) }
        }
    }
    func png() -> Data? {
        lock.lock(); let current = frame; lock.unlock()
        guard let current = current else { return nil }
        let image = CIImage(cvPixelBuffer: current)
        guard let cg = CIContext().createCGImage(image, from: image.extent) else { return nil }
        return NSBitmapImageRep(cgImage: cg).representation(using: .png, properties: [:])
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
                configuration.minimumFrameInterval = CMTime(value: 1, timescale: 5)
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
    func screenshot(_ windowId: Int) throws -> Data {
        try ensure(windowId)
        let deadline = Date().addingTimeInterval(3)
        while Date() < deadline {
            if let data = sessions[windowId]?.png() { return data }
            RunLoop.current.run(until: Date().addingTimeInterval(0.02))
        }
        try fail("capture_empty", "ScreenCaptureKit has not supplied a valid window frame")
    }
    func stopAll() {
        let current = Array(sessions.values)
        sessions.removeAll()
        for session in current {
            session.intentionalStop = true
            Task { try? await session.stream?.stopCapture() }
        }
    }
}

final class UserInputMonitor {
    private var tap: CFMachPort?
    private var source: CFRunLoopSource?
    private(set) var movements = 0
    var available: Bool { tap != nil }
    init() {
        let mask = (CGEventMask(1) << CGEventType.mouseMoved.rawValue) | (CGEventMask(1) << CGEventType.leftMouseDragged.rawValue) | (CGEventMask(1) << CGEventType.rightMouseDragged.rawValue)
        tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly, eventsOfInterest: mask, callback: { _, type, event, context in
            if let context = context {
                let monitor = Unmanaged<UserInputMonitor>.fromOpaque(context).takeUnretainedValue()
                if type == .tapDisabledByTimeout, let tap = monitor.tap { CGEvent.tapEnable(tap: tap, enable: true) }
                if event.getIntegerValueField(.eventSourceUnixProcessID) != Int64(getpid()) { monitor.movements += 1 }
            }
            return Unmanaged.passUnretained(event)
        }, userInfo: Unmanaged.passUnretained(self).toOpaque())
        if let tap = tap {
            source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
            if let source = source { CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes) }
        }
    }
    deinit {
        if let source = source { CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes) }
        if let tap = tap { CFMachPortInvalidate(tap) }
    }
}
