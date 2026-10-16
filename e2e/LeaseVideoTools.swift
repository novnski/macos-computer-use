import AppKit
import AVFoundation
import CoreImage

// Test-side helpers for e2e/lease-video.ts; they run in their own process.
//   probe <file.mp4> <frames-dir>  Decode every video frame with AVFoundation (no ffprobe) and
//                                  report duration, size, frame count and how much frames change.
//   hid-move <ms> <interval-ms>    Post zero-distance pointer moves at the HID tap: OS-delivered
//                                  pointer input from another process (not physical hardware); the
//                                  pointer does not move.
//   idle                           Seconds since HID-level input, as the lease measures it.
func emit(_ value: [String: Any]) {
    let data = (try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])) ?? Data("{}".utf8)
    print(String(decoding: data, as: UTF8.self))
}
let arguments = CommandLine.arguments
switch arguments.dropFirst().first {
case "idle":
    let pointer: [CGEventType] = [.mouseMoved, .leftMouseDown, .leftMouseUp, .rightMouseDown, .leftMouseDragged, .scrollWheel]
    let keys: [CGEventType] = [.keyDown, .keyUp, .flagsChanged]
    let idle = { (types: [CGEventType]) in types.map { CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: $0) }.min() ?? -1 }
    emit(["seconds": idle(pointer + keys), "pointerSeconds": idle(pointer)])
case "hid-move":
    guard arguments.count == 4, let duration = Double(arguments[2]), let interval = Double(arguments[3]) else { exit(2) }
    let end = Date().addingTimeInterval(duration / 1000)
    var posted = 0
    while Date() < end {
        let here = CGEvent(source: nil)?.location ?? .zero
        CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: here, mouseButton: .left)?.post(tap: .cghidEventTap)
        posted += 1
        usleep(useconds_t(interval * 1000))
    }
    emit(["posted": posted])
case "probe":
    guard arguments.count == 4 else { exit(2) }
    let url = URL(fileURLWithPath: arguments[2])
    let framesDirectory = URL(fileURLWithPath: arguments[3], isDirectory: true)
    try? FileManager.default.createDirectory(at: framesDirectory, withIntermediateDirectories: true)
    final class Box: @unchecked Sendable { var row: [String: Any] = [:] }
    let box = Box()
    let done = DispatchSemaphore(value: 0)
    Task.detached {
        var result: [String: Any] = ["path": url.path]
        defer { box.row = result; done.signal() }
        do {
            let asset = AVURLAsset(url: url)
            let duration = try await asset.load(.duration)
            let playable = try await asset.load(.isPlayable)
            let tracks = try await asset.loadTracks(withMediaType: .video)
            result["durationSeconds"] = CMTimeGetSeconds(duration)
            result["playable"] = playable
            result["videoTracks"] = tracks.count
            guard let track = tracks.first else { result["error"] = "no video track"; return }
            let size = try await track.load(.naturalSize)
            result["width"] = Int(size.width); result["height"] = Int(size.height)
            let reader = try AVAssetReader(asset: asset)
            let output = AVAssetReaderTrackOutput(track: track, outputSettings: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA])
            reader.add(output)
            guard reader.startReading() else { result["error"] = reader.error?.localizedDescription ?? "reader failed"; return }
            var count = 0, changes = 0
            var previous: [UInt8]?
            var first: [UInt8]?, last: [UInt8]?
            var firstImage: CGImage?, lastImage: CGImage?
            let context = CIContext()
            while let sample = output.copyNextSampleBuffer() {
                guard let buffer = CMSampleBufferGetImageBuffer(sample) else { continue }
                count += 1
                CVPixelBufferLockBaseAddress(buffer, .readOnly)
                let width = CVPixelBufferGetWidth(buffer), height = CVPixelBufferGetHeight(buffer)
                let stride = CVPixelBufferGetBytesPerRow(buffer)
                var thumb: [UInt8] = []
                if let base = CVPixelBufferGetBaseAddress(buffer)?.assumingMemoryBound(to: UInt8.self) {
                    for y in 0..<24 { for x in 0..<24 {
                        let pixel = base + (y * height / 24) * stride + (x * width / 24) * 4
                        thumb.append(UInt8((Int(pixel[0]) + Int(pixel[1]) + Int(pixel[2])) / 3))
                    } }
                }
                CVPixelBufferUnlockBaseAddress(buffer, .readOnly)
                if let previous = previous, previous != thumb { changes += 1 }
                previous = thumb
                let image = context.createCGImage(CIImage(cvPixelBuffer: buffer), from: CGRect(x: 0, y: 0, width: width, height: height))
                if first == nil { first = thumb; firstImage = image }
                last = thumb; lastImage = image
            }
            result["readerStatus"] = reader.status == .completed ? "completed" : "status-\(reader.status.rawValue)"
            result["decodedFrames"] = count
            result["changedFrames"] = changes
            if let first = first, let last = last {
                result["firstLastMeanDifference"] = Double(zip(first, last).map { abs(Int($0) - Int($1)) }.reduce(0, +)) / Double(max(first.count, 1))
            }
            for (name, image) in [("first", firstImage), ("last", lastImage)] {
                guard let image = image, let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else { continue }
                let file = framesDirectory.appendingPathComponent("\(url.deletingPathExtension().lastPathComponent)-\(name).png")
                try? png.write(to: file)
                result["\(name)Frame"] = file.path
            }
        } catch { result["error"] = String(describing: error) }
    }
    done.wait()
    emit(box.row)
default:
    exit(2)
}
