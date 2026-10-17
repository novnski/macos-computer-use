import AppKit
import AVFoundation

// Pixel probe for e2e/capture-privacy.ts: reads a PNG/JPEG (or one frame of an .mp4 with
// --time <seconds>), converts it to 8-bit sRGB and reports, for the whole image and for each
// requested region (pixels, top-left origin), the mean, minimum and maximum colour and how many
// pixels match each named colour class [r, g, b, tolerance].
// Usage: PixelProbe <file> <queries.json> [--time <seconds>]
let arguments = CommandLine.arguments
guard arguments.count >= 3 else { fputs("usage: PixelProbe <file> <queries.json> [--time s]\n", stderr); exit(2) }
let path = arguments[1]
guard let queryData = FileManager.default.contents(atPath: arguments[2]),
      let queries = try? JSONSerialization.jsonObject(with: queryData) as? [String: Any] else { fputs("bad queries\n", stderr); exit(2) }

func loadImage() -> CGImage? {
    let url = URL(fileURLWithPath: path)
    if let index = arguments.firstIndex(of: "--time"), arguments.count > index + 1, let seconds = Double(arguments[index + 1]) {
        let generator = AVAssetImageGenerator(asset: AVURLAsset(url: url))
        generator.appliesPreferredTrackTransform = true
        generator.requestedTimeToleranceBefore = CMTime(seconds: 0.2, preferredTimescale: 600)
        generator.requestedTimeToleranceAfter = CMTime(seconds: 0.2, preferredTimescale: 600)
        return try? generator.copyCGImage(at: CMTime(seconds: seconds, preferredTimescale: 600), actualTime: nil)
    }
    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
    return CGImageSourceCreateImageAtIndex(source, 0, nil)
}
guard let image = loadImage() else { fputs("cannot read \(path)\n", stderr); exit(1) }
let width = image.width, height = image.height
var pixels = [UInt8](repeating: 0, count: width * height * 4)
let drawn = pixels.withUnsafeMutableBytes { buffer -> Bool in
    guard let context = CGContext(data: buffer.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                                  space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
    context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    return true
}
guard drawn else { exit(1) }
let classes = (queries["classes"] as? [String: [Double]]) ?? [:]

func measure(_ x0: Int, _ y0: Int, _ w: Int, _ h: Int) -> [String: Any] {
    let x1 = min(width, max(0, x0 + w)), y1 = min(height, max(0, y0 + h))
    let xs = max(0, x0), ys = max(0, y0)
    var sum = [0.0, 0.0, 0.0], low = [255, 255, 255], high = [0, 0, 0], count = 0
    var counts = [String: Int]()
    if xs < x1, ys < y1 {
        for y in ys..<y1 {
            for x in xs..<x1 {
                let offset = (y * width + x) * 4
                let value = [Int(pixels[offset]), Int(pixels[offset + 1]), Int(pixels[offset + 2])]
                for channel in 0..<3 { sum[channel] += Double(value[channel]); low[channel] = min(low[channel], value[channel]); high[channel] = max(high[channel], value[channel]) }
                count += 1
                for (name, spec) in classes where spec.count == 4 {
                    if abs(Double(value[0]) - spec[0]) <= spec[3], abs(Double(value[1]) - spec[1]) <= spec[3], abs(Double(value[2]) - spec[2]) <= spec[3] {
                        counts[name, default: 0] += 1
                    }
                }
            }
        }
    }
    return ["pixels": count, "mean": count > 0 ? sum.map { ($0 / Double(count) * 10).rounded() / 10 } : [], "min": low, "max": high, "counts": counts]
}

var output: [String: Any] = ["width": width, "height": height, "whole": measure(0, 0, width, height)]
var regions: [[String: Any]] = []
for region in queries["regions"] as? [[String: Any]] ?? [] {
    let number = { (key: String) in Int(((region[key] as? NSNumber)?.doubleValue ?? 0).rounded()) }
    var row = measure(number("x"), number("y"), number("width"), number("height"))
    row["name"] = region["name"] ?? ""
    regions.append(row)
}
output["regions"] = regions
let data = try JSONSerialization.data(withJSONObject: output, options: [.sortedKeys])
FileHandle.standardOutput.write(data)
