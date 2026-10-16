import AppKit
import Darwin

/// One thing this Mac may or may not support, detected at runtime rather than inferred from
/// the OS number. Private entries are presence-only: the registry never calls them.
struct Capability {
    enum Kind: String { case publicAPI = "public", privateAPI = "private" }
    let id: String
    let kind: Kind
    /// First macOS version that ships the public API; nil for private symbols.
    let since: String?
    let source: String
    let use: String
    /// How availability was decided: "dlsym", "objc_class" or "os_version".
    let resolution: String
    let probe: () -> (available: Bool, detail: String?)

    /// A C symbol in an image the worker has already loaded. Never loads a framework.
    static func privateSymbol(_ name: String, in source: String, use: String) -> Capability {
        Capability(id: name, kind: .privateAPI, since: nil, source: source, use: use, resolution: "dlsym") { (PrivateAPI.symbol(name) != nil, nil) }
    }
    /// Objective-C classes that must all be present; the first name is the entry's id.
    static func privateClasses(_ names: [String], in source: String, use: String) -> Capability {
        Capability(id: names[0], kind: .privateAPI, since: nil, source: source, use: use, resolution: "objc_class") {
            let missing = names.filter { NSClassFromString($0) == nil }
            return (missing.isEmpty, missing.isEmpty ? nil : "missing \(missing.joined(separator: ", "))")
        }
    }
    /// A public API gated by `#available` in the probe closure (the compiler requires the literal).
    static func publicAPI(_ name: String, since: String, in source: String, use: String, resolution: String = "os_version", _ probe: @escaping () -> Bool) -> Capability {
        Capability(id: name, kind: .publicAPI, since: since, source: source, use: use, resolution: resolution) { (probe(), nil) }
    }
}

/// The capability registry. To add a capability, append ONE line to `entries`; nothing else
/// needs to change. Ids are unique; `report()` keeps the first entry for a repeated id.
enum Capabilities {
    static let entries: [Capability] = [
        // Private (presence only; verified present on macOS 27.0.1 arm64 only).
        .privateSymbol("CGEventSetWindowLocation", in: "CoreGraphics", use: "window-local event routing for background input"),
        .privateSymbol("SLEventPostToPid", in: "SkyLight", use: "per-process event posting"),
        .privateClasses(["CGVirtualDisplay", "CGVirtualDisplayDescriptor", "CGVirtualDisplaySettings", "CGVirtualDisplayMode"], in: "CoreGraphics", use: "virtual displays"),
        .privateSymbol("SLSCopyManagedDisplaySpaces", in: "SkyLight", use: "Spaces inventory"),
        .privateSymbol("_AXUIElementGetWindow", in: "HIServices", use: "Accessibility element to CGWindowID"),
        .privateSymbol("responsibility_get_pid_responsible_for_pid", in: "libsystem", use: "TCC responsible-process diagnostics"),
        // Public, gated by OS availability.
        .publicAPI("SCRecordingOutput", since: "15.0", in: "ScreenCaptureKit", use: "session video recording", resolution: "objc_class") { if #available(macOS 15.0, *) { return NSClassFromString("SCRecordingOutput") != nil }; return false },
        .publicAPI("RecognizeDocumentsRequest", since: "26.0", in: "Vision", use: "document structure OCR") {
            #if compiler(>=6.2)
            if #available(macOS 26.0, *) { return true }
            #endif
            return false
        },
        .publicAPI("AudioHardwareCreateProcessTap", since: "14.2", in: "CoreAudio", use: "per-process audio taps", resolution: "dlsym") { if #available(macOS 14.2, *) { return PrivateAPI.symbol("AudioHardwareCreateProcessTap") != nil }; return false },
        .publicAPI("NSPasteboard.accessBehavior", since: "15.4", in: "AppKit", use: "Paste from Other Apps status") {
            #if compiler(>=6.1)
            if #available(macOS 15.4, *) { return true }
            #endif
            return false
        },
    ]

    static var osVersion: String {
        // Same form as sw_vers: a zero patch is omitted (27.0, 27.0.1).
        let version = ProcessInfo.processInfo.operatingSystemVersion
        let release = "\(version.majorVersion).\(version.minorVersion)"
        return version.patchVersion == 0 ? release : "\(release).\(version.patchVersion)"
    }
    static func sysctlString(_ name: String) -> String? {
        var size = 0
        guard sysctlbyname(name, nil, &size, nil, 0) == 0, size > 0 else { return nil }
        var bytes = [CChar](repeating: 0, count: size)
        guard sysctlbyname(name, &bytes, &size, nil, 0) == 0 else { return nil }
        return String(cString: bytes)
    }
    /// True when an x86_64 build runs under Rosetta.
    static var translated: Bool {
        var value: Int32 = 0
        var size = MemoryLayout<Int32>.size
        return sysctlbyname("sysctl.proc_translated", &value, &size, nil, 0) == 0 && value == 1
    }
    static var arch: String {
        #if arch(arm64)
        return "arm64"
        #elseif arch(x86_64)
        return "x86_64"
        #else
        return "unknown"
        #endif
    }
    /// Computed once per worker process; every probe is side-effect free.
    static let cached: [String: Any] = {
        var rows: [String: Any] = [:]
        var available: [String] = [], unavailable: [String] = []
        for entry in entries where rows[entry.id] == nil {
            let (ok, detail) = entry.probe()
            var row: [String: Any] = ["available": ok, "kind": entry.kind.rawValue, "source": entry.source, "use": entry.use, "resolution": entry.resolution]
            if let since = entry.since { row["since"] = since }
            if let detail = detail { row["detail"] = detail }
            rows[entry.id] = row
            if ok { available.append(entry.id) } else { unavailable.append(entry.id) }
        }
        return ["schema": 1, "os": ["name": "macOS", "version": osVersion, "build": sysctlString("kern.osversion").map { $0 as Any } ?? NSNull()], "arch": arch, "translated": translated, "entries": rows, "available": available, "unavailable": unavailable]
    }()
    static func report() -> [String: Any] { cached }
}

/// The only place this feature resolves private symbols. Provenance: names observed with
/// dlsym/NSClassFromString on macOS 27.0.1 (research/feature-roadmap-20261016/REPORT.md,
/// "Evidence gathered on this Mac"); responsibility_get_pid_responsible_for_pid is the libsystem
/// SPI that TCC uses to attribute a process to its responsible app. Each lookup tolerates absence.
enum PrivateAPI {
    static let process = dlopen(nil, RTLD_LAZY)
    static func symbol(_ name: String) -> UnsafeMutableRawPointer? { process.flatMap { dlsym($0, name) } }
    /// The pid macOS charges privacy decisions to, or nil when the SPI is unavailable.
    static func responsiblePid(for pid: pid_t) -> pid_t? {
        typealias Function = @convention(c) (pid_t) -> pid_t
        guard let address = symbol("responsibility_get_pid_responsible_for_pid") else { return nil }
        let value = unsafeBitCast(address, to: Function.self)(pid)
        return value > 0 ? value : nil
    }
}
