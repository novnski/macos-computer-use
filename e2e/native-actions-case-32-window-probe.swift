// VM fixture-only, read-only WindowServer inventories; no activation or permission prompt.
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
func inventory(_ options: CGWindowListOption) -> [[String: Any]]? {
    guard let windows = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]],
          windows.count <= 20_000 else { return nil }
    var rows: [[String: Any]] = []
    for window in windows {
        // A row without an owner could belong to this PID; do not silently call it complete.
        guard let owner = (window[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value else { return nil }
        if owner != pid { continue }
        guard let layer = (window[kCGWindowLayer as String] as? NSNumber)?.intValue else { return nil }
        if layer != 0 { continue }
        guard let number = (window[kCGWindowNumber as String] as? NSNumber)?.intValue,
              number > 0,
              let bounds = window[kCGWindowBounds as String] as? [String: Any] else { return nil }
        rows.append(["ownerPid": Int(owner), "windowId": number, "layer": layer, "bounds": bounds])
        if rows.count > 64 { return nil }
    }
    return rows
}
guard let visible = inventory([.optionOnScreenOnly, .excludeDesktopElements]),
      let all = inventory([.excludeDesktopElements]) else {
    emit(["ok": false, "error": "WindowServer inventory unavailable or over bounds"], status: 1)
}
emit(["ok": true, "ownerPid": Int(pid), "onScreen": visible, "all": all])
