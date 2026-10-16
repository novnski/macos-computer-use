import CoreGraphics
import Foundation

// Structured actions E2E (e2e/structured-actions.ts): the owners of every on-screen window, so the
// suite can show that no system prompt (Automation, privacy) appeared while scripts ran. Owner names
// and numbers need no Screen Recording permission; window titles are not read.
let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
let rows: [[String: Any]] = windows.map {
    ["owner": $0[kCGWindowOwnerName as String] as? String ?? "", "pid": $0[kCGWindowOwnerPID as String] as? Int ?? 0,
     "layer": $0[kCGWindowLayer as String] as? Int ?? 0, "number": $0[kCGWindowNumber as String] as? Int ?? 0]
}
let data = try JSONSerialization.data(withJSONObject: rows)
FileHandle.standardOutput.write(data)
