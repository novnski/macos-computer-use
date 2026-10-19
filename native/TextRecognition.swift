import AppKit
import CryptoKit
import ImageIO
import Vision

// On-device text recognition over the validated window capture that paired screenshots use.
// Public Vision API only: VNRecognizeTextRequest (macOS 10.15+, revision 3 on 13+) for lines and
// words everywhere, plus RecognizeDocumentsRequest (macOS 26+) for paragraphs, lists and tables.
// Vision's text models ship with macOS; nothing here downloads a model or opens a connection.

/// Clickable OCR targets for observations made by `read_text`. Worker requests all run on the main
/// thread, so the store needs no lock. The observation stays the authority for expiry, single use
/// and the app's input generation; an entry only maps text ids to the capture's screen geometry.
final class TextTargets {
    static let shared = TextTargets()
    struct Entry {
        let session: String
        let pid: pid_t
        let windowId: Int
        let windowBounds: CGRect
        let created: Date
        let targets: [String: CGRect]
    }
    private var entries: [String: Entry] = [:]
    func store(_ observationId: String, _ entry: Entry) {
        let now = Date()
        entries = entries.filter { now.timeIntervalSince($0.value.created) < 120 && !($0.value.session == entry.session && $0.value.pid == entry.pid) }
        while entries.count >= 64, let oldest = entries.min(by: { $0.value.created < $1.value.created })?.key { entries.removeValue(forKey: oldest) }
        entries[observationId] = entry
    }
    func entry(_ observationId: String) -> Entry? { entries[observationId] }
}

final class AsyncResult<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: Result<T, Error>?
    func set(_ value: Result<T, Error>) { lock.lock(); if stored == nil { stored = value }; lock.unlock() }
    func get() -> Result<T, Error>? { lock.lock(); defer { lock.unlock() }; return stored }
}

/// Vision compiles its accurate and document models for the Neural Engine on first use and caches
/// them per bundle identifier and macOS build (~/Library/Caches/<bundle id>/com.apple.e5rt.e5bundlecache).
/// On the verification Mac (M3 Max, macOS 27.0.1) a cold accurate request took about 35 s, warm ones
/// about 0.1–0.3 s; fast-level models needed no compile. A timed-out cold request is left running so
/// the compile completes and the next read is fast, instead of discarding that work.
final class TextModels: @unchecked Sendable {
    static let shared = TextModels()
    private let lock = NSLock()
    private var ready = Set<String>()
    func isReady(_ model: String) -> Bool { lock.lock(); defer { lock.unlock() }; return ready.contains(model) }
    func markReady(_ model: String) { lock.lock(); ready.insert(model); lock.unlock() }
}

struct TextReadOptions {
    var level: VNRequestTextRecognitionLevel = .accurate
    var levelName = "accurate"
    var languages: [String] = []
    var languageCorrection = true
    var minConfidence: Float = 0
    var region: CGRect?
    var imageRegion: CGRect?
    var includeWords = false
    var structure = false
    var maxLines = 300
    var maxChars = 20000
    var maxWords = 4000
    var minTextHeight: Double?
    var timeout: TimeInterval = 45

