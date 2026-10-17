import AppKit
import Darwin

/// Qt apps (Anaconda Navigator, OBS, Macs Fan Control; docs/features/tool-loop.md, section 11t).
/// Qt's accessibility bridge often accepts AXPress without acting, and reports few state changes
/// (a list's selection), so a "no visible change" there says so. Found from the app's own
/// frameworks, else from the files its process maps: conda's python loads lib/libQt5Core.5.dylib
/// after launch. proc_pidinfo reads a same-user process's mappings without any permission
/// (about 20 µs a region; bounded to 200 ms).
enum QtApps {
    private static let lock = NSLock()
    /// Qt by process (pid and launch time); an app found not to be Qt is checked again after 2 s.
    private static var known: [String: (qt: Bool, at: Date)] = [:]

    static func isQt(_ pid: pid_t) -> Bool {
        let app = NSRunningApplication(processIdentifier: pid)
        let key = "\(pid):\(app?.launchDate?.timeIntervalSince1970 ?? 0)"
        lock.lock(); defer { lock.unlock() }
        if let found = known[key], found.qt || Date().timeIntervalSince(found.at) < 2 { return found.qt }
        let qt = detect(pid, app)
        known[key] = (qt, Date())
        return qt
    }
    private static func detect(_ pid: pid_t, _ app: NSRunningApplication?) -> Bool {
        if app?.bundleIdentifier?.hasPrefix("com.apple.") == true { return false }
        if let url = app?.bundleURL,
           FileManager.default.fileExists(atPath: url.appendingPathComponent("Contents/Frameworks/QtCore.framework").path) { return true }
        return mapsQtCore(pid, seconds: 0.2)
    }
    static func isQtCore(_ path: String) -> Bool {
        let name = (path as NSString).lastPathComponent
        return path.contains("/QtCore.framework/") || name.hasPrefix("libQt5Core") || name.hasPrefix("libQt6Core")
    }
    /// Walks the process's memory regions in address order (one call per region), bounded in time.
    private static func mapsQtCore(_ pid: pid_t, seconds: TimeInterval) -> Bool {
        var info = proc_regionwithpathinfo()
        let size = Int32(MemoryLayout<proc_regionwithpathinfo>.size)
        let deadline = Date().addingTimeInterval(seconds)
        var address: UInt64 = 0
        var previous = ""
        while Date() < deadline {
            guard proc_pidinfo(pid, PROC_PIDREGIONPATHINFO, address, &info, size) == size else { return false }
            let path = withUnsafeBytes(of: info.prp_vip.vip_path) { raw in
                String(cString: raw.bindMemory(to: CChar.self).baseAddress!)
            }
            if path != previous {
                if isQtCore(path) { return true }
                previous = path
            }
            let next = info.prp_prinfo.pri_address + info.prp_prinfo.pri_size
            guard next > address else { return false }
            address = next
        }
        return false
    }
}
