import AppKit
import AVFoundation
import CoreMedia
import ScreenCaptureKit
import VideoToolbox

// Frame writer and secure-frame refresh share the recording's existing serial queue.
extension SessionRecording {
    func slot(_ pts: CMTime) -> Int64 {
        guard let first = firstPTS, pts.isNumeric else { return lastSlot ?? 0 }
        let seconds = CMTimeGetSeconds(CMTimeSubtract(pts, first))
        guard seconds.isFinite, seconds >= 0, seconds < 86_400 else { return lastSlot ?? 0 }
        return Int64((seconds * Double(fps)).rounded())
    }
    func appendFrame(_ frame: CVPixelBuffer, slot: Int64) -> Bool {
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
        // Idle slots are already encoded time. Stop may hold only the time after
        // the latest append, otherwise it counts the same idle interval twice.
        lastAppendUptime = ProcessInfo.processInfo.systemUptime
        return true
    }
    /// Repeats the previous frame in every slot up to `through`, at most ten seconds' worth at once.
    func fillSlots(through target: Int64) {
        guard accepting, let previous = previousFrame, let last = lastSlot, target > last else { return }
        for fill in (last + 1)...min(target, last + Int64(fps * 10)) {
            guard appendFrame(previous, slot: fill) else { return }
            repeatedFrames += 1
        }
    }
    func copyFrame(_ image: CVPixelBuffer) -> CVPixelBuffer? {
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
}
