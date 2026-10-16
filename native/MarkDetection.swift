import CoreGraphics
import Foundation
import Vision

// Set-of-marks detection (docs/features/marks.md). Apple's on-device Vision requests find text
// lines, rectangles and contours in a window capture; this file's own geometry fuses them with the
// window's accessibility frames into numbered marks. No model is downloaded and nothing here
// touches the network. Everything is in window-relative points (top-left origin) so the caller
// maps marks to screen points with one offset.

/// A clickable region found in one capture.
struct DetectedMark {
    var rect: CGRect
    var kind: String
    var label: String = ""
    var near: String = ""
    var sources: Set<String>
    var elementId: String?
    var confidence: Double?
    var priority: Double
    /// An AX control (button, field…) owns the shapes and text inside it; an AX image or group with a
    /// click handler (a web <canvas>) does not: controls drawn inside it keep their own marks.
    var absorbs = false
}

/// An accessibility element of the captured window, in window points.
struct AXMarkInput {
    let rect: CGRect
    let role: String
    let label: String
    let elementId: String
    /// Interactive elements become marks; text leaves only suppress duplicate OCR marks.
    let interactive: Bool
}

struct MarkDetectionOptions {
    var maxMarks = 150
    var minSize: CGFloat = 8
    var useAX = true
    var useText = true
    var useShapes = true
}

struct TextFinding {
    var rect: CGRect
    var text: String
    let confidence: Double
    /// Leading or trailing tokens without letters or digits (a radio circle read as "•", a popup
    /// arrow as "▾"): drawn controls, not text. The line's rect and text exclude them.
    var symbols: [CGRect] = []
}

/// `source`: "rect" (VNDetectRectanglesRequest), "contour" (VNDetectContoursRequest on the capture)
/// or "region" (VNDetectContoursRequest on a map of difference from the background colour, which
/// finds light or mid-tone controls that a dark-on-light threshold misses).
struct ShapeFinding { let rect: CGRect; let source: String; let confidence: Double }

enum MarkDetector {
    static func points(_ normalized: CGRect, _ size: CGSize) -> CGRect {
        CGRect(x: normalized.minX * size.width, y: (1 - normalized.maxY) * size.height,
               width: normalized.width * size.width, height: normalized.height * size.height)
    }

    /// Text lines from Vision observations, with symbol tokens split off.
    static func textFindings(_ observations: [VNRecognizedTextObservation], windowSize: CGSize) -> [TextFinding] {
        observations.compactMap { observation in
            guard let candidate = observation.topCandidates(1).first else { return nil }
            let text = candidate.string
            var finding = TextFinding(rect: points(observation.boundingBox, windowSize), text: text, confidence: Double(candidate.confidence))
            var tokens: [Range<String.Index>] = []
            var cursor = text.startIndex
            while cursor < text.endIndex, let start = text[cursor...].firstIndex(where: { !$0.isWhitespace }) {
                let end = text[start...].firstIndex(where: { $0.isWhitespace }) ?? text.endIndex
                tokens.append(start..<end)
                cursor = end
            }
            // A token with no letters or digits, or a lone circle- or box-like letter that is really a
            // drawn radio button, checkbox or arrow ("O Small", "o", "x").
            func symbol(_ range: Range<String.Index>) -> Bool {
                let token = text[range]
                return !token.contains { $0.isLetter || $0.isNumber } || (token.count == 1 && "oO0xX".contains(token))
            }
            guard tokens.count > 1, let first = tokens.first, let last = tokens.last, symbol(first) || symbol(last) else { return finding }
            var kept = tokens
            for range in [first, last] where symbol(range) {
                guard let box = try? candidate.boundingBox(for: range)?.boundingBox else { continue }
                finding.symbols.append(points(box, windowSize))
                kept.removeAll { $0 == range }
            }
            guard let start = kept.first?.lowerBound, let end = kept.last?.upperBound else { return finding }
            finding.text = String(text[start..<end])
            for box in finding.symbols {
                if box.midX < finding.rect.midX { finding.rect = CGRect(x: box.maxX, y: finding.rect.minY, width: max(1, finding.rect.maxX - box.maxX), height: finding.rect.height) }
                else { finding.rect = CGRect(x: finding.rect.minX, y: finding.rect.minY, width: max(1, box.minX - finding.rect.minX), height: finding.rect.height) }
            }
            return finding
        }
    }