    init(_ input: [String: Any]) throws {
        func number(_ key: String) throws -> Double? {
            guard let value = input[key] else { return nil }
            // JSON booleans are CFBooleans; `is Bool` would also match the numbers 0 and 1.
            guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue.isFinite else {
                try fail("invalid_input", "\(key) must be a finite number")
            }
            return number.doubleValue
        }
        func rect(_ key: String) throws -> CGRect? {
            guard let value = input[key] else { return nil }
            guard let row = value as? [String: Any],
                  let x = (row["x"] as? NSNumber)?.doubleValue, let y = (row["y"] as? NSNumber)?.doubleValue,
                  let width = (row["width"] as? NSNumber)?.doubleValue, let height = (row["height"] as? NSNumber)?.doubleValue,
                  [x, y, width, height].allSatisfy({ $0.isFinite }), width > 0, height > 0 else {
                try fail("invalid_region", "\(key) must be {x, y, width, height} with finite numbers and a positive size")
            }
            return CGRect(x: x, y: y, width: width, height: height)
        }
        if let value = input["level"] {
            switch value as? String {
            case "accurate": level = .accurate; levelName = "accurate"
            case "fast": level = .fast; levelName = "fast"
            default: try fail("invalid_input", "level must be \"fast\" or \"accurate\"")
            }
        }
        if let value = input["languages"] {
            guard let list = value as? [String], list.count <= 16, list.allSatisfy({ !$0.isEmpty && $0.count <= 32 }) else { try fail("invalid_input", "languages must be up to 16 language identifiers such as \"en-US\"") }
            languages = list
        }
        if let value = input["languageCorrection"] {
            guard let flag = value as? Bool else { try fail("invalid_input", "languageCorrection must be a boolean") }
            languageCorrection = flag
        }
        if let value = try number("minConfidence") {
            guard (0...1).contains(value) else { try fail("invalid_input", "minConfidence must be between 0 and 1") }
            minConfidence = Float(value)
        }
        region = try rect("region")
        imageRegion = try rect("imageRegion")
        if region != nil, imageRegion != nil { try fail("invalid_region", "Supply region (screen points) or imageRegion (capture pixels), not both") }
        includeWords = input["includeWords"] as? Bool ?? false
        if let value = input["structure"] {
            guard let flag = value as? Bool else { try fail("invalid_input", "structure must be a boolean") }
            structure = flag
        }
        if let value = try number("maxLines") {
            guard value >= 1, value <= 2000 else { try fail("invalid_input", "maxLines must be between 1 and 2000") }
            maxLines = Int(value)
        }
        if let value = try number("maxChars") {
            guard value >= 1, value <= 200_000 else { try fail("invalid_input", "maxChars must be between 1 and 200000") }
            maxChars = Int(value)
        }
        if let value = try number("minTextHeight") {
            guard value >= 0, value <= 1000 else { try fail("invalid_input", "minTextHeight must be between 0 and 1000 points") }
            minTextHeight = value
        }
        if let value = try number("timeoutMs") {
            guard value >= 100, value <= 60000 else { try fail("invalid_input", "timeoutMs must be between 100 and 60000") }
            timeout = value / 1000
        }
    }
}

/// Maps Vision's normalized lower-left rectangles in the processed (cropped) image to capture
/// pixels (top-left origin) and to global screen points, the space of AX bounds and macos_click.
struct CaptureGeometry {
    let window: CGRect
    let pixelWidth: Int
    let pixelHeight: Int
    let crop: CGRect
    var scaleX: CGFloat { CGFloat(pixelWidth) / window.width }
    var scaleY: CGFloat { CGFloat(pixelHeight) / window.height }
    func pixels(_ normalized: CGRect) -> CGRect {
        CGRect(x: crop.minX + normalized.minX * crop.width, y: crop.minY + (1 - normalized.maxY) * crop.height,
               width: normalized.width * crop.width, height: normalized.height * crop.height)
    }
    func screen(pixels rect: CGRect) -> CGRect {
        CGRect(x: window.minX + rect.minX / scaleX, y: window.minY + rect.minY / scaleY, width: rect.width / scaleX, height: rect.height / scaleY)
    }
    func screen(_ normalized: CGRect) -> CGRect { screen(pixels: pixels(normalized)) }
    func pixels(screen rect: CGRect) -> CGRect {
        CGRect(x: (rect.minX - window.minX) * scaleX, y: (rect.minY - window.minY) * scaleY, width: rect.width * scaleX, height: rect.height * scaleY)
    }
}

func roundedRect(_ rect: CGRect) -> [String: Double] {
    func round1(_ value: CGFloat) -> Double { (Double(value) * 10).rounded() / 10 }
    return ["x": round1(rect.minX), "y": round1(rect.minY), "width": round1(rect.width), "height": round1(rect.height)]
}

