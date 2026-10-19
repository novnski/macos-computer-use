import ApplicationServices
import CoreGraphics
import Darwin
import Foundation

/// The only place the topology feature touches undocumented API. Every symbol is resolved with
/// dlsym at runtime, is read-only, and degrades to nil when absent.
///
/// Provenance:
/// - `_AXUIElementGetWindow(AXUIElementRef, CGWindowID *) -> AXError` (HIServices): returns the
///   window-server ID of an AX window. Used by Hammerspoon (`hs.window:id()`), yabai, Amethyst
///   and AltTab. Replaces frame matching, which cannot tell windows with identical frames apart.
/// - `SLSMainConnectionID() -> int`, `SLSCopyManagedDisplaySpaces(int) -> CFArrayRef` and
///   `SLSCopySpacesForWindows(int, int mask, CFArrayRef windowIDs) -> CFArrayRef` (SkyLight;
///   CoreGraphics re-exports `CGS*` aliases): the Mission Control Space list per display and the
///   Spaces holding a window. Used read-only by yabai and AltTab; mask 0x7 = every Space.
/// Presence and the dictionary shape were verified on macOS 27.0.1 (Apple M3 Max) only
/// (research/feature-roadmap-20261016/REPORT.md). Nothing here changes Spaces or windows.
enum TopologyPrivate {
    private typealias GetWindow = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
    private typealias MainConnection = @convention(c) () -> Int32
    private typealias CopyDisplaySpaces = @convention(c) (Int32) -> Unmanaged<CFArray>?
    private typealias CopySpacesForWindows = @convention(c) (Int32, Int32, CFArray) -> Unmanaged<CFArray>?

    /// RTLD_DEFAULT is a C macro ((void *)-2) that Swift does not import.
    private static let defaultHandle = UnsafeMutableRawPointer(bitPattern: -2)
    private static let skyLight = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY | RTLD_NOLOAD)
    private static func symbol(_ names: [String]) -> UnsafeMutableRawPointer? {
        for name in names {
            for handle in [defaultHandle, skyLight] {
                if let handle = handle, let found = dlsym(handle, name) { return found }
            }
        }
        return nil
    }
    private static let getWindow = symbol(["_AXUIElementGetWindow"]).map { unsafeBitCast($0, to: GetWindow.self) }
    private static let mainConnection = symbol(["SLSMainConnectionID", "CGSMainConnectionID"]).map { unsafeBitCast($0, to: MainConnection.self) }
    private static let copyDisplaySpaces = symbol(["SLSCopyManagedDisplaySpaces", "CGSCopyManagedDisplaySpaces"]).map { unsafeBitCast($0, to: CopyDisplaySpaces.self) }
    private static let copySpacesForWindows = symbol(["SLSCopySpacesForWindows", "CGSCopySpacesForWindows"]).map { unsafeBitCast($0, to: CopySpacesForWindows.self) }
    private static let connection: Int32? = mainConnection.map { $0() }

    /// The exact window-server ID behind an AX window, or nil when the symbol is unavailable or
    /// the element is not backed by a window.
    static func windowID(_ element: AXUIElement) -> Int? {
        guard let getWindow = getWindow else { return nil }
        let budget = AXReadBudget.current
        if let budget = budget, !budget.prepare(element) { return nil }
        var id: CGWindowID = 0
        let code = getWindow(element, &id)
        budget?.record(code)
        guard code == .success, id != 0 else { return nil }
        return Int(id)
    }
    /// Raw managed-display Space dictionaries; callers must whitelist fields (they also carry
    /// window-set bundle identifiers, which are unrelated user data).
    static func managedDisplaySpaces() -> [[String: Any]]? {
        guard let connection = connection, let copy = copyDisplaySpaces else { return nil }
        return copy(connection)?.takeRetainedValue() as? [[String: Any]]
    }
    /// Space IDs that contain the window; empty for minimized or hidden windows.
    static func spaces(forWindow id: Int) -> [UInt64]? {
        guard let connection = connection, let copy = copySpacesForWindows, id > 0 else { return nil }
        guard let values = copy(connection, 0x7, [NSNumber(value: id)] as CFArray)?.takeRetainedValue() as? [NSNumber] else { return nil }
        return values.map { $0.uint64Value }
    }
    static var status: [String: Bool] {
        ["axWindowId": getWindow != nil, "managedDisplaySpaces": connection != nil && copyDisplaySpaces != nil,
         "spacesForWindows": connection != nil && copySpacesForWindows != nil]
    }
}
