import Foundation
import ImageIO
import Vision

// image-text <png> prints the recognized lines; image-text <png> --boxes prints
// [{text, x, y, width, height}] in image pixels with a top-left origin.
let boxes = CommandLine.arguments.count == 3 && CommandLine.arguments[2] == "--boxes"
guard CommandLine.arguments.count == 2 || boxes else { exit(2) }
let url = URL(fileURLWithPath: CommandLine.arguments[1])
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = false
let handler = VNImageRequestHandler(url: url)
do { try handler.perform([request]) } catch {
    // Accurate recognition fails inside macOS virtual machines; fast still reads the fixture text.
    request.recognitionLevel = .fast
    try handler.perform([request])
}
let results = request.results ?? []
if boxes {
    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
          let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let width = properties[kCGImagePropertyPixelWidth] as? Int, let height = properties[kCGImagePropertyPixelHeight] as? Int else { exit(3) }
    let rows: [[String: Any]] = results.compactMap { observation -> [String: Any]? in
        guard let text = observation.topCandidates(1).first?.string else { return nil }
        let box = observation.boundingBox
        return ["text": text, "x": box.minX * Double(width), "y": (1 - box.maxY) * Double(height),
                "width": box.width * Double(width), "height": box.height * Double(height)]
    }
    FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: rows))
} else {
    let lines = results.compactMap { $0.topCandidates(1).first?.string }
    FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: lines))
}