extension Worker {
    /// Waits for background recognition while the main run loop keeps serving other clients.
    /// A cold model (see TextModels) is not cancelled on timeout: its compile keeps running so a
    /// retry succeeds, and the caller gets a distinct, retryable `ocr_warming_up`.
    func awaitRecognition<T>(_ box: AsyncResult<T>, deadline: Date, cold: Bool, cancel: () -> Void) throws -> T {
        while box.get() == nil {
            if Date() >= deadline, cold {
                try fail("ocr_warming_up", "Vision is still preparing its on-device text model, once per macOS build for this app (about 35 s on the verification Mac). No text was returned; read again shortly, or use level \"fast\".")
            }
            if Date() >= deadline { cancel(); try fail("ocr_timeout", "Text recognition did not finish within its time budget. No text was returned; read a smaller region or use level \"fast\".") }
            if isCancelled() { cancel(); try fail("cancelled", "The client disconnected during text recognition.") }
            do { try feedback.check() } catch { cancel(); throw error }
            RunLoop.current.run(until: Date().addingTimeInterval(0.005))
        }
        do { return try box.get()!.get() }
        catch let error as Failure { throw error }
        catch { try fail("ocr_failed", "Vision text recognition failed: \((error as NSError).localizedDescription)") }
    }

    func readText(_ input: [String: Any]) throws -> [String: Any] {
        let started = Date()
        let options = try TextReadOptions(input)
        let imageOptions = try ImageOutputOptions(input["image"])
        // OCR has nothing to read without pixels: refuse before the paired AX read starts.
        guard CGPreflightScreenCaptureAccess() else {
            try fail("screen_recording_permission_required", "Screen Recording permission is required to read text from a window. Enable Screen & System Audio Recording for macOS Computer Use Worker, then restart this MCP server.")
        }
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = options.level
        request.usesLanguageCorrection = options.languageCorrection
        let supported = (try? request.supportedRecognitionLanguages()) ?? []
        var languages: [String] = []
        for requested in options.languages {
            guard let match = supported.first(where: { $0.caseInsensitiveCompare(requested) == .orderedSame })
                ?? supported.first(where: { $0.lowercased().hasPrefix(requested.lowercased() + "-") }) else {
                try fail("unsupported_language", "Vision \(options.levelName) recognition does not support \(requested) on this Mac. Supported: \(supported.joined(separator: ", ")).")
            }
            if !languages.contains(match) { languages.append(match) }
        }
        if languages.isEmpty { request.automaticallyDetectsLanguage = options.level == .accurate }
        else { request.recognitionLanguages = languages }

        // The same validated capture as macos_observe({includeScreenshot}): permission and consent
        // failures, window selection and AX/geometry/input validation are shared, not re-implemented.
        var args = input
        args.removeValue(forKey: "method")
        var frame: CapturedFrame?
        var paired = try observeWithScreenshot(args) { frame = $0 }
        let captured = Date()
        guard let observationId = paired["observationId"] as? String,
              let shot = paired["screenshot"] as? [String: Any],
              let windowId = shot["windowId"] as? Int,
              let pixelWidth = shot["pixelWidth"] as? Int, let pixelHeight = shot["pixelHeight"] as? Int,
              let boundsRow = shot["bounds"] as? [String: Double],
              let x = boundsRow["x"], let y = boundsRow["y"], let width = boundsRow["width"], let height = boundsRow["height"], width > 0, height > 0,
              let decoded = frame?.image, decoded.width == pixelWidth, decoded.height == pixelHeight else {
            snapshots.removeValue(forKey: paired["observationId"] as? String ?? "")
            try fail("capture_decode_failed", "The validated window capture could not be decoded for text recognition. Read again.")
        }
        let window = CGRect(x: x, y: y, width: width, height: height)
        var geometry = CaptureGeometry(window: window, pixelWidth: pixelWidth, pixelHeight: pixelHeight, crop: CGRect(x: 0, y: 0, width: pixelWidth, height: pixelHeight))
        // Every failure after the capture discards its observation so no stale target survives.
        var accepted = false
        defer { if !accepted { snapshots.removeValue(forKey: observationId) } }
        let appRow = paired["app"] as? [String: Any] ?? [:]
        let pid = pid_t(appRow["pid"] as? Int ?? 0)
        try feedback.begin(app: appRow["name"] as? String ?? "App", operation: "reading text", session: sessionID, pid: pid)
        defer { feedback.finish() }

        let full = CGRect(x: 0, y: 0, width: pixelWidth, height: pixelHeight)
        // imageRegion is in the pixels of the image the caller's `image` options produce for this
        // capture (what cua's getScreenshot returns), not in full-density capture pixels.
        let imageSize = imageOptions.size(pixelWidth, pixelHeight)
        let fx = CGFloat(pixelWidth) / CGFloat(imageSize.width), fy = CGFloat(pixelHeight) / CGFloat(imageSize.height)
        if let region = options.region ?? options.imageRegion {
            let pixels = (options.region != nil ? geometry.pixels(screen: region)
                : CGRect(x: region.minX * fx, y: region.minY * fy, width: region.width * fx, height: region.height * fy)).integral.intersection(full)
            guard !pixels.isNull, pixels.width >= 1, pixels.height >= 1 else {
                try fail("invalid_region", "The region does not intersect the captured window \(windowId) at \(roundedRect(window)).")
            }
            geometry = CaptureGeometry(window: window, pixelWidth: pixelWidth, pixelHeight: pixelHeight, crop: pixels)
        }

        // AX redacts secure values; pixels need the same: black out secure fields before Vision sees them.
        let secureFrames: [CGRect] = (paired["elements"] as? [[String: Any]] ?? []).compactMap { row in
            guard row["secure"] as? Bool == true, let bounds = row["bounds"] as? [String: Double],
                  let x = bounds["x"], let y = bounds["y"], let width = bounds["width"], let height = bounds["height"] else { return nil }
            return geometry.pixels(screen: CGRect(x: x, y: y, width: width, height: height)).insetBy(dx: -2, dy: -2).intersection(full)
        }.filter { !$0.isNull && $0.width > 0 && $0.height > 0 }
        guard let image = render(decoded, crop: geometry.crop, masks: secureFrames) else {
            try fail("capture_decode_failed", "Could not prepare the captured window for text recognition. Read again.")
        }
        let blank = uniform(image)
        if let minimum = options.minTextHeight, minimum > 0 {
            request.minimumTextHeight = Float(min(1, minimum * Double(geometry.scaleY) / Double(geometry.crop.height)))
        }
        let prepared = Date()
        progress.report(["phase": "recognizing text"])

        let handler = VNImageRequestHandler(cgImage: image, options: [:])
        let box = AsyncResult<(observations: [VNRecognizedTextObservation], fallback: String?)>()
        let model = "text-\(options.levelName)"
        let cold = options.level == .accurate && !TextModels.shared.isReady(model)
        DispatchQueue.global(qos: .userInitiated).async {
            do { try handler.perform([request]); TextModels.shared.markReady(model); box.set(.success((request.results ?? [], nil))) }
            catch {
                // Accurate recognition cannot run on some Macs at all (in a macOS virtual machine
                // Vision fails at once, even on the CPU); fast recognition still works there.
                let nsError = error as NSError
                guard request.recognitionLevel == .accurate,
                      !(nsError.domain == VNErrorDomain && nsError.code == VNErrorCode.requestCancelled.rawValue) else { return box.set(.failure(error)) }
                let fast = VNRecognizeTextRequest()
                fast.recognitionLevel = .fast
                fast.usesLanguageCorrection = request.usesLanguageCorrection
                fast.minimumTextHeight = request.minimumTextHeight
                let fastLanguages = (try? fast.supportedRecognitionLanguages()) ?? []
                let languages = request.recognitionLanguages.filter(fastLanguages.contains)
                if !languages.isEmpty { fast.recognitionLanguages = languages }
                do {
                    try VNImageRequestHandler(cgImage: image, options: [:]).perform([fast])
                    box.set(.success((fast.results ?? [], "Accurate recognition failed on this Mac (\(nsError.localizedDescription)); fast recognition was used.")))
                } catch { box.set(.failure(error)) }
            }
        }
        let deadline = started.addingTimeInterval(options.timeout)
        let (observations, fallback) = try awaitRecognition(box, deadline: deadline, cold: cold, cancel: { request.cancel() })
        let recognized = Date()

        struct Line { let text: String; let confidence: Float; let pixels: CGRect; let candidate: VNRecognizedText }
        var raw: [Line] = []
        var lowConfidence = 0
        for observation in observations {
            guard let candidate = observation.topCandidates(1).first, !candidate.string.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { continue }
            guard candidate.confidence >= options.minConfidence else { lowConfidence += 1; continue }
            raw.append(Line(text: candidate.string, confidence: candidate.confidence, pixels: geometry.pixels(observation.boundingBox), candidate: candidate))
        }
        // Reading order: rows by vertical centre, then left to right within a row.
        raw.sort { $0.pixels.midY < $1.pixels.midY }
        var rows: [[Line]] = []
        for line in raw {
            if let anchor = rows.last?.first, abs(anchor.pixels.midY - line.pixels.midY) < min(anchor.pixels.height, line.pixels.height) / 2 { rows[rows.count - 1].append(line) }
            else { rows.append([line]) }
        }
        let ordered = rows.flatMap { $0.sorted { $0.pixels.minX < $1.pixels.minX } }

        var lines: [[String: Any]] = []
        var targets: [String: CGRect] = [:]
        var lineRects: [(String, CGRect)] = []
        var chars = 0
        var words = 0
        var truncated = false
        for line in ordered {
            let text = String(line.text.prefix(2000))
            guard lines.count < options.maxLines, chars + text.count <= options.maxChars else { truncated = true; break }
            let screen = geometry.screen(pixels: line.pixels)
            // Content-derived ids: the same text at the same window-relative place keeps its id across
            // reads, and an id never silently moves to different text.
            let relative = CGPoint(x: line.pixels.minX / geometry.scaleX, y: line.pixels.minY / geometry.scaleY)
            let digest = SHA256.hash(data: Data("\(text)|\(Int((relative.x / 4).rounded()))|\(Int((relative.y / 4).rounded()))".utf8))
            var id = "t" + digest.prefix(4).map { String(format: "%02x", $0) }.joined()
            if targets[id] != nil { var suffix = 2; while targets["\(id)-\(suffix)"] != nil { suffix += 1 }; id = "\(id)-\(suffix)" }
            targets[id] = screen
            lineRects.append((id, screen))
            chars += text.count
            var row: [String: Any] = ["id": id, "text": text, "confidence": (Double(line.confidence) * 1000).rounded() / 1000, "bounds": roundedRect(screen)]
            if options.includeWords {
                var items: [[String: Any]] = []
                var index = 0
                var cursor = line.text.startIndex
                while cursor < line.text.endIndex, items.count < 100 {
                    guard let start = line.text[cursor...].firstIndex(where: { !$0.isWhitespace }) else { break }
                    let end = line.text[start...].firstIndex(where: { $0.isWhitespace }) ?? line.text.endIndex
                    cursor = end
                    guard words < options.maxWords else { truncated = true; break }
                    guard let box = try? line.candidate.boundingBox(for: start..<end) else { continue }
                    let wordRect = geometry.screen(box.boundingBox)
                    let wordId = "\(id).\(index)"
                    index += 1; words += 1
                    targets[wordId] = wordRect
                    items.append(["id": wordId, "text": String(line.text[start..<end]), "bounds": roundedRect(wordRect)])
                }
                row["words"] = items
            }
            lines.append(row)
        }

        var structure: [String: Any]?
        var structureMs: Double?
        if options.structure {
            progress.report(["phase": "reading document structure"])
            let structureStarted = Date()
            // RecognizeDocumentsRequest is in the macOS 26 SDK (Swift 6.2); older toolchains build without it.
            #if compiler(>=6.2)
            if #available(macOS 26.0, *) {
                do { structure = try recognizeDocument(image, geometry: geometry, languages: languages, correction: options.languageCorrection, lines: lineRects, deadline: deadline) }
                catch let error as Failure where ["cancelled", "operator_paused", "app_stopped_by_user"].contains(error.code) { throw error }
                catch { structure = ["available": false, "error": (error as? Failure).map { "\($0.code): \($0.message)" } ?? String(describing: error)] }
            } else {
                structure = ["available": false, "reason": "Document structure needs RecognizeDocumentsRequest (macOS 26 or later). Flat lines are returned."]
            }
            #else
            structure = ["available": false, "reason": "This worker was built without the macOS 26 SDK, so document structure is unavailable. Flat lines are returned."]
            #endif
            structureMs = Date().timeIntervalSince(structureStarted) * 1000
        }

