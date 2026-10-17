import AppKit
import ImageIO

/// Size and encoding of images returned to a client (docs/features/perception-budget.md). Captures
/// stay at full pixel density in the worker; only the returned copy is scaled and encoded, so OCR
/// and zoom never see a downscaled or lossy image.
struct ImageOutputOptions {
    /// 1568 px and 1.15 MP fit every current Claude model without the API resizing the image.
    static let defaultMaxLongEdge = 1568
    static let defaultMaxPixels = 1_150_000
    var maxLongEdge = defaultMaxLongEdge
    var maxPixels = defaultMaxPixels
    var scale = 1.0
    var jpeg = false
    var quality = 80

    /// Reads the `image` object of a request; nil or absent means the defaults.
    init(_ value: Any?) throws {
        guard let value = value, !(value is NSNull) else { return }
        guard let input = value as? [String: Any] else { try fail("invalid_input", "image must be an object with scale, maxLongEdge, maxPixels, format or quality") }
        func number(_ key: String) throws -> Double? {
            guard let raw = input[key], !(raw is NSNull) else { return nil }
            // JSON booleans are CFBooleans; `as? Double` would also accept true and false.
            guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue.isFinite else {
                try fail("invalid_input", "image.\(key) must be a finite number")
            }
            return number.doubleValue
        }
        func integer(_ key: String, _ range: ClosedRange<Int>) throws -> Int? {
            guard let value = try number(key) else { return nil }
            guard value.rounded() == value, value >= Double(range.lowerBound), value <= Double(range.upperBound) else {
                try fail("invalid_input", "image.\(key) must be an integer from \(range.lowerBound) to \(range.upperBound)")
            }
            return Int(value)
        }
        if let value = try integer("maxLongEdge", 64...8192) { maxLongEdge = value }
        if let value = try integer("maxPixels", 4096...40_000_000) { maxPixels = value }
        if let value = try number("scale") {
            guard value >= 0.1, value <= 1 else { try fail("invalid_input", "image.scale must be between 0.1 and 1") }
            scale = value
        }
        if let raw = input["format"], !(raw is NSNull) {
            switch raw as? String {
            case "png": jpeg = false
            case "jpeg": jpeg = true
            default: try fail("invalid_input", "image.format must be \"png\" or \"jpeg\"")
            }
        }
        if let value = try integer("quality", 1...100) { quality = value }
    }

    /// The returned size for a source of width × height pixels: never larger than the source, both
    /// limits hold exactly (rounded down), and no side is zero.
    func size(_ width: Int, _ height: Int) -> (width: Int, height: Int) {
        let w = Double(max(1, width)), h = Double(max(1, height))
        let fit = min(1, Double(maxLongEdge) / max(w, h), (Double(maxPixels) / (w * h)).squareRoot()) * scale
        return (max(1, Int((w * fit + 1e-6).rounded(.down))), max(1, Int((h * fit + 1e-6).rounded(.down))))
    }
    var mimeType: String { jpeg ? "image/jpeg" : "image/png" }
    var json: [String: Any] {
        var row: [String: Any] = ["maxLongEdge": maxLongEdge, "maxPixels": maxPixels, "scale": scale, "format": jpeg ? "jpeg" : "png"]
        if jpeg { row["quality"] = quality }
        return row
    }
}

struct EncodedImage {
    let data: Data
    let mimeType: String
    let width: Int
    let height: Int
}

/// Crops (in source pixels, top-left origin), scales and encodes one image.
func encodeImage(_ image: CGImage, crop: CGRect? = nil, options: ImageOutputOptions) throws -> EncodedImage {
    var source = image
    if let crop = crop {
        guard let cropped = image.cropping(to: crop) else { try fail("capture_encode_failed", "Could not crop the captured image") }
        source = cropped
    }
    let (width, height) = options.size(source.width, source.height)
    var output = source
    // Scaled and JPEG images are opaque: transparent window corners are composited onto white.
    // Measured on fixture captures (docs/features/perception-budget.md), dropping alpha and medium
    // interpolation make scaled PNGs ~20 % smaller than alpha with high interpolation; text stays
    // legible to Vision OCR at these scales.
    if width != source.width || height != source.height || options.jpeg {
        let sRGB = CGColorSpace(name: CGColorSpace.sRGB)!
        let space = source.colorSpace.flatMap { $0.model == .rgb ? $0 : nil } ?? sRGB
        let opaque = CGImageAlphaInfo.noneSkipLast.rawValue
        guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: opaque)
            ?? CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: sRGB, bitmapInfo: opaque) else {
            try fail("capture_encode_failed", "Could not prepare a \(width)×\(height) image")
        }
        let rect = CGRect(x: 0, y: 0, width: width, height: height)
        context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1)); context.fill(rect)
        context.interpolationQuality = .medium
        context.draw(source, in: rect)
        guard let scaled = context.makeImage() else { try fail("capture_encode_failed", "Could not scale the captured image") }
        output = scaled
    }
    let data = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(data, (options.jpeg ? "public.jpeg" : "public.png") as CFString, 1, nil) else {
        try fail("capture_encode_failed", "Could not create the \(options.jpeg ? "JPEG" : "PNG") encoder")
    }
    // PNG without per-row filters: on window captures it encoded 3× faster and ~7 % smaller than
    // ImageIO's adaptive default (fixture captures, 2026-10-16), because UI is mostly flat runs.
    let properties: [CFString: Any] = options.jpeg ? [kCGImageDestinationLossyCompressionQuality: Double(options.quality) / 100]
        : [kCGImagePropertyPNGDictionary: [kCGImagePropertyPNGCompressionFilter: IMAGEIO_PNG_FILTER_NONE]]
    CGImageDestinationAddImage(destination, output, properties as CFDictionary)
    guard CGImageDestinationFinalize(destination) else { try fail("capture_encode_failed", "Could not encode the window image") }
    return EncodedImage(data: data as Data, mimeType: options.mimeType, width: width, height: height)
}

