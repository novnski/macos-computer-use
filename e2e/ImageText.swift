import Foundation
import Vision

guard CommandLine.arguments.count == 2 else { exit(2) }
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = false
let handler = VNImageRequestHandler(url: URL(fileURLWithPath: CommandLine.arguments[1]))
do { try handler.perform([request]) } catch {
    // Accurate recognition fails inside macOS virtual machines; fast still reads the fixture text.
    request.recognitionLevel = .fast
    try handler.perform([request])
}
let lines = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }
FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: lines))