        TextTargets.shared.store(observationId, .init(session: sessionID, pid: pid,
            windowId: windowId, windowBounds: window, created: Date(), targets: targets))
        func ms(_ from: Date, _ to: Date) -> Double { (to.timeIntervalSince(from) * 10000).rounded() / 10 }
        var timings: [String: Double] = ["pairedCaptureMs": ms(started, captured), "prepareMs": ms(captured, prepared), "recognizeMs": ms(prepared, recognized), "totalMs": ms(started, Date())]
        if let structureMs = structureMs { timings["structureMs"] = (structureMs * 10).rounded() / 10 }
        var ocr: [String: Any] = [
            "engine": "VNRecognizeTextRequest", "revision": request.revision, "level": fallback == nil ? options.levelName : "fast",
            "languages": languages.isEmpty ? ["automatic"] : languages, "languageCorrection": options.languageCorrection,
            "supportedLanguages": supported, "coordinateSpace": "screen-points",
            "capture": ["windowId": windowId, "bounds": rectJSON(window), "pixelWidth": pixelWidth, "pixelHeight": pixelHeight,
                        "scale": (Double(geometry.scaleX) * 1000).rounded() / 1000, "capturedAt": shot["capturedAt"] ?? "",
                        // The returned-image size the request's `image` options give this capture (cua's pixel space).
                        "imageWidth": imageSize.width, "imageHeight": imageSize.height],
            "lines": lines, "lineCount": lines.count, "recognizedLines": ordered.count, "belowMinConfidence": lowConfidence,
            "chars": chars, "truncated": truncated, "blankCapture": blank, "maskedSecureFields": secureFrames.count,
            "redactions": frame?.redactedRegions.count ?? 0, "timings": timings,
            // first-use: this worker process had not completed this model before (macOS may still
            // have it cached; recognizeMs shows whether a compile happened).
            "modelState": cold ? "first-use" : "loaded"]
        if let fallback = fallback { ocr["levelFallback"] = fallback }
        if options.includeWords { ocr["wordCount"] = words }
        if options.region != nil || options.imageRegion != nil {
            ocr["region"] = roundedRect(geometry.screen(pixels: geometry.crop))
            let crop = geometry.crop
            ocr["imageRegion"] = roundedRect(CGRect(x: crop.minX / fx, y: crop.minY / fy, width: crop.width / fx, height: crop.height / fy))
        }
        if let structure = structure { ocr["structure"] = structure }
        // The OCR capture was not encoded; encode it only when the caller also wants the image.
        if input["includeScreenshot"] as? Bool == true, let frame = frame { paired["screenshot"] = try returnImage(frame, options: imageOptions) }
        else { paired.removeValue(forKey: "screenshot") }
        if input["includeObservation"] as? Bool != true {
            paired["elementCount"] = (paired["elements"] as? [Any])?.count ?? 0
            paired.removeValue(forKey: "elements")
        }
        paired["ocr"] = ocr
        accepted = true
        return paired
    }

    /// Crops to the requested region and blacks out secure fields, in capture pixels.
    func render(_ image: CGImage, crop: CGRect, masks: [CGRect]) -> CGImage? {
        guard let cropped = crop == CGRect(x: 0, y: 0, width: image.width, height: image.height) ? image : image.cropping(to: crop) else { return nil }
        let visible = masks.map { $0.offsetBy(dx: -crop.minX, dy: -crop.minY) }.filter { $0.intersects(CGRect(x: 0, y: 0, width: cropped.width, height: cropped.height)) }
        guard !visible.isEmpty else { return cropped }
        guard let context = CGContext(data: nil, width: cropped.width, height: cropped.height, bitsPerComponent: 8, bytesPerRow: 0,
                                      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        let height = CGFloat(cropped.height)
        context.draw(cropped, in: CGRect(x: 0, y: 0, width: cropped.width, height: cropped.height))
        context.setFillColor(CGColor(gray: 0, alpha: 1))
        for mask in visible { context.fill(CGRect(x: mask.minX, y: height - mask.maxY, width: mask.width, height: mask.height)) }
        return context.makeImage()
    }

    /// True when a 16×16 downsample has no visible variation (nothing drawn, or protected content).
    func uniform(_ image: CGImage) -> Bool {
        var pixels = [UInt8](repeating: 0, count: 16 * 16 * 4)
        let drawn = pixels.withUnsafeMutableBytes { buffer -> Bool in
            guard let context = CGContext(data: buffer.baseAddress, width: 16, height: 16, bitsPerComponent: 8, bytesPerRow: 64,
                                          space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
            context.interpolationQuality = .medium
            context.draw(image, in: CGRect(x: 0, y: 0, width: 16, height: 16))
            return true
        }
        guard drawn else { return false }
        for channel in 0..<3 {
            let values = stride(from: channel, to: pixels.count, by: 4).map { pixels[$0] }
            if (values.max() ?? 0) - (values.min() ?? 0) > 6 { return false }
        }
        return true
    }

    #if compiler(>=6.2)
    @available(macOS 26.0, *)
    func recognizeDocument(_ image: CGImage, geometry: CaptureGeometry, languages: [String], correction: Bool,
                           lines: [(String, CGRect)], deadline: Date) throws -> [String: Any] {
        var request = RecognizeDocumentsRequest()
        request.textRecognitionOptions.useLanguageCorrection = correction
        if languages.isEmpty { request.textRecognitionOptions.automaticallyDetectLanguage = true }
        else { request.textRecognitionOptions.recognitionLanguages = languages.map { Locale.Language(identifier: $0) } }
        request.barcodeDetectionOptions.enabled = false
        let configured = request
        let box = AsyncResult<[DocumentObservation]>()
        let task = Task.detached(priority: .userInitiated) {
            do { box.set(.success(try await configured.perform(on: image))) } catch { box.set(.failure(error)) }
        }
        let cold = !TextModels.shared.isReady("documents")
        let documents = try awaitRecognition(box, deadline: deadline, cold: cold, cancel: { task.cancel() })
        TextModels.shared.markReady("documents")

        var budget = (paragraphs: 200, items: 300, tables: 20, cells: 1000)
        var truncated = false
        func rect(_ region: NormalizedRegion) -> CGRect { geometry.screen(region.normalizedPath.boundingBox) }
        func ids(in area: CGRect) -> [String] { lines.filter { area.contains(CGPoint(x: $0.1.midX, y: $0.1.midY)) }.map { $0.0 }.prefix(200).map { $0 } }
        func text(_ value: DocumentObservation.Container.Text) -> [String: Any] {
            let area = rect(value.boundingRegion)
            return ["text": String(value.transcript.prefix(2000)), "bounds": roundedRect(area), "lineIds": ids(in: area)]
        }
        var paragraphs: [[String: Any]] = []
        var lists: [[String: Any]] = []
        var tables: [[String: Any]] = []
        var title: [String: Any]?
        for document in documents {
            let container = document.document
            if title == nil, let heading = container.title { title = text(heading) }
            for paragraph in container.paragraphs {
                guard budget.paragraphs > 0 else { truncated = true; break }
                budget.paragraphs -= 1
                paragraphs.append(text(paragraph))
            }
            for list in container.lists {
                var items: [[String: Any]] = []
                for item in list.items {
                    guard budget.items > 0 else { truncated = true; break }
                    budget.items -= 1
                    let area = rect(item.content.boundingRegion)
                    var row: [String: Any] = ["marker": item.markerString, "text": String(item.itemString.prefix(2000)), "bounds": roundedRect(area), "lineIds": ids(in: area)]
                    if let kind = item.markerType { row["markerType"] = String(describing: kind) }
                    items.append(row)
                }
                lists.append(["bounds": roundedRect(rect(list.boundingRegion)), "items": items])
            }
            for table in container.tables {
                guard budget.tables > 0 else { truncated = true; break }
                budget.tables -= 1
                var cells: [[String: Any]] = []
                var seen = Set<String>()
                for row in table.rows {
                    for cell in row {
                        let key = "\(cell.rowRange.lowerBound):\(cell.columnRange.lowerBound)"
                        guard seen.insert(key).inserted else { continue }
                        guard budget.cells > 0 else { truncated = true; break }
                        budget.cells -= 1
                        let area = rect(cell.content.boundingRegion)
                        cells.append(["row": cell.rowRange.lowerBound, "column": cell.columnRange.lowerBound,
                                      "rowSpan": cell.rowRange.count, "columnSpan": cell.columnRange.count,
                                      "text": String(cell.content.text.transcript.prefix(2000)), "bounds": roundedRect(area), "lineIds": ids(in: area)])
                    }
                }
                tables.append(["bounds": roundedRect(rect(table.boundingRegion)), "rowCount": table.rows.count, "columnCount": table.columns.count, "cells": cells])
            }
        }
        var result: [String: Any] = ["available": true, "engine": "RecognizeDocumentsRequest", "documents": documents.count,
                                     "paragraphs": paragraphs, "lists": lists, "tables": tables, "truncated": truncated]
        if let title = title { result["title"] = title }
        return result
    }
    #endif

    /// Converts `textId` (from a read_text observation) to the centre of that text in screen points,
    /// after checking the observation is current and the window still has the captured geometry.
    func resolveTextTarget(_ input: [String: Any]) throws -> [String: Any] {
        guard let raw = input["textId"] else { return input }
        guard let textId = raw as? String, !textId.isEmpty, textId.count <= 64 else { try fail("invalid_input", "textId must be a text id from macos_observe text \"ocr\" or macos_read_text") }
        guard input["elementId"] == nil, input["x"] == nil, input["y"] == nil else { try fail("invalid_input", "Supply one target: textId, elementId, or x and y") }
        guard ["click", "scroll"].contains(input["operation"] as? String ?? "") else { try fail("invalid_input", "textId can target clicks and scrolls only") }
        let state = try validSnapshot(input)
        guard let entry = TextTargets.shared.entry(state.id), entry.session == sessionID, entry.pid == state.pid else {
            try fail("text_target_unavailable", "This observation has no recognized text. Call macos_read_text (or macos_observe with text: \"ocr\") and use its observationId.")
        }
        guard let rect = entry.targets[textId] else { try fail("unknown_text_target", "Text \(textId) is not in this observation. Read text again and choose an id from that result.") }
        let current = windowInfo(state.pid).first { $0["windowId"] as? Int == entry.windowId }
        guard let row = current?["bounds"] as? [String: Any], let now = CGRect(dictionaryRepresentation: row as CFDictionary),
              abs(now.minX - entry.windowBounds.minX) < 0.5, abs(now.minY - entry.windowBounds.minY) < 0.5,
              abs(now.width - entry.windowBounds.width) < 0.5, abs(now.height - entry.windowBounds.height) < 0.5 else {
            try refuse("text_target_stale", "The window moved, resized or closed since its text was read. Nothing was sent; read text again before clicking.")
        }
        var output = input
        output.removeValue(forKey: "textId")
        output["x"] = Double(rect.midX)
        output["y"] = Double(rect.midY)
        return output
    }
}
