import Foundation

/// `macos-computer-use-worker --version`: a harmless CLI path (no app, windows, sockets or permission
/// checks) used to smoke-run each slice of a universal build, including x86_64 under Rosetta.
enum BuildInfo {
    static var architecture: String {
        #if arch(arm64)
        return "arm64"
        #elseif arch(x86_64)
        return "x86_64"
        #else
        return "unknown"
        #endif
    }
    /// 1 when an x86_64 process runs under Rosetta translation, 0 natively, -1 when unknown.
    static var translated: Int {
        var value: Int32 = 0
        var size = MemoryLayout<Int32>.size
        return sysctlbyname("sysctl.proc_translated", &value, &size, nil, 0) == 0 ? Int(value) : -1
    }
    static func json(buildID: String) -> String {
        let row: [String: Any] = ["buildId": buildID, "architecture": architecture, "translated": translated,
            "bundleVersion": Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "",
            "minimumSystemVersion": Bundle.main.object(forInfoDictionaryKey: "LSMinimumSystemVersion") as? String ?? ""]
        let data = (try? JSONSerialization.data(withJSONObject: row, options: [.sortedKeys])) ?? Data("{}".utf8)
        return String(decoding: data, as: UTF8.self)
    }
}