/// The last image-returning capture of a session, kept at full density for macos_zoom.
struct RetainedCapture {
    let id: String
    let frame: CapturedFrame
    /// Size of the image the client received, the space of `imageRegion`.
    let imageWidth: Int
    let imageHeight: Int
    let actionGeneration: Int
    /// Identities at capture time, so privacy changes still apply after an app exits or its PID is reused.
    let targets: [ConsentTarget]
    init(id: String, frame: CapturedFrame, imageWidth: Int, imageHeight: Int, actionGeneration: Int) {
        self.id = id; self.frame = frame; self.imageWidth = imageWidth; self.imageHeight = imageHeight
        self.actionGeneration = actionGeneration
        let pids = frame.displayId == nil ? [frame.pid] : frame.pids
        self.targets = pids.compactMap { NSRunningApplication(processIdentifier: $0).map(ConsentTarget.of) }
    }
}

/// `{x, y, width, height}` with finite numbers and a positive size.
func regionInput(_ value: Any?, _ key: String) throws -> CGRect? {
    guard let value = value, !(value is NSNull) else { return nil }
    guard let row = value as? [String: Any],
          let x = (row["x"] as? NSNumber)?.doubleValue, let y = (row["y"] as? NSNumber)?.doubleValue,
          let width = (row["width"] as? NSNumber)?.doubleValue, let height = (row["height"] as? NSNumber)?.doubleValue,
          [x, y, width, height].allSatisfy({ $0.isFinite }), width > 0, height > 0 else {
        try fail("invalid_region", "\(key) must be {x, y, width, height} with finite numbers and a positive size")
    }
    return CGRect(x: x, y: y, width: width, height: height)
}

