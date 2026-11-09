// Passive geometry probes shared with the native Agent Desk fixture entry point.
import AppKit
import CoreGraphics

func diagnosticMonotonicMicros() -> UInt64? {
    var value = timespec()
    guard clock_gettime(CLOCK_MONOTONIC, &value) == 0 else { return nil }
    return UInt64(value.tv_sec) * 1_000_000 + UInt64(value.tv_nsec) / 1_000
}
// Shared by the ordinary probe and the bounded, read-only display-change watcher.
func geometrySnapshot() -> [String: Any] {
    var count: UInt32 = 0
    let displayCountStatus = CGGetOnlineDisplayList(0, nil, &count)
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    let displayListStatus = CGGetOnlineDisplayList(count, &ids, &count)
    let displays = ids.prefix(Int(count)).map { id -> [String: Any] in
        ["id": Int(id), "bounds": rectJSON(CGDisplayBounds(id)), "vendor": Int(CGDisplayVendorNumber(id)), "model": Int(CGDisplayModelNumber(id)),
         "serial": Int(CGDisplaySerialNumber(id)), "main": CGDisplayIsMain(id) != 0,
         "online": CGDisplayIsOnline(id) != 0, "active": CGDisplayIsActive(id) != 0,
         "mode": CGDisplayCopyDisplayMode(id).map { mode -> Any in ["width": mode.width, "height": mode.height, "pixelWidth": mode.pixelWidth, "pixelHeight": mode.pixelHeight] } ?? NSNull()]
    }
    let windowRows = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]]
    var windowListComplete = windowRows != nil
    let windows = (windowRows ?? []).map { row -> [String: Any] in
        let bounds = (row[kCGWindowBounds as String] as? [String: Any]).flatMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) }
        let id = row[kCGWindowNumber as String] as? Int
        let pid = row[kCGWindowOwnerPID as String] as? Int
        let layer = row[kCGWindowLayer as String] as? Int
        if id == nil || pid == nil || layer == nil || bounds == nil { windowListComplete = false }
        return ["id": id ?? 0, "pid": pid ?? 0,
                "owner": row[kCGWindowOwnerName as String] as? String ?? "", "layer": layer ?? 0,
                "bounds": rectJSON(bounds ?? .zero), "onscreen": row[kCGWindowIsOnscreen as String] as? Bool ?? false]
    }
    return ["displays": displays, "windows": windows, "displayListStatus": displayListStatus.rawValue,
            "displayListComplete": displayCountStatus == .success && displayListStatus == .success && displays.count == Int(count),
            "windowListAvailable": windowRows != nil, "windowListComplete": windowListComplete]
}

final class GeometryEventQueue {
    private let lock = NSLock()
    private var events: [[String: Any]] = []
    private var dropped = 0
    func record(_ display: CGDirectDisplayID, _ flags: CGDisplayChangeSummaryFlags) {
        let sample: [String: Any] = [
            "event": "display-change", "displayId": Int(display), "flags": flags.rawValue,
            "unixMs": Date().timeIntervalSince1970 * 1000,
            "callerPid": Int(getpid()), "monotonicMicros": diagnosticMonotonicMicros().map { $0 as Any } ?? NSNull(),
            "uptime": ProcessInfo.processInfo.systemUptime, "geometry": geometrySnapshot()
        ]
        lock.lock()
        if events.count < 128 { events.append(sample) } else { dropped += 1 }
        lock.unlock()
    }
    func drain() -> ([[String: Any]], Int) {
        lock.lock()
        defer { lock.unlock() }
        let pending = events
        events.removeAll(keepingCapacity: true)
        return (pending, dropped)
    }
}
func geometryChanged(_ display: CGDirectDisplayID, _ flags: CGDisplayChangeSummaryFlags, _ context: UnsafeMutableRawPointer?) {
    guard let context else { return }
    Unmanaged<GeometryEventQueue>.fromOpaque(context).takeUnretainedValue().record(display, flags)
}

// VM diagnostic only. It creates no NSApplication, window, display, AX action or input event.
func runGeometryWatcherIfRequested() {
    guard CommandLine.arguments.count == 4, CommandLine.arguments[1] == "--watch-geometry" else { return }
    guard ProcessInfo.processInfo.environment["MACOS_COMPUTER_USE_E2E_VM"] == "1" else { exit(2) }
    let output = CommandLine.arguments[2], stop = CommandLine.arguments[3]
    guard FileManager.default.createFile(atPath: output, contents: nil, attributes: [.posixPermissions: 0o600]),
          let file = FileHandle(forWritingAtPath: output) else { exit(2) }
    func write(_ event: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: event, options: [.sortedKeys]) else { exit(3) }
        file.write(data + Data([10]))
    }
    let queue = GeometryEventQueue()
    let context = Unmanaged.passUnretained(queue).toOpaque()
    guard CGDisplayRegisterReconfigurationCallback(geometryChanged, context) == .success else { exit(2) }
    write(["event": "ready", "unixMs": Date().timeIntervalSince1970 * 1000,
            "callerPid": Int(getpid()), "monotonicMicros": diagnosticMonotonicMicros().map { $0 as Any } ?? NSNull(),
           "uptime": ProcessInfo.processInfo.systemUptime, "geometry": geometrySnapshot()])
    let deadline = ProcessInfo.processInfo.systemUptime + 15
    var count = 1
    var previous = Data()
    while ProcessInfo.processInfo.systemUptime < deadline && !FileManager.default.fileExists(atPath: stop) && count < 1000 {
        autoreleasepool {
            let (events, dropped) = queue.drain()
            for event in events.prefix(1000 - count) { write(event); count += 1 }
            let geometry = geometrySnapshot()
            let encoded = (try? JSONSerialization.data(withJSONObject: geometry, options: [.sortedKeys])) ?? Data()
            if encoded != previous {
                previous = encoded
                write(["event": "geometry-change", "unixMs": Date().timeIntervalSince1970 * 1000,
            "callerPid": Int(getpid()), "monotonicMicros": diagnosticMonotonicMicros().map { $0 as Any } ?? NSNull(),
                       "uptime": ProcessInfo.processInfo.systemUptime, "geometry": geometry, "droppedEvents": dropped])
                count += 1
            }
        }
        _ = RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.02))
    }
    CGDisplayRemoveReconfigurationCallback(geometryChanged, context)
    let (remaining, dropped) = queue.drain()
    for event in remaining.prefix(max(0, 1000 - count)) { write(event); count += 1 }
    write(["event": "finished", "unixMs": Date().timeIntervalSince1970 * 1000,
            "callerPid": Int(getpid()), "monotonicMicros": diagnosticMonotonicMicros().map { $0 as Any } ?? NSNull(),
           "stopped": FileManager.default.fileExists(atPath: stop), "limited": count >= 1000,
           "droppedEvents": dropped, "geometry": geometrySnapshot()])
    file.synchronizeFile()
    file.closeFile()
    exit(0)
}
