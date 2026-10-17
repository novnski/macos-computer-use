import AppKit
import ApplicationServices

/// Secure-field redaction and the never-capture list (docs/features/capture-privacy.md). Every image
/// the worker produces passes through `redact` at full density before it is encoded, retained for
/// zoom, read by OCR, written to a recording or saved as a thumbnail.
enum CapturePrivacy {
    /// Fill for secure fields and the neutral background of display captures (sRGB).
    static let fill = CGColor(srgbRed: 120 / 255, green: 120 / 255, blue: 120 / 255, alpha: 1)
    static let fillHex = "#787878"
    static let background = CGColor(srgbRed: 40 / 255, green: 40 / 255, blue: 44 / 255, alpha: 1)
    static let backgroundHex = "#28282C"
    /// Points added on every side of a field's frame.
    static let padding: CGFloat = 2
    static let nodeLimit = 6000, depthLimit = 40
    static let timeLimit: TimeInterval = 0.4

    // MARK: Never-capture list

    /// Why an app is never captured, or nil. The user's per-app choice in Apps… wins over the default
    /// (password managers and Keychain Access).
    static func exclusion(_ target: ConsentTarget) -> String? {
        if let choice = Consent.shared.storedApps[target.key]?["neverCapture"] as? Bool { return choice ? "user_list" : nil }
        switch ConsentCategories.category(target, testMode: Consent.testMode).0 {
        case .passwordManager: return "password_manager"
        case .keychain: return "keychain"
        default: return nil
        }
    }
    static func exclusion(pid: pid_t) -> String? {
        guard let app = NSRunningApplication(processIdentifier: pid) ?? NSWorkspace.shared.runningApplications.first(where: { $0.processIdentifier == pid }) else { return nil }
        return exclusion(.of(app))
    }
    static func excludedFailure(_ target: ConsentTarget, _ reason: String) -> Failure {
        let why = reason == "user_list" ? "the user put it on the never-capture list" : reason == "keychain" ? "it is Keychain Access" : "it is a password manager"
        return Failure(code: "capture_excluded",
                       message: "macOS Computer Use never captures \(target.name)'s windows (\(why)). No image, OCR or recording was made. Accessibility reads still follow its consent settings. Only the user can change this, with Never capture in Apps in the menu-bar item.",
                       details: ["reason": reason, "app": target.json, "changeableBy": "the user, in Apps in the macOS Computer Use menu-bar item"])
    }
    /// Throws `capture_excluded` for an app on the list. Main thread.
    static func refuseExcluded(_ app: NSRunningApplication) throws {
        let target = ConsentTarget.of(app)
        if let reason = exclusion(target) { throw excludedFailure(target, reason) }
    }
    static func refuseExcluded(pid: pid_t) throws {
        guard let app = NSRunningApplication(processIdentifier: pid) ?? NSWorkspace.shared.runningApplications.first(where: { $0.processIdentifier == pid }) else { return }
        try refuseExcluded(app)
    }
    static func requireAccessibility(_ what: String) throws {
        guard AXIsProcessTrusted() else {
            try fail("accessibility_permission_required", "\(what) needs Accessibility permission to find and fill secure text fields; without it no image is returned. Enable macOS Computer Use Worker in System Settings > Privacy & Security > Accessibility.")
        }
    }

    // MARK: Finding secure fields

    struct Scan {
        /// Field frames in global screen points, padded.
        var regions: [CGRect] = []
        var complete = true
        var reason: String?
        var scanned = 0
        var started = Date()
        var finished = Date()
        var source = "scan"
        mutating func incomplete(_ why: String) { if complete { complete = false; reason = why } }
        var json: [String: Any] {
            var row: [String: Any] = ["complete": complete, "scanned": scanned, "source": source, "fill": CapturePrivacy.fillHex,
                                      "ms": (finished.timeIntervalSince(started) * 10000).rounded() / 10]
            if let reason = reason { row["reason"] = reason }
            return row
        }
    }

