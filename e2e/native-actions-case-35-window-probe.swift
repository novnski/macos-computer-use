// Read-only case 35 WindowServer probe. It never activates an app or requests permissions.
import CoreGraphics
import Foundation

func emit(_ value: [String: Any], status: Int32 = 0) -> Never {
    guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) else {
        fputs("Could not encode WindowServer result\n", stderr)
        exit(1)
    }
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([0x0A]))
    exit(status)
}

guard CommandLine.arguments.count == 2,
      let pid = Int32(CommandLine.arguments[1]), pid > 0 else {
    emit(["ok": false, "error": "invalid fixture pid"], status: 2)
}
guard let windows = CGWindowListCopyWindowInfo(
    [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID
) as? [[String: Any]] else {
    emit(["ok": false, "error": "WindowServer window list unavailable"], status: 1)
}
let rows: [[String: Any]] = windows.compactMap { window in
    guard let owner = (window[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
          owner == pid else { return nil }
    return [
        "ownerPid": Int(owner),
        "windowId": (window[kCGWindowNumber as String] as? NSNumber)?.intValue ?? 0,
        "layer": (window[kCGWindowLayer as String] as? NSNumber)?.intValue ?? -1,
        "title": (window[kCGWindowName as String] as? String).map { $0 as Any } ?? NSNull(),
        "bounds": window[kCGWindowBounds as String] as? [String: Any] ?? [:],
    ]
}
emit([
    "ok": true,
    "ownerPid": Int(pid),
    "source": "CGWindowListCopyWindowInfo.optionOnScreenOnly",
    "windows": rows,
])
