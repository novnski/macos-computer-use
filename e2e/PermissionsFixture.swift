import AppKit
import ObjectiveC

// Fixture for e2e/permissions.ts, bundle id dev.novnski.macos-computer-use.fixture.permissions. It has no
// macOS privacy grants. It reports, for its own identity:
// - raw symbol and class presence, looked up independently of product capability implementation
// - the passive status from the independent e2e/PermissionStatusOracle.swift
// - who macOS holds responsible for it (LaunchServices launch versus a direct spawn)
// Read-only: no capture, no clipboard content and no prompts.
@main enum PermissionsFixture {
    static func main() {
        let out = CommandLine.arguments.last ?? "/dev/stdout"
        // An AppKit-only process on macOS 14 has not loaded HIServices yet, so _AXUIElementGetWindow
        // would look absent; load it as the worker (which links ApplicationServices) has it.
        _ = dlopen("/System/Library/Frameworks/ApplicationServices.framework/Frameworks/HIServices.framework/HIServices", RTLD_LAZY)
        // The oracle loads the public framework independently; the product provider only looks
        // at images already linked by its actual Vision implementation. No request is created.
        _ = dlopen("/System/Library/Frameworks/Vision.framework/Vision", RTLD_LAZY)
        let handle = dlopen(nil, RTLD_LAZY)
        var symbols: [String: Bool] = [:]
        for name in ["CGEventSetWindowLocation", "SLEventPostToPid", "SLSCopyManagedDisplaySpaces", "_AXUIElementGetWindow", "responsibility_get_pid_responsible_for_pid", "AudioHardwareCreateProcessTap", "$s6Vision25RecognizeDocumentsRequestVMn"] {
            symbols[name] = handle.flatMap { dlsym($0, name) } != nil
        }
        // The optimizer drops an unused ScreenCaptureKit link; load the public framework explicitly
        // so SCRecordingOutput can be looked up the way the worker (which uses it) sees it.
        _ = dlopen("/System/Library/Frameworks/ScreenCaptureKit.framework/ScreenCaptureKit", RTLD_LAZY)
        var classes: [String: Bool] = [:]
        for name in ["CGVirtualDisplay", "CGVirtualDisplayDescriptor", "CGVirtualDisplaySettings", "CGVirtualDisplayMode", "SCRecordingOutput"] {
            classes[name] = NSClassFromString(name) != nil
        }
        // Class metadata only: do not obtain NSPasteboard.general or inspect contents/types.
        let selectors = ["NSPasteboard.accessBehavior": class_getInstanceMethod(NSPasteboard.self, NSSelectorFromString("accessBehavior")) != nil]
        typealias Responsible = @convention(c) (pid_t) -> pid_t
        let responsible = handle.flatMap { dlsym($0, "responsibility_get_pid_responsible_for_pid") }.map { unsafeBitCast($0, to: Responsible.self)(getpid()) }
        let report: [String: Any] = [
            "pid": Int(getpid()), "parentPid": Int(getppid()), "responsiblePid": responsible.map { Int($0) as Any } ?? NSNull(),
            "bundleId": Bundle.main.bundleIdentifier ?? NSNull(), "symbols": symbols, "classes": classes, "selectors": selectors,
            "screenAccess": ScreenAccessStatus.json(), "pasteboard": PasteboardPrivacy.json(),
        ]
        let data = (try? JSONSerialization.data(withJSONObject: report, options: [.sortedKeys])) ?? Data("{}".utf8)
        FileManager.default.createFile(atPath: out, contents: data)
    }
}
