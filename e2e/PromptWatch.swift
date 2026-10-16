import AppKit
import Darwin

// Watches the screen while a suite runs, for e2e/prompt-watch.ts. Every 200 ms it lists on-screen
// windows (owner and layer only: CGWindowList gives those without Screen Recording, so watching
// needs no permission and cannot prompt) and prints one JSON line for each window that was not on
// screen at the start and belongs to
//   - a process that presents permission, security or Gatekeeper UI (bundle IDs and executable
//     names passed as JSON in argv[1], read from native/Blockers.swift by the caller), or
//   - a watched bundle (argv[2], comma separated: the worker, the fixture),
// and a line whenever a watched bundle becomes the frontmost app. It exits when stdin closes.
let protected = (try? JSONSerialization.jsonObject(with: Data(CommandLine.arguments[1].utf8))) as? [String: [String]] ?? [:]
let protectedBundles = Set(protected["bundles"] ?? [])
let protectedExecutables = Set(protected["executables"] ?? [])
let watched = Set(CommandLine.arguments.count > 2 ? CommandLine.arguments[2].split(separator: ",").map(String.init) : [])

func executable(_ pid: pid_t) -> String {
    var buffer = [CChar](repeating: 0, count: 4096)
    guard proc_pidpath(pid, &buffer, UInt32(buffer.count)) > 0 else { return "" }
    return URL(fileURLWithPath: String(cString: buffer)).lastPathComponent
}
func emit(_ row: [String: Any]) {
    var line = row
    line["at"] = ISO8601DateFormatter().string(from: Date())
    if let data = try? JSONSerialization.data(withJSONObject: line, options: [.sortedKeys]) {
        FileHandle.standardOutput.write(data + Data([10]))
    }
}
func windows() -> [[String: Any]] {
    (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]]) ?? []
}

var seen = Set(windows().compactMap { $0[kCGWindowNumber as String] as? Int })
emit(["event": "started", "windows": seen.count, "protectedBundles": protectedBundles.count, "watched": Array(watched)])
var lastFront = ""
FileHandle.standardInput.readabilityHandler = { handle in
    if handle.availableData.isEmpty { emit(["event": "stopped"]); exit(0) }
}
while true {
    RunLoop.main.run(until: Date().addingTimeInterval(0.2))
    for window in windows() {
        guard let number = window[kCGWindowNumber as String] as? Int, !seen.contains(number) else { continue }
        seen.insert(number)
        let pid = (window[kCGWindowOwnerPID as String] as? Int).map { pid_t($0) } ?? 0
        let bundle = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier ?? ""
        let name = executable(pid)
        let kind = protectedBundles.contains(bundle) || protectedExecutables.contains(name) ? "protected" : watched.contains(bundle) ? "watched" : nil
        guard let kind else { continue }
        let bounds = window[kCGWindowBounds as String] as? [String: Any] ?? [:]
        emit(["event": "window", "kind": kind, "pid": Int(pid), "bundleId": bundle, "executable": name,
              "owner": window[kCGWindowOwnerName as String] as? String ?? "", "layer": window[kCGWindowLayer as String] as? Int ?? 0,
              "width": bounds["Width"] as? Double ?? 0, "height": bounds["Height"] as? Double ?? 0])
    }
    let front = NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? ""
    if front != lastFront {
        lastFront = front
        if watched.contains(front) { emit(["event": "frontmost", "bundleId": front]) }
    }
}
