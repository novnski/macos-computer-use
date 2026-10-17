import AppKit
import ScreenCaptureKit

/// `macos_screenshot {displayId}`: one display, drawing only the windows of apps this session may
/// use (docs/features/capture-privacy.md, items 1–13). Windows are chosen, never excluded: each
/// chosen window is captured on its own and composited at its screen position over a neutral fill.
final class DisplayCaptureResult: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: Result<(CGImage, [Int: CGRect]), Error>?
    func set(_ value: Result<(CGImage, [Int: CGRect]), Error>) { lock.lock(); if stored == nil { stored = value }; lock.unlock() }
    func get() -> Result<(CGImage, [Int: CGRect]), Error>? { lock.lock(); defer { lock.unlock() }; return stored }
}

extension Worker {
    func activeDisplays() -> [CGDirectDisplayID] {
        var count: UInt32 = 0
        guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return [] }
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
        guard CGGetActiveDisplayList(count, &ids, &count) == .success else { return [] }
        return Array(ids.prefix(Int(count)))
    }

    func displayScreenshot(_ input: [String: Any]) throws -> [String: Any] {
        let options = try ImageOutputOptions(input["image"])
        if let app = input["app"] as? String, !app.isEmpty { try fail("invalid_input", "Pass either app (one window) or displayId (one display), not both") }
        if input["windowId"] != nil, !(input["windowId"] is NSNull) { try fail("invalid_input", "windowId selects a window of app; a display capture takes displayId only") }
        guard let number = input["displayId"] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              number.doubleValue.rounded() == number.doubleValue, number.doubleValue > 0, number.doubleValue <= Double(UInt32.max) else {
            try fail("invalid_input", "displayId must be a display ID from macos_layout (cua.getLayout() in js)")
        }
        let displayID = CGDirectDisplayID(number.uint32Value)
        let active = activeDisplays()
        guard active.contains(displayID) else {
            throw Failure(code: "display_not_found", message: "Display \(displayID) is not active. Use a displayId from macos_layout (cua.getLayout() in js).",
                          details: ["activeDisplayIds": active.map { Int($0) }])
        }
        guard CGPreflightScreenCaptureAccess() else { try fail("screen_recording_permission_required", "Enable Screen & System Audio Recording permission for macOS Computer Use Worker, then restart this MCP server.") }
        try CapturePrivacy.requireAccessibility("A display capture")
        let displayBounds = CGDisplayBounds(displayID)
        // `apps` only narrows what the rules allow (capture-privacy.md, item 1b).
        var requested: [String]?
        if let raw = input["apps"], !(raw is NSNull) {
            guard let list = raw as? [String], (1...50).contains(list.count), list.allSatisfy({ !$0.isEmpty && $0.count <= 1024 }) else {
                try fail("invalid_input", "apps must list 1 to 50 bundle IDs, app names or PIDs")
            }
            requested = list
        }
        func wanted(_ app: NSRunningApplication) -> Bool {
            guard let requested = requested else { return true }
            return requested.contains { $0 == app.bundleIdentifier || $0 == app.localizedName || $0 == String(app.processIdentifier) }
        }
        var notRequested = 0

        // Which windows to draw: on screen, on this display, owned by an app this session may capture.
        let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        var decisions: [pid_t: (allowed: Bool, neverCapture: Bool)] = [:]
        var drawn: [(id: Int, pid: pid_t, bounds: CGRect, layer: Int)] = []
        var excludedWindows = 0, neverCaptureWindows = 0
        var apps: [pid_t: NSRunningApplication] = [:]
        for row in rows {
            guard let owner = row[kCGWindowOwnerPID as String] as? Int, let id = row[kCGWindowNumber as String] as? Int,
                  let rect = (row[kCGWindowBounds as String] as? [String: Any]).flatMap({ CGRect(dictionaryRepresentation: $0 as CFDictionary) }),
                  rect.intersects(displayBounds), rect.width > 0, rect.height > 0,
                  (row[kCGWindowAlpha as String] as? Double ?? 1) > 0 else { continue }
            let pid = pid_t(owner)
            if requested != nil, !(runningApplication(pid).map(wanted) ?? false) { notRequested += 1; continue }
            if decisions[pid] == nil {
                var allowed = false, never = false
                if pid != getpid(), let app = runningApplication(pid), !app.isTerminated {
                    let target = ConsentTarget.of(app)
                    if CapturePrivacy.exclusion(target) != nil { never = true }
                    else if case .allow = Consent.shared.evaluate(self, "screenshot", input, target) { allowed = true; apps[pid] = app }
                }
                decisions[pid] = (allowed, never)
            }
            let decision = decisions[pid]!
            if decision.allowed { drawn.append((id, pid, rect, row[kCGWindowLayer as String] as? Int ?? 0)) }
            else { excludedWindows += 1; if decision.neverCapture { neverCaptureWindows += 1 } }
        }
        // The menu-bar item shows every drawn app as being captured. An app the user stopped from the
        // menu bar for this session is left out instead of failing the capture.
        var begun = 0
        defer { for _ in 0..<begun { feedback.finish() } }
        var stopped = Set<pid_t>()
        for pid in Array(Set(drawn.map { $0.pid })).sorted() {
            do { try feedback.begin(app: apps[pid]?.localizedName ?? "App", operation: "capturing", session: sessionID, pid: pid); begun += 1 }
            catch let failure as Failure where failure.code == "app_stopped_by_user" { stopped.insert(pid); decisions[pid] = (false, false) }
        }
        excludedWindows += drawn.filter { stopped.contains($0.pid) }.count
        drawn.removeAll { stopped.contains($0.pid) }
        let excludedApps = decisions.values.filter { !$0.allowed }.count
        let pids = Array(Set(drawn.map { $0.pid })).sorted()

        // Front to back, as the window server lists them; drawn back to front below.
        let order = drawn.map { UInt32($0.id) }
        let wanted = Set(order)
        let displayScale = CGFloat(CGDisplayCopyDisplayMode(displayID).map { Double($0.pixelWidth) / Double(max(1, displayBounds.width)) } ?? 2)
        let result = DisplayCaptureResult()
        let started = Date()
        let task = Task.detached {
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
                // The window list is rechecked against the owner chosen above, so a reused window ID never
                // brings in another app's window.
                let windows = content.windows.filter { window in
                    wanted.contains(window.windowID) && pids.contains(window.owningApplication?.processID ?? -1)
                }
                // Each window is captured on its own and composited at its screen position. A display
                // filter that includes windows drew them at the display's origin on macOS 27.0.1
                // (artifacts/capture-privacy-2026-10-16T22-38-20-985Z), which would put the secure-field
                // fill in the wrong place; per-window captures are the path window screenshots already use.
                var images: [UInt32: CGImage] = [:]
                try await withThrowingTaskGroup(of: (UInt32, CGImage?).self) { group in
                    for window in windows {
                        group.addTask {
                            let filter = SCContentFilter(desktopIndependentWindow: window)
                            let configuration = SCStreamConfiguration()
                            configuration.width = max(1, Int(window.frame.width * CGFloat(filter.pointPixelScale)))
                            configuration.height = max(1, Int(window.frame.height * CGFloat(filter.pointPixelScale)))
                            configuration.showsCursor = false
                            configuration.capturesAudio = false
                            configuration.ignoreShadowsSingleWindow = true
                            do { return (window.windowID, try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)) }
                            catch where ScreenCaptureConsent.isDeclined(error) { throw error }
                            // A window that closed meanwhile is left out (and not listed).
                            catch { return (window.windowID, nil) }
                        }
                    }
                    for try await (id, image) in group { if let image = image { images[id] = image } }
                }
                let width = max(1, Int(displayBounds.width * displayScale)), height = max(1, Int(displayBounds.height * displayScale))
                guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                              space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else {
                    try fail("capture_encode_failed", "Could not prepare the display image")
                }
                context.setFillColor(CapturePrivacy.background)
                context.fill(CGRect(x: 0, y: 0, width: width, height: height))
                context.interpolationQuality = .high
                var frames: [Int: CGRect] = [:]
                for id in order.reversed() {
                    guard let image = images[id], let window = windows.first(where: { $0.windowID == id }) else { continue }
                    let frame = window.frame
                    let x = (frame.minX - displayBounds.minX) * displayScale, y = (frame.minY - displayBounds.minY) * displayScale
                    context.draw(image, in: CGRect(x: x, y: CGFloat(height) - y - frame.height * displayScale, width: frame.width * displayScale, height: frame.height * displayScale))
                    frames[Int(id)] = frame
                }
                guard let image = context.makeImage() else { try fail("capture_encode_failed", "Could not compose the display image") }
                result.set(.success((image, frames)))
            } catch { result.set(.failure(error)) }
        }
        let deadline = Date().addingTimeInterval(8)
        while result.get() == nil, Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.01)) }
        guard let completed = result.get() else { task.cancel(); try fail("capture_timeout", "ScreenCaptureKit did not return the display image within 8 seconds") }
        let image: CGImage, captured: [Int: CGRect]
        do { (image, captured) = try completed.get(); ScreenCaptureConsent.shared.record(nil) }
        catch { ScreenCaptureConsent.shared.record(error); if ScreenCaptureConsent.isDeclined(error) { throw ScreenCaptureConsent.failure }; throw error }
        try feedback.check()

        // Secure fields of every drawn app, from its AX windows (sheets are children of their window).
        var scan = CapturePrivacy.Scan()
        scan.started = started
        let scanDeadline = Date().addingTimeInterval(CapturePrivacy.timeLimit * 2)
        for pid in pids where drawn.contains(where: { $0.pid == pid && $0.layer == 0 }) {
            let windows = CapturePrivacy.axWindows(pid).filter { CapturePrivacy.rawFrame($0)?.intersects(displayBounds) ?? true }
            if windows.isEmpty { scan.incomplete("window_not_accessible"); continue }
            var own = CapturePrivacy.Scan()
            CapturePrivacy.scan(pid: pid, roots: windows, deadline: min(scanDeadline, Date().addingTimeInterval(CapturePrivacy.timeLimit)), into: &own)
            scan.regions += own.regions
            scan.scanned += own.scanned
            if let reason = own.reason { scan.incomplete(reason) }
        }
        scan.finished = Date()
        let listed = drawn.filter { captured[$0.id] != nil }
        let frame = CapturedFrame(image: image, windowId: 0, pid: 0, bounds: displayBounds, pixelWidth: image.width, pixelHeight: image.height,
                                  capturedAt: Date(), displayId: Int(displayID), pids: pids,
                                  extra: ["windows": listed.map { window -> [String: Any] in
                                            let app = apps[window.pid]
                                            return ["windowId": window.id, "pid": Int(window.pid), "app": app?.localizedName ?? "", "bundleId": app?.bundleIdentifier ?? "",
                                                    "bounds": roundedRect(captured[window.id] ?? window.bounds), "layer": window.layer]
                                          },
                                          "excluded": ["windows": excludedWindows + (drawn.count - listed.count), "apps": excludedApps, "neverCapture": neverCaptureWindows,
                                                       "notRequested": notRequested],
                                          "appRules": "off", "approvalAuthority": "harness",
                                          "background": CapturePrivacy.backgroundHex,
                                          "coordinateSpace": "screen-points"])
        return try returnImage(CapturePrivacy.redact(frame, scan), options: options)
    }
}
