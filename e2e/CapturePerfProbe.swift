import Foundation
import Darwin

// Benchmark ownership is also read-only. Actual executable and precise start time come from
// libproc. A kernel argument is only used to disambiguate purpose within an interpreter/CLI.
struct BenchmarkOwner: Codable {
    let pid: Int32
    let executable: String
    let startSeconds: String
    let startMicros: String
    let role: String
    var witness: String { "\(pid)\t\(startSeconds)\t\(startMicros)\t\(executable)\t\(role)" }
}
struct BenchmarkAmbiguity: Codable { let pid: Int32; let reason: String }
struct BenchmarkOwners: Codable {
    var owned: [BenchmarkOwner] = []
    var ambiguous: [BenchmarkAmbiguity] = []
}
enum BenchmarkClassification { case owned(BenchmarkOwner), ambiguous(String), other }

func canonicalPath(_ path: String) -> String {
    URL(fileURLWithPath: path).resolvingSymlinksInPath().path
}
func bsdIdentity(_ pid: Int32) -> proc_bsdinfo? {
    var info = proc_bsdinfo()
    let size = Int32(MemoryLayout<proc_bsdinfo>.size)
    return proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size ? info : nil
}
func kernelExecutable(_ pid: Int32) -> String? {
    var bytes = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
    guard proc_pidpath(pid, &bytes, UInt32(bytes.count)) > 0 else { return nil }
    return canonicalPath(String(cString: bytes))
}
func kernelSecondArgument(_ pid: Int32) -> String? {
    // MacOSX27.0 SDK sys/sysctl.h exposes selector 49 as KERN_PROCARGS2 under
    // __APPLE_API_UNSTABLE. This development-only purpose reader fails closed if the
    // layout is unavailable. It is not used for executable or start identity.
    let benchmarkProcArgs2: Int32 = 49
    var mib = [Int32(CTL_KERN), benchmarkProcArgs2, pid]
    let mibLength = UInt32(mib.count)
    var length = 0
    guard sysctl(&mib, mibLength, nil, &length, nil, 0) == 0,
          length > MemoryLayout<Int32>.size, length <= 512 * 1024 else { return nil }
    var bytes = [UInt8](repeating: 0, count: length)
    let result = bytes.withUnsafeMutableBytes { buffer in
        sysctl(&mib, mibLength, buffer.baseAddress, &length, nil, 0)
    }
    guard result == 0, length <= bytes.count, length > MemoryLayout<Int32>.size else { return nil }
    var argc: Int32 = 0
    withUnsafeMutableBytes(of: &argc) { header in header.copyBytes(from: bytes.prefix(header.count)) }
    guard argc >= 2 else { return nil }
    var position = MemoryLayout<Int32>.size
    // Skip the executable string/padding and argv[0]. Do not parse the environment.
    while position < length && bytes[position] != 0 { position += 1 }
    while position < length && bytes[position] == 0 { position += 1 }
    while position < length && bytes[position] != 0 { position += 1 }
    guard position < length else { return nil }
    position += 1
    let start = position
    while position < length && bytes[position] != 0 { position += 1 }
    guard position < length, position > start else { return nil }
    return String(bytes: bytes[start..<position], encoding: .utf8)
}
struct BenchmarkScope {
    let legacy: Bool
    let node: String?
    let root = "/Users/admin/mcu"
    var app: String { legacy ? root + "/legacy/build/macOS Computer Use Worker.app" : root + "/macOS Computer Use Worker.app" }
    var worker: String { app + "/Contents/MacOS/macos-computer-use-worker" }
    var server: String { app + "/Contents/MacOS/mcu-server" }
    var cli: String { app + "/Contents/MacOS/mcu" }
    var script: String { root + "/legacy/dist/server.js" }
}
func classifyBenchmarkOwner(_ pid: Int32, _ scope: BenchmarkScope) -> BenchmarkClassification {
    guard let first = bsdIdentity(pid) else {
        // Signal 0 is only an existence/permission query. A process we cannot classify as
        // gone or external is ambiguous, never evidence of absence.
        if kill(pid, 0) != 0 && (errno == ESRCH || errno == EPERM) { return .other }
        return .ambiguous("kernel process record unavailable")
    }
    if first.pbi_status == SZOMB { return .other }
    guard first.pbi_uid == getuid(), first.pbi_ruid == getuid() else {
        if let path = kernelExecutable(pid), [scope.worker, scope.server, scope.cli].contains(path) {
            return .ambiguous("selected executable has a different owner UID")
        }
        return .other
    }
    guard let executable = kernelExecutable(pid) else {
        if kill(pid, 0) != 0 && errno == ESRCH { return .other }
        return .ambiguous("same-user executable identity unavailable")
    }
    let name = URL(fileURLWithPath: executable).lastPathComponent
    let role: String
    switch name {
    case "macos-computer-use-worker":
        guard executable == scope.worker else { return .ambiguous("unexpected worker executable") }
        role = "worker"
    case "mcu-server":
        guard !scope.legacy, executable == scope.server else { return .ambiguous("unexpected MCP server executable") }
        role = "mcp"
    case "mcu":
        guard let purpose = kernelSecondArgument(pid) else {
            return .ambiguous("cannot identify CLI purpose")
        }
        guard purpose == "mcp" else { return .other }
        guard !scope.legacy, executable == scope.cli else { return .ambiguous("unexpected MCP launcher executable") }
        role = "mcp"
    default:
        guard executable == scope.node || name.hasPrefix("node") else { return .other }
        guard let purpose = kernelSecondArgument(pid), purpose.hasPrefix("/") else {
            return .ambiguous("cannot identify Node script purpose")
        }
        let script = canonicalPath(purpose)
        guard script == scope.script else {
            if purpose == scope.script { return .ambiguous("selected legacy script path changed") }
            if script.hasPrefix(scope.root + "/"), script.hasSuffix("/server.js") {
                return .ambiguous("unexpected staged Node server script")
            }
            return .other
        }
        guard scope.legacy, executable == scope.node else {
            return .ambiguous("legacy MCP script has a different interpreter or selected runtime")
        }
        role = "mcp"
    }
    guard let last = bsdIdentity(pid), last.pbi_status != SZOMB,
          last.pbi_uid == first.pbi_uid, last.pbi_ruid == first.pbi_ruid,
          last.pbi_start_tvsec == first.pbi_start_tvsec,
          last.pbi_start_tvusec == first.pbi_start_tvusec,
          kernelExecutable(pid) == executable else {
        if kill(pid, 0) != 0 && errno == ESRCH { return .other }
        return .ambiguous("kernel owner changed during readback")
    }
    return .owned(BenchmarkOwner(pid: pid, executable: executable,
                                startSeconds: String(first.pbi_start_tvsec),
                                startMicros: String(first.pbi_start_tvusec), role: role))
}
func runBenchmarkOwnerMode(_ arguments: [String]) throws -> Never {
    var vm: Int32 = 0
    var size = MemoryLayout<Int32>.size
    #if !arch(arm64)
    exit(64)
    #endif
    guard (arguments.count == 4 || arguments.count == 5),
          ProcessInfo.processInfo.environment["MACOS_COMPUTER_USE_E2E_VM"] == "1",
          ProcessInfo.processInfo.operatingSystemVersion.majorVersion == 27,
          sysctlbyname("kern.hv_vmm_present", &vm, &size, nil, 0) == 0, vm == 1,
          canonicalPath("/Users/admin/mcu") == "/Users/admin/mcu",
          arguments[2] == "rust" || arguments[2] == "legacy-baseline" else { exit(64) }
    let legacy = arguments[2] == "legacy-baseline"
    guard (legacy ? arguments[3].hasPrefix("/") : arguments[3] == "-") else { exit(64) }
    let scope = BenchmarkScope(legacy: legacy, node: legacy ? canonicalPath(arguments[3]) : nil)
    if arguments[1] == "--benchmark-owner" {
        guard arguments.count == 5, let pid = Int32(arguments[4]), pid > 1 else { exit(64) }
        switch classifyBenchmarkOwner(pid, scope) {
        case .owned(let owner): print(owner.witness); exit(0)
        case .ambiguous: exit(2)
        case .other: exit(3)
        }
    }
    guard arguments.count == 4 else { exit(64) }
    let count = proc_listallpids(nil, 0)
    guard count > 0 && count < 32704 else { exit(1) }
    var pids = [Int32](repeating: 0, count: Int(count) + 64)
    let bytes = Int32(pids.count * MemoryLayout<Int32>.size)
    let found = proc_listallpids(&pids, bytes)
    guard found > 0 && found < pids.count else { exit(1) }
    var report = BenchmarkOwners()
    for pid in Set(pids.prefix(Int(found))).sorted() where pid > 1 && pid != getpid() {
        switch classifyBenchmarkOwner(pid, scope) {
        case .owned(let owner): report.owned.append(owner)
        case .ambiguous(let reason): report.ambiguous.append(BenchmarkAmbiguity(pid: pid, reason: reason))
        case .other: break
        }
    }
    FileHandle.standardOutput.write(try JSONEncoder().encode(report))
    FileHandle.standardOutput.write(Data([10]))
    exit(0)
}