    /// Rectangles and contours on the full-density image, mapped to window points. Runs
    /// synchronously; call it off the main thread. A failed request drops only its own source.
    static func detectShapes(_ image: CGImage, windowSize: CGSize, minSize: CGFloat) -> (shapes: [ShapeFinding], errors: [String: String]) {
        var found: [ShapeFinding] = []
        var errors: [String: String] = [:]
        let rectangles = VNDetectRectanglesRequest()
        rectangles.maximumObservations = 0
        rectangles.minimumAspectRatio = 0.05
        rectangles.maximumAspectRatio = 1
        rectangles.quadratureTolerance = 25
        rectangles.minimumConfidence = 0.3
        rectangles.minimumSize = Float(max(0.005, min(0.5, minSize / max(1, min(windowSize.width, windowSize.height)))))
        do {
            try VNImageRequestHandler(cgImage: image, options: [:]).perform([rectangles])
            for observation in rectangles.results ?? [] {
                found.append(ShapeFinding(rect: points(observation.boundingBox, windowSize), source: "rect", confidence: Double(observation.confidence)))
            }
        } catch { errors["rect"] = (error as NSError).localizedDescription }
        do { found += try contours(image, windowSize: windowSize, minSize: minSize, source: "contour", contrast: 2) }
        catch { errors["contour"] = (error as NSError).localizedDescription }
        if let map = differenceMap(image, windowSize: windowSize) {
            do { found += try contours(map, windowSize: windowSize, minSize: minSize, source: "region", contrast: 1) }
            catch { errors["region"] = (error as NSError).localizedDescription }
        } else { errors["region"] = "Could not build the background difference map" }
        return (found, errors)
    }

    /// Bounding boxes of top-level contours and their children (a control drawn on a panel is a
    /// child of the panel's contour); deeper levels are glyph details.
    static func contours(_ image: CGImage, windowSize: CGSize, minSize: CGFloat, source: String, contrast: Float) throws -> [ShapeFinding] {
        let request = VNDetectContoursRequest()
        request.maximumImageDimension = min(2048, max(image.width, image.height))
        request.contrastAdjustment = contrast
        request.detectsDarkOnLight = true
        try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
        guard let observation = request.results?.first else { return [] }
        var found: [ShapeFinding] = []
        var queue: [(VNContour, Int)] = observation.topLevelContours.map { ($0, 0) }
        var visited = 0
        while !queue.isEmpty, visited < 5000 {
            let (contour, depth) = queue.removeFirst()
            visited += 1
            let rect = points(contour.normalizedPath.boundingBox, windowSize)
            if rect.width >= minSize, rect.height >= minSize { found.append(ShapeFinding(rect: rect, source: source, confidence: 0.5)) }
            if depth < 2 { queue += contour.childContours.map { ($0, depth + 1) } }
        }
        return found
    }

