import AppKit
import AVFoundation
import CoreImage

// VM test-side evidence: decode every actual H.264 frame, verify its complete secure rectangle,
// retain first/last PNGs and exact frame timestamps, and report video/audio track counts.
guard CommandLine.arguments.count == 4,
      let query = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[2]))) as? [String: Int],
      let x = query["x"], let y = query["y"], let width = query["width"], let height = query["height"] else { exit(2) }
let video = URL(fileURLWithPath: CommandLine.arguments[1])
let directory = URL(fileURLWithPath: CommandLine.arguments[3], isDirectory: true)
try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
let done = DispatchSemaphore(value: 0)
Task.detached {
    var result: [String: Any] = [:]
    defer {
        let data = (try? JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])) ?? Data("{}".utf8)
        FileHandle.standardOutput.write(data)
        done.signal()
    }
    do {
        let asset = AVURLAsset(url: video)
        let tracks = try await asset.loadTracks(withMediaType: .video)
        result["audioTracks"] = try await asset.loadTracks(withMediaType: .audio).count
        result["videoTracks"] = tracks.count
        result["playable"] = try await asset.load(.isPlayable)
        result["durationSeconds"] = CMTimeGetSeconds(try await asset.load(.duration))
        guard let track = tracks.first else { result["error"] = "missing_video_track"; return }
        let reader = try AVAssetReader(asset: asset)
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA])
        reader.add(output)
        guard reader.startReading() else { result["error"] = "reader_start_failed"; return }
        var frames: [[String: Any]] = []
        var lastImage: CGImage?
        let context = CIContext()
        while let sample = output.copyNextSampleBuffer() {
            guard let buffer = CMSampleBufferGetImageBuffer(sample) else { result["error"] = "frame_missing_pixels"; return }
            CVPixelBufferLockBaseAddress(buffer, .readOnly)
            let pixelWidth = CVPixelBufferGetWidth(buffer), pixelHeight = CVPixelBufferGetHeight(buffer)
            let stride = CVPixelBufferGetBytesPerRow(buffer)
            guard let base = CVPixelBufferGetBaseAddress(buffer)?.assumingMemoryBound(to: UInt8.self),
                  x >= 0, y >= 0, width > 0, height > 0, x + width <= pixelWidth, y + height <= pixelHeight else {
                CVPixelBufferUnlockBaseAddress(buffer, .readOnly); result["error"] = "invalid_mask_geometry"; return
            }
            var low = [255, 255, 255], high = [0, 0, 0], green = 0
            for row in 0..<pixelHeight { for column in 0..<pixelWidth {
                let pixel = base + row * stride + column * 4
                if Int(pixel[1]) > 140, Int(pixel[0]) < 110, Int(pixel[2]) < 50 { green += 1 }
                if column >= x, column < x + width, row >= y, row < y + height {
                    let rgb = [Int(pixel[2]), Int(pixel[1]), Int(pixel[0])]
                    for channel in 0..<3 { low[channel] = min(low[channel], rgb[channel]); high[channel] = max(high[channel], rgb[channel]) }
                }
            } }
            CVPixelBufferUnlockBaseAddress(buffer, .readOnly)
            frames.append(["time": CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sample)), "maskMin": low, "maskMax": high, "greenPixels": green])
            let image = context.createCGImage(CIImage(cvPixelBuffer: buffer), from: CGRect(x: 0, y: 0, width: pixelWidth, height: pixelHeight))
            if frames.count == 1, let image = image {
                try NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])?.write(to: directory.appendingPathComponent("first.png"))
            }
            lastImage = image
        }
        if let image = lastImage {
            try NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])?.write(to: directory.appendingPathComponent("last.png"))
        }
        result["frames"] = frames
        result["readerCompleted"] = reader.status == .completed
    } catch { result["error"] = String(describing: error) }
}
done.wait()