extension Worker {
    /// Metadata and bytes of one returned image. `pixelsPerPoint` maps the returned pixels to the
    /// window's screen points: x = bounds.x + px / pixelsPerPoint.
    func imageJSON(_ encoded: EncodedImage, _ frame: CapturedFrame, captureId: String) -> [String: Any] {
        let perPoint = frame.bounds.width > 0 ? (Double(encoded.width) / Double(frame.bounds.width) * 10000).rounded() / 10000 : 0
        var row: [String: Any] = ["mimeType": encoded.mimeType, "data": encoded.data.base64EncodedString(), "windowId": frame.windowId,
                "pixelWidth": encoded.width, "pixelHeight": encoded.height,
                "sourcePixelWidth": frame.pixelWidth, "sourcePixelHeight": frame.pixelHeight, "pixelsPerPoint": perPoint,
                "bounds": rectJSON(frame.bounds), "capturedAt": ISO8601DateFormatter().string(from: frame.capturedAt), "captureId": captureId]
        if let display = frame.displayId { row["displayId"] = display; row["windowId"] = NSNull() }
        row.merge(CapturePrivacy.json(frame)) { _, new in new }
        row.merge(frame.extra) { current, _ in current }
        return row
    }
    /// Encodes a capture for the client and keeps the full-density frame for macos_zoom.
    func returnImage(_ frame: CapturedFrame, options: ImageOutputOptions) throws -> [String: Any] {
        let encoded = try encodeImage(frame.image, options: options)
        guard encoded.data.count <= 16 * 1024 * 1024 else { try fail("image_too_large", "Screenshot exceeds 16 MiB; lower image.maxLongEdge or use image.format \"jpeg\"") }
        let id = UUID().uuidString
        lastCapture = RetainedCapture(id: id, frame: frame, imageWidth: encoded.width, imageHeight: encoded.height, actionGeneration: actionGeneration)
        return imageJSON(encoded, frame, captureId: id)
    }
    /// A region of the last returned capture at up to full density. Never captures.
    func zoom(_ input: [String: Any]) throws -> [String: Any] {
        let options = try ImageOutputOptions(input["image"])
        let region = try regionInput(input["region"], "region")
        let imageRegion = try regionInput(input["imageRegion"], "imageRegion")
        guard (region == nil) != (imageRegion == nil) else {
            try fail("invalid_input", "Supply exactly one of region (screen points) or imageRegion (pixels of the last returned screenshot)")
        }
        guard let capture = lastCapture else {
            try fail("no_capture", "This session has no screenshot to zoom into. Call macos_screenshot or macos_observe with includeScreenshot first; zoom never captures.")
        }
        let frame = capture.frame
        // Both capture exclusions and explicit app blocks may have changed since capture.
        // Check the recorded identities, not a newly reused PID.
        guard capture.targets.count == (frame.displayId == nil ? 1 : frame.pids.count) else {
            lastCapture = nil
            try fail("capture_target_unavailable", "The captured app identity was unavailable; no retained pixels were returned. Capture again.")
        }
        for target in capture.targets {
            do {
                if let reason = CapturePrivacy.exclusion(target) { throw CapturePrivacy.excludedFailure(target, reason) }
                if case .deny(let failure) = Consent.shared.evaluate(self, "zoom", input, target) { throw failure }
            } catch { lastCapture = nil; throw error }
        }
        if let wanted = input["windowId"] as? Int, wanted != frame.windowId {
            try fail("capture_mismatch", frame.displayId != nil ? "The last screenshot shows display \(frame.displayId!), not window \(wanted). Capture that window first."
                : "The last screenshot shows window \(frame.windowId), not \(wanted). Capture that window first.")
        }
        let bounds = frame.bounds
        guard bounds.width > 0, bounds.height > 0 else { try fail("capture_mismatch", "The last screenshot has no window geometry to map a region") }
        let perPointX = Double(frame.pixelWidth) / Double(bounds.width), perPointY = Double(frame.pixelHeight) / Double(bounds.height)
        let requested: CGRect
        if let region = region {
            requested = CGRect(x: (Double(region.minX) - Double(bounds.minX)) * perPointX, y: (Double(region.minY) - Double(bounds.minY)) * perPointY,
                               width: Double(region.width) * perPointX, height: Double(region.height) * perPointY)
        } else {
            // `imageSize` names the pixel space of imageRegion when it is not the last returned image
            // (cua passes the size of its own latest image of this window).
            var spaceWidth = Double(capture.imageWidth), spaceHeight = Double(capture.imageHeight)
            if let size = input["imageSize"] as? [String: Any] {
                guard let width = (size["width"] as? NSNumber)?.doubleValue, let height = (size["height"] as? NSNumber)?.doubleValue,
                      width.isFinite, height.isFinite, width >= 1, height >= 1 else { try fail("invalid_input", "imageSize must be {width, height} in pixels") }
                spaceWidth = width; spaceHeight = height
            }
            let fx = Double(frame.pixelWidth) / spaceWidth, fy = Double(frame.pixelHeight) / spaceHeight
            let rect = imageRegion!
            requested = CGRect(x: Double(rect.minX) * fx, y: Double(rect.minY) * fy, width: Double(rect.width) * fx, height: Double(rect.height) * fy)
        }
        let full = CGRect(x: 0, y: 0, width: frame.pixelWidth, height: frame.pixelHeight)
        let pixels = requested.integral.intersection(full)
        guard !pixels.isNull, pixels.width >= 1, pixels.height >= 1 else {
            try fail("invalid_region", "The region does not intersect the last screenshot of window \(frame.windowId) at \(roundedRect(bounds)).")
        }
        let encoded = try encodeImage(frame.image, crop: pixels, options: options)
        guard encoded.data.count <= 16 * 1024 * 1024 else { try fail("image_too_large", "Zoom image exceeds 16 MiB; lower image.maxLongEdge or use image.format \"jpeg\"") }
        let points = CGRect(x: Double(bounds.minX) + Double(pixels.minX) / perPointX, y: Double(bounds.minY) + Double(pixels.minY) / perPointY,
                            width: Double(pixels.width) / perPointX, height: Double(pixels.height) / perPointY)
        let toImageX = Double(capture.imageWidth) / Double(frame.pixelWidth), toImageY = Double(capture.imageHeight) / Double(frame.pixelHeight)
        let inImage = CGRect(x: Double(pixels.minX) * toImageX, y: Double(pixels.minY) * toImageY, width: Double(pixels.width) * toImageX, height: Double(pixels.height) * toImageY)
        var row: [String: Any] = ["mimeType": encoded.mimeType, "data": encoded.data.base64EncodedString(), "windowId": frame.windowId, "captureId": capture.id,
                "pixelWidth": encoded.width, "pixelHeight": encoded.height,
                "pixelsPerPoint": (Double(encoded.width) / Double(points.width) * 10000).rounded() / 10000,
                "region": roundedRect(points), "imageRegion": roundedRect(inImage), "sourceRegion": rectJSON(pixels),
                "capturedAt": ISO8601DateFormatter().string(from: frame.capturedAt),
                "ageMs": Int(Date().timeIntervalSince(frame.capturedAt) * 1000),
                "actedSince": actionGeneration != capture.actionGeneration]
        if let display = frame.displayId { row["displayId"] = display; row["windowId"] = NSNull() }
        // The retained frame is already filled; report the filled regions inside this crop.
        let inside = frame.redactedRegions.filter { $0.intersects(points) }
        row["redactions"] = inside.count
        row["redactedRegions"] = inside.map { roundedRect($0.intersection(points)) }
        return row
    }
}