    /// The app's AX windows, as Worker.axWindows lists them, without needing a Worker.
    static func axWindows(_ pid: pid_t) -> [AXUIElement] {
        let root = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(root, 0.25)
        var result: [AXUIElement] = []
        func add(_ value: CFTypeRef?) {
            guard let value = value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return }
            let window = unsafeBitCast(value, to: AXUIElement.self)
            if !result.contains(where: { CFEqual($0, window) }) { result.append(window) }
        }
        add(raw(root, kAXMainWindowAttribute))
        add(raw(root, kAXFocusedWindowAttribute))
        for window in raw(root, kAXWindowsAttribute) as? [AXUIElement] ?? [] { add(window) }
        return result
    }
    /// One AX read without the paired-capture bookkeeping of `attribute()`: a scan must not mark a
    /// validated read as failed.
    static func raw(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
        var value: CFTypeRef?
        return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
    }
    static func rawFrame(_ element: AXUIElement) -> CGRect? {
        guard let position = raw(element, kAXPositionAttribute), let size = raw(element, kAXSizeAttribute),
              CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
        var point = CGPoint.zero, dimensions = CGSize.zero
        guard AXValueGetValue(unsafeBitCast(position, to: AXValue.self), .cgPoint, &point),
              AXValueGetValue(unsafeBitCast(size, to: AXValue.self), .cgSize, &dimensions) else { return nil }
        return CGRect(origin: point, size: dimensions)
    }

    /// Breadth-first walk of `roots` for secure text fields, one IPC per element. Never descends into
    /// a secure field. Bounded by `nodeLimit`, `depthLimit` and `deadline`; a hit bound marks the scan
    /// incomplete. The focused element is checked as well, so a field being typed into is found even
    /// when the walk runs out.
    static func scan(pid: pid_t, roots: [AXUIElement], deadline: Date, into result: inout Scan) {
        let attributes = [kAXSubroleAttribute, kAXChildrenAttribute] as CFArray
        var queue: [(AXUIElement, Int)] = roots.map { ($0, 0) }
        var seen = Set<CFHashCode>()
        var index = 0
        func addField(_ element: AXUIElement) {
            guard let rect = rawFrame(element), rect.width > 0, rect.height > 0 else { return }
            let padded = rect.insetBy(dx: -padding, dy: -padding)
            if !result.regions.contains(where: { $0 == padded }) { result.regions.append(padded) }
        }
        while index < queue.count {
            if result.scanned >= nodeLimit { result.incomplete("node_limit"); break }
            if Date() >= deadline { result.incomplete("time_limit"); break }
            let (element, depth) = queue[index]
            index += 1
            guard seen.insert(CFHash(element)).inserted else { continue }
            AXUIElementSetMessagingTimeout(element, 0.25)
            var values: CFArray?
            result.scanned += 1
            guard AXUIElementCopyMultipleAttributeValues(element, attributes, AXCopyMultipleAttributeOptions(rawValue: 0), &values) == .success,
                  let row = values as? [Any], row.count == 2 else { continue }
            if (row[0] as? String) == kAXSecureTextFieldSubrole { addField(element); continue }
            guard let children = row[1] as? [AXUIElement], !children.isEmpty else { continue }
            if depth + 1 > depthLimit { result.incomplete("depth_limit"); continue }
            for child in children { queue.append((child, depth + 1)) }
        }
        let root = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(root, 0.25)
        if let focused = raw(root, kAXFocusedUIElementAttribute), CFGetTypeID(focused) == AXUIElementGetTypeID() {
            let element = unsafeBitCast(focused, to: AXUIElement.self)
            if (raw(element, kAXSubroleAttribute) as? String) == kAXSecureTextFieldSubrole { addField(element) }
        }
    }

    /// Secure fields in one window of `pid`, in screen points as of the scan, plus the window's AX frame
    /// at that moment (to map fields onto a capture of a window that moved in between).
    static func scanWindow(pid: pid_t, windowId: Int, captureBounds: CGRect, timeLimit: TimeInterval = timeLimit) -> (Scan, CGRect?) {
        var result = Scan()
        let windows = axWindows(pid)
        var match = windows.first { TopologyPrivate.windowID($0) == windowId }
        if match == nil {
            match = windows.first { window in
                guard let rect = rawFrame(window) else { return false }
                return abs(rect.minX - captureBounds.minX) < 2 && abs(rect.minY - captureBounds.minY) < 2
                    && abs(rect.width - captureBounds.width) < 2 && abs(rect.height - captureBounds.height) < 2
            }
        }
        let roots: [AXUIElement]
        var axFrame: CGRect?
        if let window = match { roots = [window]; axFrame = rawFrame(window) }
        else if !windows.isEmpty {
            // The capture's window has no AX element of its own (a sheet or panel): fields are found in
            // the app's windows and kept where they overlap the capture.
            roots = windows; result.incomplete("window_not_matched")
        } else { roots = []; result.incomplete("window_not_accessible") }
        scan(pid: pid, roots: roots, deadline: Date().addingTimeInterval(timeLimit), into: &result)
        result.finished = Date()
        return (result, axFrame)
    }

    /// Secure fields of a paired capture's validated observation (exact for its image): those inside
    /// the captured window's subtree, found by the window row whose frame is the capture's. Without
    /// such a row every secure field of the app is used (more is filled, never less).
    static func fromObservation(_ elements: [[String: Any]], window: CGRect) -> Scan {
        var result = Scan()
        result.source = "observation"
        result.scanned = elements.count
        func rect(_ row: [String: Any]) -> CGRect? {
            guard let bounds = row["bounds"] as? [String: Double], let x = bounds["x"], let y = bounds["y"],
                  let width = bounds["width"], let height = bounds["height"] else { return nil }
            return CGRect(x: x, y: y, width: width, height: height)
        }
        var parents: [String: String] = [:]
        for row in elements { if let id = row["elementId"] as? String, let parent = row["parent"] as? String { parents[id] = parent } }
        let windowIds = Set(elements.compactMap { row -> String? in
            guard row["role"] as? String == kAXWindowRole, let frame = rect(row),
                  abs(frame.minX - window.minX) < 1, abs(frame.minY - window.minY) < 1,
                  abs(frame.width - window.width) < 1, abs(frame.height - window.height) < 1 else { return nil }
            return row["elementId"] as? String
        })
        func inWindow(_ id: String) -> Bool {
            var current: String? = id, hops = 0
            while let next = current, hops < 64 { if windowIds.contains(next) { return true }; current = parents[next]; hops += 1 }
            return false
        }
        for row in elements where row["secure"] as? Bool == true {
            if !windowIds.isEmpty, let id = row["elementId"] as? String, !inWindow(id) { continue }
            guard let bounds = row["bounds"] as? [String: Double], let x = bounds["x"], let y = bounds["y"],
                  let width = bounds["width"], let height = bounds["height"], width > 0, height > 0 else { continue }
            result.regions.append(CGRect(x: x, y: y, width: width, height: height).insetBy(dx: -padding, dy: -padding))
        }
        result.finished = Date()
        return result
    }

    // MARK: Filling

    /// `regions` (screen points) mapped into the frame's pixels, clipped to the image.
    static func pixels(_ regions: [CGRect], frame: CapturedFrame) -> [CGRect] {
        guard frame.bounds.width > 0, frame.bounds.height > 0 else { return [] }
        let sx = CGFloat(frame.image.width) / frame.bounds.width, sy = CGFloat(frame.image.height) / frame.bounds.height
        let full = CGRect(x: 0, y: 0, width: frame.image.width, height: frame.image.height)
        return regions.compactMap { rect in
            let mapped = CGRect(x: (rect.minX - frame.bounds.minX) * sx, y: (rect.minY - frame.bounds.minY) * sy,
                                width: rect.width * sx, height: rect.height * sy).integral.intersection(full)
            return mapped.isNull || mapped.isEmpty ? nil : mapped
        }
    }

    /// Fills `rects` (pixels, top-left origin) of `image`; nil when nothing intersects.
    static func fill(_ image: CGImage, _ rects: [CGRect]) throws -> CGImage {
        guard !rects.isEmpty else { return image }
        let sRGB = CGColorSpace(name: CGColorSpace.sRGB)!
        let space = image.colorSpace.flatMap { $0.model == .rgb ? $0 : nil } ?? sRGB
        let info = CGImageAlphaInfo.premultipliedLast.rawValue
        guard let context = CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: info)
            ?? CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0, space: sRGB, bitmapInfo: info) else {
            try fail("capture_encode_failed", "Could not prepare the capture for secure-field redaction; no image was returned")
        }
        let height = CGFloat(image.height)
        context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        context.setFillColor(fill)
        for rect in rects { context.fill(CGRect(x: rect.minX, y: height - rect.maxY, width: rect.width, height: rect.height)) }
        guard let filled = context.makeImage() else { try fail("capture_encode_failed", "Secure-field redaction failed; no image was returned") }
        return filled
    }

    /// The frame with every region filled and the redaction recorded on it. Regions are clipped to
    /// the frame's bounds; regions outside it are dropped (and not counted).
    static func redact(_ frame: CapturedFrame, _ scan: Scan) throws -> CapturedFrame {
        let regions = scan.regions.map { $0.intersection(frame.bounds) }.filter { !$0.isNull && !$0.isEmpty }
        var result = frame
        result.image = try fill(frame.image, pixels(regions, frame: frame))
        result.redactedRegions = regions
        result.redaction = scan.json
        return result
    }
    /// A plain window capture: scan right after the pixels were taken, map window-relative.
    static func redactWindow(_ frame: CapturedFrame) throws -> CapturedFrame {
        try redact(frame, windowScan(frame))
    }
    private static func windowScan(_ frame: CapturedFrame) -> Scan {
        var (scan, axFrame) = scanWindow(pid: frame.pid, windowId: frame.windowId, captureBounds: frame.bounds)
        if let axFrame = axFrame {
            if abs(axFrame.width - frame.bounds.width) > 2 || abs(axFrame.height - frame.bounds.height) > 2 { scan.incomplete("window_resized") }
            let dx = frame.bounds.minX - axFrame.minX, dy = frame.bounds.minY - axFrame.minY
            scan.regions = scan.regions.map { $0.offsetBy(dx: dx, dy: dy) }
        }
        return scan
    }
    /// A paired capture whose observation was truncated: the window scan's fields join the
    /// observation's (docs/features/tool-loop.md, section 5).
    static func addWindowScan(_ frame: CapturedFrame, to fields: inout Scan) {
        let scan = windowScan(frame)
        for region in scan.regions where !fields.regions.contains(region) { fields.regions.append(region) }
        fields.scanned += scan.scanned
        fields.source = "observation+scan"
        if !scan.complete { fields.incomplete(scan.reason ?? "scan_incomplete") }
        fields.finished = Date()
    }

    /// Fills normalized regions (0…1 of the frame) in a BGRA pixel buffer in place.
    static func fill(_ buffer: CVPixelBuffer, normalized regions: [CGRect]) {
        guard !regions.isEmpty, CVPixelBufferGetPixelFormatType(buffer) == kCVPixelFormatType_32BGRA else { return }
        CVPixelBufferLockBaseAddress(buffer, [])
        defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
        guard let base = CVPixelBufferGetBaseAddress(buffer) else { return }
        let width = CVPixelBufferGetWidth(buffer), height = CVPixelBufferGetHeight(buffer), row = CVPixelBufferGetBytesPerRow(buffer)
        let full = CGRect(x: 0, y: 0, width: width, height: height)
        var pixel: UInt32 = 0
        withUnsafeMutableBytes(of: &pixel) { bytes in bytes[0] = 120; bytes[1] = 120; bytes[2] = 120; bytes[3] = 255 }
        for region in regions {
            let rect = CGRect(x: region.minX * CGFloat(width), y: region.minY * CGFloat(height),
                              width: region.width * CGFloat(width), height: region.height * CGFloat(height)).integral.intersection(full)
            guard !rect.isNull, !rect.isEmpty else { continue }
            for y in Int(rect.minY)..<Int(rect.maxY) {
                let start = base.advanced(by: y * row + Int(rect.minX) * 4).assumingMemoryBound(to: UInt32.self)
                start.initialize(repeating: pixel, count: Int(rect.width))
            }
        }
    }

    /// Redaction metadata for a returned image: counts, the filled frames in screen points, and how
    /// they were found.
    static func json(_ frame: CapturedFrame) -> [String: Any] {
        var row: [String: Any] = ["redactions": frame.redactedRegions.count, "redactedRegions": frame.redactedRegions.map(roundedRect)]
        if let redaction = frame.redaction { row["redaction"] = redaction }
        return row
    }
}