    /// A grayscale image at one pixel per point: white where a pixel matches the window's dominant
    /// (background) colour, darker the more it differs. Light grey tiles and orange or green
    /// controls on white become dark shapes the contour request can trace.
    static func differenceMap(_ image: CGImage, windowSize: CGSize) -> CGImage? {
        let width = max(1, Int(windowSize.width.rounded())), height = max(1, Int(windowSize.height.rounded()))
        var pixels = [UInt8](repeating: 0, count: width * height * 4)
        let sRGB = CGColorSpace(name: CGColorSpace.sRGB)!
        let drawn = pixels.withUnsafeMutableBytes { buffer -> Bool in
            guard let context = CGContext(data: buffer.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                                          space: sRGB, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return false }
            context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1)); context.fill(CGRect(x: 0, y: 0, width: width, height: height))
            context.interpolationQuality = .medium
            context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        guard drawn else { return nil }
        // Dominant colour: the fullest 4-bit-per-channel bin, averaged for precision.
        var bins = [Int](repeating: 0, count: 4096)
        var stride = 0
        while stride < pixels.count {
            bins[Int(pixels[stride] >> 4) << 8 | Int(pixels[stride + 1] >> 4) << 4 | Int(pixels[stride + 2] >> 4)] += 1
            stride += 12
        }
        let dominant = bins.indices.max { bins[$0] < bins[$1] } ?? 4095
        var sum = (0, 0, 0, 0)
        stride = 0
        while stride < pixels.count {
            if Int(pixels[stride] >> 4) << 8 | Int(pixels[stride + 1] >> 4) << 4 | Int(pixels[stride + 2] >> 4) == dominant {
                sum = (sum.0 + Int(pixels[stride]), sum.1 + Int(pixels[stride + 1]), sum.2 + Int(pixels[stride + 2]), sum.3 + 1)
            }
            stride += 12
        }
        guard sum.3 > 0 else { return nil }
        let background = (sum.0 / sum.3, sum.1 / sum.3, sum.2 / sum.3)
        var gray = [UInt8](repeating: 255, count: width * height)
        for index in 0..<(width * height) {
            let base = index * 4
            let difference = max(abs(Int(pixels[base]) - background.0), abs(Int(pixels[base + 1]) - background.1), abs(Int(pixels[base + 2]) - background.2))
            gray[index] = UInt8(255 - min(255, difference * 8))
        }
        guard let provider = CGDataProvider(data: Data(gray) as CFData) else { return nil }
        return CGImage(width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 8, bytesPerRow: width, space: CGColorSpaceCreateDeviceGray(),
                       bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.none.rawValue), provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
    }

    static func iou(_ a: CGRect, _ b: CGRect) -> Double {
        let overlap = a.intersection(b)
        guard !overlap.isNull, overlap.width > 0, overlap.height > 0 else { return 0 }
        let inter = Double(overlap.width * overlap.height)
        return inter / (Double(a.width * a.height) + Double(b.width * b.height) - inter)
    }
    static func center(_ rect: CGRect) -> CGPoint { CGPoint(x: rect.midX, y: rect.midY) }
    static func area(_ rect: CGRect) -> Double { Double(rect.width * rect.height) }
    /// `inner` lies inside `outer`, allowing `slack` points of overhang.
    static func contains(_ outer: CGRect, _ inner: CGRect, slack: CGFloat = 2) -> Bool { outer.insetBy(dx: -slack, dy: -slack).contains(inner) }
    static func overlapFraction(_ rect: CGRect, covered by: CGRect) -> Double {
        let overlap = rect.intersection(by)
        return overlap.isNull ? 0 : area(overlap) / max(1, area(rect))
    }

    static func kind(role: String) -> String {
        switch role {
        case "AXButton", "AXMenuButton": return "button"
        case "AXPopUpButton", "AXComboBox": return "popup"
        case "AXCheckBox": return "checkbox"
        case "AXRadioButton": return "radio"
        case "AXTextField", "AXTextArea", "AXSearchField", "AXSecureTextField": return "field"
        case "AXLink": return "link"
        case "AXSlider", "AXIncrementor", "AXScrollBar": return "slider"
        case "AXTab", "AXTabGroup": return "tab"
        case "AXRow", "AXCell", "AXOutlineRow": return "row"
        case "AXMenuItem", "AXMenuBarItem": return "menu"
        case "AXDisclosureTriangle": return "disclosure"
        case "AXImage": return "image"
        default: return "control"
        }
    }

    /// Fuses accessibility frames, recognized text and detected shapes into marks in reading order.
    static func fuse(ax: [AXMarkInput], texts: [TextFinding], shapes: [ShapeFinding], windowSize: CGSize, options: MarkDetectionOptions) -> (marks: [DetectedMark], total: Int, counts: [String: Int]) {
        let window = CGRect(origin: .zero, size: windowSize)
        let windowArea = area(window)
        let minSize = options.minSize
        // Accessibility marks: interactive content elements, clipped to the window.
        var marks: [DetectedMark] = []
        if options.useAX {
            for element in ax where element.interactive {
                let rect = element.rect.intersection(window)
                guard !rect.isNull, rect.width >= 4, rect.height >= 4, area(rect) < windowArea * 0.6 else { continue }
                let kind = kind(role: element.role)
                marks.append(DetectedMark(rect: rect, kind: kind, label: element.label, sources: ["ax"], elementId: element.elementId, priority: 3,
                                          absorbs: !["control", "image", "row"].contains(kind)))
            }
        }
        let axText = options.useAX ? ax.filter { !$0.interactive }.map { $0.rect } : []
        // Text lines worth marking: readable and not empty.
        // Sparse "text" (a few characters spread over a row of icons) is OCR reading glyphs.
        let lines = options.useText ? texts.filter { line in
            let characters = line.text.filter { !$0.isWhitespace }.count
            return line.confidence >= 0.3 && line.rect.height >= 4 && characters > 0 && Double(line.rect.width) / Double(characters) <= Double(line.rect.height) * 2.5
        } : []
        let symbols = lines.flatMap { $0.symbols }
        // Shapes: clip; drop tiny ones, panels, the window itself, glyphs and boxes around text.
        var candidates: [ShapeFinding] = []
        if options.useShapes {
            for shape in shapes {
                let rect = shape.rect.intersection(window)
                guard !rect.isNull, rect.width >= minSize, rect.height >= minSize, area(rect) <= windowArea * 0.25,
                      !(rect.width > windowSize.width * 0.9 && rect.height > windowSize.height * 0.9) else { continue }
                let isSymbol = symbols.contains { iou($0, rect) >= 0.25 || rect.contains(center($0)) && area(rect) < area($0) * 4 }
                if !isSymbol {
                    // Glyph contours: inside a text line (Vision's line boxes are tighter than bold
                    // capitals, so allow vertical slack) and much smaller than the line. Inline drawn
                    // controls that OCR read as a character are exempt above (symbols).
                    if lines.contains(where: { $0.rect.insetBy(dx: -3, dy: -max(3, $0.rect.height * 0.3)).contains(rect) && area(rect) < area($0.rect) * 0.6 }) { continue }
                    // The rectangle detector also boxes text blocks: a rectangle that is mostly text.
                    if shape.source == "rect", lines.contains(where: { overlapFraction(rect, covered: $0.rect) > 0.35 && !contains(rect, $0.rect, slack: -2) || overlapFraction(rect, covered: $0.rect) > 0.4 }) { continue }
                }
                candidates.append(ShapeFinding(rect: rect, source: shape.source, confidence: shape.confidence))
            }
        }
        // Merge duplicates. Contour boxes are tight; rectangle boxes are often loose, so contours
        // and regions provide the bounds and rectangles only add support.
        candidates.sort { ($0.source == "rect" ? 1 : 0, -area($0.rect)) < ($1.source == "rect" ? 1 : 0, -area($1.rect)) }
        var merged: [(rect: CGRect, sources: Set<String>, confidence: Double)] = []
        for shape in candidates {
            // A loose rectangle around a tight contour of the same control (same centre) adds support.
            let sameControl = { (other: CGRect) -> Bool in
                shape.source == "rect" && contains(shape.rect, other, slack: 2) && area(other) >= area(shape.rect) * 0.2 &&
                    abs(other.midX - shape.rect.midX) <= max(shape.rect.width, shape.rect.height) * 0.25 &&
                    abs(other.midY - shape.rect.midY) <= max(shape.rect.width, shape.rect.height) * 0.25
            }
            if let index = merged.firstIndex(where: { iou($0.rect, shape.rect) >= 0.6 || sameControl($0.rect) }) {
                merged[index].sources.insert(shape.source)
                merged[index].confidence = max(merged[index].confidence, shape.confidence)
                continue
            }
            merged.append((shape.rect, [shape.source], shape.confidence))
        }
        // Containers: a shape holding two or more other shapes, or three or more text lines, is a
        // panel or group: drop it and keep its children. A shape holding one smaller shape keeps the
        // outer one (an icon in a tile, a knob in a switch, a tick in a checkbox), except a thin
        // track holding a knob (a slider), which keeps the knob.
        var keep = Array(repeating: true, count: merged.count)
        for (index, outer) in merged.enumerated() {
            let inner = merged.indices.filter { $0 != index && contains(outer.rect, merged[$0].rect) && area(merged[$0].rect) < area(outer.rect) * 0.8 }
            let textInside = lines.filter { contains(outer.rect, $0.rect, slack: 2) }.count
            if inner.count >= 2 || textInside >= 3 { keep[index] = false; continue }
            if let only = inner.first {
                let knob = merged[only].rect
                if outer.rect.height < knob.height * 1.6, outer.rect.width > knob.width * 3, textInside == 0 { keep[index] = false } else { keep[only] = false }
            }
        }
        var shapeMarks: [DetectedMark] = []
        for (index, shape) in merged.enumerated() where keep[index] {
            // The rectangle detector alone also boxes flat background (seen on real captures):
            // a shape needs a contour or a region behind it.
            guard shape.sources.contains("contour") || shape.sources.contains("region") else { continue }
            // Rounded window corners (transparent in the capture) trace as small corner contours.
            let r = shape.rect
            let touchesX = r.minX <= 2 || r.maxX >= windowSize.width - 2, touchesY = r.minY <= 2 || r.maxY >= windowSize.height - 2
            if touchesX, touchesY, r.width <= 32, r.height <= 32 { continue }
            // Already an accessibility mark: add the source, keep AX bounds and id.
            if let axIndex = marks.firstIndex(where: { iou($0.rect, shape.rect) >= 0.5 || ($0.absorbs && contains($0.rect, shape.rect, slack: 3)) }) {
                marks[axIndex].sources.formUnion(shape.sources)
                continue
            }
            shapeMarks.append(DetectedMark(rect: shape.rect, kind: "", sources: shape.sources, confidence: (shape.confidence * 100).rounded() / 100, priority: 1.5))
        }
        // An AX image or group holding two or more drawn controls is their container (a web canvas):
        // like a shape container it gives way to its children, so no mark sits on top of another.
        marks.removeAll { mark in
            !mark.absorbs && mark.elementId != nil && shapeMarks.filter { contains(mark.rect, $0.rect, slack: 3) }.count >= 2
        }
        // Text inside a mark labels it; text outside every mark becomes a text mark.
        var textMarks: [DetectedMark] = []
        for line in lines {
            let point = center(line.rect)
            let insideShape = shapeMarks.contains { contains($0.rect, line.rect, slack: 4) }
            if let axIndex = marks.firstIndex(where: { $0.rect.contains(point) && ($0.absorbs || !insideShape) }) {
                if marks[axIndex].label.isEmpty { marks[axIndex].label = line.text }
                marks[axIndex].sources.insert("text")
                continue
            }
            // The smallest shape around the line.
            if let shapeIndex = shapeMarks.indices.filter({ contains(shapeMarks[$0].rect, line.rect, slack: 4) })
                .min(by: { area(shapeMarks[$0].rect) < area(shapeMarks[$1].rect) }) {
                shapeMarks[shapeIndex].label = shapeMarks[shapeIndex].label.isEmpty ? line.text : shapeMarks[shapeIndex].label + " " + line.text
                shapeMarks[shapeIndex].sources.insert("text")
                shapeMarks[shapeIndex].confidence = min(shapeMarks[shapeIndex].confidence ?? 1, line.confidence)
                shapeMarks[shapeIndex].priority = 2
                continue
            }
            // Text the accessibility tree already exposes needs no mark.
            if axText.contains(where: { $0.contains(point) }) { continue }
            textMarks.append(DetectedMark(rect: line.rect, kind: "text", label: line.text, sources: ["text"], confidence: (line.confidence * 100).rounded() / 100, priority: 1))
        }
        for index in shapeMarks.indices {
            let rect = shapeMarks[index].rect
            if !shapeMarks[index].label.isEmpty { shapeMarks[index].kind = rect.width > rect.height * 4.5 ? "field" : "button"; continue }
            let small = rect.width <= 28 && rect.height <= 28
            shapeMarks[index].kind = "icon"
            // A label just to the right on the same row names a small unlabelled control.
            if small, let neighbour = lines.filter({ line in
                abs(line.rect.midY - rect.midY) <= max(6, rect.height / 2) && line.rect.minX >= rect.maxX - 2 && line.rect.minX <= rect.maxX + rect.height + 12
            }).min(by: { $0.rect.minX < $1.rect.minX }) {
                shapeMarks[index].near = neighbour.text
            }
        }
        marks += shapeMarks + textMarks
        var counts: [String: Int] = [:]
        for mark in marks { for source in mark.sources { counts[source, default: 0] += 1 } }
        let total = marks.count
        // Keep the most useful marks under the cap, then number them in reading order.
        if marks.count > options.maxMarks {
            marks.sort { $0.priority != $1.priority ? $0.priority > $1.priority : area($0.rect) > area($1.rect) }
            marks = Array(marks.prefix(options.maxMarks))
        }
        return (readingOrder(marks), total, counts)
    }

    /// Rows by vertical centre (an item joins a row when its centre is within half the smaller
    /// height of the row's first item), then left to right.
    static func readingOrder(_ marks: [DetectedMark]) -> [DetectedMark] {
        var rows: [[DetectedMark]] = []
        for mark in marks.sorted(by: { $0.rect.midY < $1.rect.midY }) {
            if let anchor = rows.last?.first, abs(anchor.rect.midY - mark.rect.midY) < max(6, min(anchor.rect.height, mark.rect.height) / 2) { rows[rows.count - 1].append(mark) }
            else { rows.append([mark]) }
        }
        return rows.flatMap { $0.sorted { $0.rect.minX < $1.rect.minX } }
    }
}
