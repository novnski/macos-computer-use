import CoreGraphics
import Darwin
import Foundation

/// Every SkyLight (private WindowServer client framework) symbol used for pointer input lives here.
///
/// Provenance: `SLEventPostToPid(pid_t, CGEventRef)` is exported by
/// /System/Library/PrivateFrameworks/SkyLight.framework and has the caller-side signature of the
/// public `CGEventPostToPid`. Cua reports it as the route Chromium accepts where
/// `CGEvent.postToPid` is dropped (https://cua.ai/blog/inside-macos-window-internals).
/// Verified only on macOS 27.0.1 (26A434), Apple M3 Max: `dlsym` resolves `CGEventPostToPid` and
/// `SLEventPostToPid` to the same address, so CoreGraphics re-exports SkyLight's implementation and
/// the two names are one function on this release. Older releases may differ; the capability
/// report says which case applies. Never called when unavailable: callers get `skylight_unavailable`.
enum SkyLightEvents {
    typealias PostToPid = @convention(c) (pid_t, CGEvent) -> Void
    static let frameworkPath = "/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight"
    /// Kept open for the process lifetime; SkyLight is already loaded by AppKit.
    private static let handle: UnsafeMutableRawPointer? = dlopen(frameworkPath, RTLD_LAZY | RTLD_LOCAL)
    private static let symbol: UnsafeMutableRawPointer? = handle.flatMap { dlsym($0, "SLEventPostToPid") }
    static let postToPid: PostToPid? = symbol.map { unsafeBitCast($0, to: PostToPid.self) }
    /// True when the public CoreGraphics function is the same code as the SkyLight one.
    static let aliasesCoreGraphics: Bool = {
        guard let symbol = symbol, let public_ = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGEventPostToPid") else { return false }
        return symbol == public_
    }()
    static var available: Bool { postToPid != nil }
    static var capability: [String: Any] {
        ["available": available, "symbol": "SLEventPostToPid", "aliasesCGEventPostToPid": aliasesCoreGraphics]
    }
    static func post(_ event: CGEvent, to pid: pid_t) throws {
        guard let post = postToPid else {
            try fail("skylight_unavailable", "This macOS release does not export SLEventPostToPid from SkyLight; nothing was sent. Use pointerRoute \"pid\" or an Accessibility action.")
        }
        post(pid, event)
    }
}
