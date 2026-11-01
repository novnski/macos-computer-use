// VM-only evidence probe: one exact fixture-owned popup, never a display or other window.
import AppKit
import ApplicationServices
import CryptoKit
import Darwin
import Foundation
import ImageIO
import ScreenCaptureKit
import Vision

@main struct TooltipWindowOCR {
    static func main() async {
        let args = CommandLine.arguments
        guard args.count == 10, let pid = Int32(args[1]), let windowID = UInt32(args[2]),
              let layer = Int(args[3]), let x = Double(args[4]), let y = Double(args[5]),
              let width = Double(args[6]), let height = Double(args[7]) else { exit(2) }
        let receiptURL = URL(fileURLWithPath: args[8]), pngURL = URL(fileURLWithPath: args[9])
        let expected = CGRect(x: x, y: y, width: width, height: height)
        var report: [String: Any] = ["outcome": "failed", "pid": Int(pid), "windowId": windowID,
                                     "layer": layer, "expectedBounds": ["x": x, "y": y, "width": width, "height": height]]
        defer {
            let data = (try? JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys])) ?? Data("{}".utf8)
            try? data.write(to: receiptURL, options: .atomic)
        }
        var virtualized: Int32 = 0
        var size = MemoryLayout<Int32>.size
        guard ProcessInfo.processInfo.environment["MACOS_COMPUTER_USE_E2E_VM"] == "1",
              sysctlbyname("kern.hv_vmm_present", &virtualized, &size, nil, 0) == 0, virtualized == 1 else {
            report["outcome"] = "refused_not_vm"; return
        }
        guard CGPreflightScreenCaptureAccess() else { report["outcome"] = "screen_grant_missing"; return }
        guard AXIsProcessTrusted() else { report["outcome"] = "accessibility_grant_missing"; return }
        guard NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == "dev.novnski.macos-computer-use.fixture.native-actions" else {
            report["outcome"] = "fixture_identity_mismatch"; return
        }
        guard expected.width > 1, expected.height > 1, expected.width <= 2048, expected.height <= 2048,
              [x, y, width, height].allSatisfy(\.isFinite), layer > 0 else { report["outcome"] = "invalid_geometry"; return }
        func close(_ left: CGRect, _ right: CGRect, tolerance: CGFloat) -> Bool {
            abs(left.minX-right.minX) <= tolerance && abs(left.minY-right.minY) <= tolerance &&
            abs(left.width-right.width) <= tolerance && abs(left.height-right.height) <= tolerance
        }
        func currentWindow() -> CGRect? {
            guard let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
            let matches = rows.filter {
                ($0[kCGWindowOwnerPID as String] as? Int) == Int(pid) &&
                ($0[kCGWindowNumber as String] as? Int) == Int(windowID) &&
                ($0[kCGWindowLayer as String] as? Int) == layer
            }
            guard matches.count == 1, let dict = matches[0][kCGWindowBounds as String] as? [String: Any] else { return nil }
            return CGRect(dictionaryRepresentation: dict as CFDictionary)
        }
        func exactHelpTag() -> Bool {
            typealias GetWindow = @convention(c) (AXUIElement, UnsafeMutablePointer<UInt32>) -> AXError
            // Optional, read-only wrapper already documented in native/TopologyPrivate.swift.
            guard let handle = dlopen(nil, RTLD_LAZY), let symbol = dlsym(handle, "_AXUIElementGetWindow") else { return false }
            defer { dlclose(handle) }
            let getWindow = unsafeBitCast(symbol, to: GetWindow.self)
            let root = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(root, 0.2)
            defer { AXUIElementSetMessagingTimeout(root, 0) }
            var raw: CFTypeRef?
            guard AXUIElementCopyAttributeValue(root, kAXChildrenAttribute as CFString, &raw) == .success,
                  let children = raw as? [AXUIElement], children.count <= 64 else { return false }
            var matches = 0
            for child in children {
                var owner: pid_t = 0
                guard AXUIElementGetPid(child, &owner) == .success, owner == pid else { continue }
                AXUIElementSetMessagingTimeout(child, 0.1)
                var id: UInt32 = 0
                var role: CFTypeRef?
                let code = getWindow(child, &id)
                let roleCode = AXUIElementCopyAttributeValue(child, kAXRoleAttribute as CFString, &role)
                AXUIElementSetMessagingTimeout(child, 0)
                if code == .success, id == windowID, roleCode == .success, (role as? String) == "AXHelpTag" { matches += 1 }
            }
            return matches == 1
        }
        guard let before = currentWindow(), close(before, expected, tolerance: 0.5), exactHelpTag() else { report["outcome"] = "window_or_ax_before_mismatch"; return }
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
            let matches = content.windows.filter { $0.windowID == windowID && $0.owningApplication?.processID == pid }
            report["shareableMatches"] = matches.count
            guard matches.count == 1, let window = matches.first else { report["outcome"] = "popup_not_shareable"; return }
            guard window.owningApplication?.bundleIdentifier == "dev.novnski.macos-computer-use.fixture.native-actions",
                  window.windowLayer == layer, close(window.frame, expected, tolerance: 4) else { report["outcome"] = "shareable_identity_or_geometry_mismatch"; return }
            let filter = SCContentFilter(desktopIndependentWindow: window)
            let scale = Double(filter.pointPixelScale)
            guard scale.isFinite, scale > 0, scale <= 8 else { report["outcome"] = "invalid_scale"; return }
            let w = Int((Double(window.frame.width) * scale).rounded()), h = Int((Double(window.frame.height) * scale).rounded())
            guard w > 0, h > 0, w <= 4096, h <= 4096, w * h <= 4_000_000 else { report["outcome"] = "pixel_bound"; return }
            let config = SCStreamConfiguration()
            config.width = w; config.height = h; config.showsCursor = false; config.capturesAudio = false
            config.ignoreShadowsSingleWindow = true; config.shouldBeOpaque = false
            let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
            guard image.width == w, image.height == h,
                  let after = currentWindow(), close(after, expected, tolerance: 0.5), exactHelpTag() else { report["outcome"] = "window_after_capture_mismatch"; return }
            let afterContent = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
            let afterMatches = afterContent.windows.filter { $0.windowID == windowID && $0.owningApplication?.processID == pid }
            guard afterMatches.count == 1, let afterWindow = afterMatches.first,
                  afterWindow.owningApplication?.bundleIdentifier == "dev.novnski.macos-computer-use.fixture.native-actions",
                  afterWindow.windowLayer == layer, close(afterWindow.frame, expected, tolerance: 4) else { report["outcome"] = "shareable_after_mismatch"; return }
            let recognition = VNRecognizeTextRequest()
            recognition.recognitionLevel = .fast; recognition.usesLanguageCorrection = false
            try VNImageRequestHandler(cgImage: image, options: [:]).perform([recognition])
            let lines: [[String: Any]] = (recognition.results ?? []).compactMap { observation in
                guard let candidate = observation.topCandidates(1).first else { return nil }
                return ["text": candidate.string, "confidence": candidate.confidence,
                        "bounds": ["x": observation.boundingBox.minX, "y": observation.boundingBox.minY,
                                   "width": observation.boundingBox.width, "height": observation.boundingBox.height]]
            }
            let bytes = NSMutableData()
            guard let destination = CGImageDestinationCreateWithData(bytes, "public.png" as CFString, 1, nil) else { report["outcome"] = "image_encoder_unavailable"; return }
            CGImageDestinationAddImage(destination, image, nil)
            guard CGImageDestinationFinalize(destination), let final = currentWindow(), close(final, expected, tolerance: 0.5), exactHelpTag() else { report["outcome"] = "window_before_publication_mismatch"; return }
            let png = bytes as Data
            try png.write(to: pngURL, options: .atomic)
            report["outcome"] = "captured"
            report["pixelWidth"] = image.width; report["pixelHeight"] = image.height
            report["pngBytes"] = png.count; report["sha256"] = SHA256.hash(data: png).map { String(format: "%02x", $0) }.joined()
            report["ocrLines"] = lines
        } catch {
            let error = error as NSError
            report["outcome"] = "native_error"; report["domain"] = error.domain; report["code"] = error.code
        }
    }
}