if ["--benchmark-owners", "--benchmark-owner"].contains(CommandLine.arguments.dropFirst().first ?? "") {
    try runBenchmarkOwnerMode(CommandLine.arguments)
}

// VM-only process accounting. No AX, pixels, input, permission changes or systemwide tracing.
guard CommandLine.arguments.count == 2, let pid = Int32(CommandLine.arguments[1]), pid > 0 else { exit(64) }
var usage = rusage_info_v4()
let result = withUnsafeMutablePointer(to: &usage) { pointer in
    pointer.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) {
        proc_pid_rusage(pid, RUSAGE_INFO_V4, $0)
    }
}
guard result == 0 else { fputs("proc_pid_rusage failed: \(errno)\n", stderr); exit(1) }
// libproc.h defines PROC_PIDPATHINFO_MAXSIZE as 4 * MAXPATHLEN; Swift cannot import that macro.
var path = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
guard proc_pidpath(pid, &path, UInt32(path.count)) > 0 else { exit(1) }
let row: [String: Any] = [
    "pid": pid, "executable": String(cString: path),
    "processStart": String(usage.ri_proc_start_abstime),
    "residentBytes": usage.ri_resident_size, "footprintBytes": usage.ri_phys_footprint,
    "lifetimeMaxFootprintBytes": usage.ri_lifetime_max_phys_footprint,
    "packageIdleWakeups": usage.ri_pkg_idle_wkups, "interruptWakeups": usage.ri_interrupt_wkups,
    "userTimeNs": usage.ri_user_time, "systemTimeNs": usage.ri_system_time,
]
let data = try JSONSerialization.data(withJSONObject: row, options: [.sortedKeys])
FileHandle.standardOutput.write(data)
FileHandle.standardOutput.write(Data([10]))
