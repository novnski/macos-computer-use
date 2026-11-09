// VM-only exact lifecycle/menu fixture cleanup. No UI, product hook or name-based signal.
import Foundation
import Darwin

struct Identity: Codable, Equatable {
    let pid: Int32
    let path: String
    let uid: UInt32
    let startSeconds: UInt64
    let startMicros: UInt64
    let device: Int32
    let inode: String
}
struct Action: Codable { let pid: Int32; let action: String }
struct FixtureShape: Codable {
    let runPrefix: String
    let binarySuffix: String
}
let captureArtifactRunPrefixes = [
    "rust-capture-artifacts-",
    "rust-capture-artifacts-followthrough-",
    "rust-cli-capture-artifacts-",
]
let fixtureShapes = [
    FixtureShape(runPrefix: "rust-system-lifecycle-", binarySuffix: "/Rust System Lifecycle Fixture.app/Contents/MacOS/rust-system-lifecycle-fixture"),
    FixtureShape(runPrefix: "rust-native-compatibility-", binarySuffix: "/Rust System Lifecycle Fixture.app/Contents/MacOS/rust-system-lifecycle-fixture"),
    FixtureShape(runPrefix: "cli-enrollment-", binarySuffix: "/Rust System Lifecycle Fixture.app/Contents/MacOS/rust-system-lifecycle-fixture"),
    FixtureShape(runPrefix: "rust-publication-authority-", binarySuffix: "/Rust System Lifecycle Fixture.app/Contents/MacOS/rust-system-lifecycle-fixture"),
    FixtureShape(runPrefix: "rust-menus-", binarySuffix: "/AX Actions Fixture.app/Contents/MacOS/ax-actions-fixture"),
] + captureArtifactRunPrefixes.map {
    FixtureShape(runPrefix: $0, binarySuffix: "/Rust System Lifecycle Fixture.app/Contents/MacOS/rust-system-lifecycle-fixture")
}
func matchesRunShape(_ run: String, _ shape: FixtureShape) -> Bool {
    guard run.hasPrefix(shape.runPrefix), !run.contains("/"),
          run.count > shape.runPrefix.count else { return false }
    if captureArtifactRunPrefixes.contains(shape.runPrefix) {
        // setup() uses suite + Date.now(). Never accept a lookalike C2 run.
        let stamp = run.dropFirst(shape.runPrefix.count).utf8
        return stamp.count == 13 && stamp.allSatisfy { $0 >= 48 && $0 <= 57 }
    }
    return true
}
struct Report: Codable {
    var ok = false
    var recognizedShapes = fixtureShapes
    var candidates: [Identity] = []
    var actions: [Action] = []
    var errors: [String] = []
}
enum Failure: Error { case refused(String); case pathUnavailable(Int32); case exiting(Int32) }
var report = Report()

func process(_ pid: Int32) -> (String?, proc_bsdinfo)? {
    var info = proc_bsdinfo()
    guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, Int32(MemoryLayout.size(ofValue: info))) == MemoryLayout.size(ofValue: info) else { return nil }
    // sys/proc_info.h defines PROC_PIDPATHINFO_MAXSIZE as 4 * MAXPATHLEN (not imported by Swift).
    var bytes = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
    guard proc_pidpath(pid, &bytes, UInt32(bytes.count)) > 0 else { return (nil, info) }
    return (String(cString: bytes), info)
}
func identity(_ pid: Int32, path: String, info: proc_bsdinfo) throws -> Identity {
    var metadata = stat()
    guard path == URL(fileURLWithPath: path).resolvingSymlinksInPath().path,
          lstat(path, &metadata) == 0, metadata.st_mode & S_IFMT == S_IFREG,
          metadata.st_uid == getuid(), info.pbi_uid == getuid(), info.pbi_ruid == getuid() else {
        throw Failure.refused("unsafe executable identity for pid \(pid): \(path)")
    }
    return Identity(pid: pid, path: path, uid: info.pbi_uid,
                    startSeconds: info.pbi_start_tvsec, startMicros: info.pbi_start_tvusec,
                    device: metadata.st_dev, inode: String(metadata.st_ino))
}
func stillOwned(_ expected: Identity) throws -> Bool {
    guard let (observedPath, info) = process(expected.pid) else {
        if kill(expected.pid, 0) != 0 && errno == ESRCH { return false }
        // The pid still exists but its kernel record is gone: it is being reaped. Not yet reusable.
        throw Failure.exiting(expected.pid)
    }
    if info.pbi_status == SZOMB || info.pbi_start_tvsec != expected.startSeconds || info.pbi_start_tvusec != expected.startMicros { return false }
    guard let path = observedPath else { throw Failure.pathUnavailable(expected.pid) }
    guard try identity(expected.pid, path: path, info: info) == expected else {
        throw Failure.refused("identity changed before signal for pid \(expected.pid)")
    }
    return true
}
func waitForExit(_ expected: Identity, seconds: Double) throws -> Bool {
    let deadline = ProcessInfo.processInfo.systemUptime + seconds
    while ProcessInfo.processInfo.systemUptime < deadline {
        // A signalled process loses its kernel path while it exits, before it is a zombie. Its start
        // time has already matched, so keep waiting. Signalling it still requires a readable path.
        // Later in the same exit it can also lose its kernel record while its pid still exists.
        do { if try !stillOwned(expected) { return true } } catch Failure.pathUnavailable {} catch Failure.exiting {}
        usleep(10_000)
    }
    do { return try !stillOwned(expected) } catch Failure.exiting { return false }
}
func signal(_ expected: Identity, value: Int32, label: String) throws {
    // Never signal a process that cannot be revalidated; one already exiting needs no signal.
    do { guard try stillOwned(expected) else { return } } catch Failure.exiting { return }
    if kill(expected.pid, value) != 0 && errno != ESRCH {
        throw Failure.refused("\(label) failed for pid \(expected.pid): \(errno)")
    }
    report.actions.append(Action(pid: expected.pid, action: label))
}
do {
    var vm: Int32 = 0
    var size = MemoryLayout.size(ofValue: vm)
    guard ProcessInfo.processInfo.environment["MACOS_COMPUTER_USE_E2E_VM"] == "1",
          sysctlbyname("kern.hv_vmm_present", &vm, &size, nil, 0) == 0, vm == 1,
          CommandLine.arguments.count == 3 else { throw Failure.refused("verified VM and root/scope arguments required") }
    let root = URL(fileURLWithPath: CommandLine.arguments[1]).resolvingSymlinksInPath().path
    let scope = CommandLine.arguments[2]
    let prefix = root + "/artifacts/"
    guard scope == "all" || (scope.hasPrefix(prefix) && scope == URL(fileURLWithPath: scope).resolvingSymlinksInPath().path) else {
        throw Failure.refused("unsafe cleanup scope")
    }
    if scope != "all" {
        let run = String(scope.dropFirst(prefix.count))
        guard fixtureShapes.contains(where: { matchesRunShape(run, $0) }) else {
            throw Failure.refused("unrecognized fixture cleanup scope: \(scope)")
        }
    }
    let count = proc_listallpids(nil, 0)
    guard count > 0 && count < 32704 else { throw Failure.refused("process enumeration bound") }
    var pids = [Int32](repeating: 0, count: Int(count) + 64)
    let found = proc_listallpids(&pids, Int32(pids.count * MemoryLayout<Int32>.size))
    guard found >= 0 && found < pids.count else { throw Failure.refused("process list changed beyond bound") }
    for pid in pids.prefix(Int(found)) where pid > 0 && pid != getpid() {
        guard let (observedPath, info) = process(pid), let path = observedPath,
              path.hasPrefix(prefix) else { continue }
        // Exclude other artifact scopes before classifying their executable shapes.
        if scope != "all" && !path.hasPrefix(scope + "/") { continue }
        let matchingSuffixes = fixtureShapes.filter { path.hasSuffix($0.binarySuffix) }
        if matchingSuffixes.isEmpty { continue }
        do {
            // Several known suites use the same fixture binary name; both the exact run
            // prefix and suffix must match before any process can be signalled.
            guard let shape = matchingSuffixes.first(where: { candidate in
                let run = String(path.dropFirst(prefix.count).dropLast(candidate.binarySuffix.count))
                return matchesRunShape(run, candidate)
            }) else { throw Failure.refused("unexpected fixture artifact location: \(path)") }
            let run = String(path.dropFirst(prefix.count).dropLast(shape.binarySuffix.count))
            if scope != "all" && prefix + run != scope { continue }
            let owned = try identity(pid, path: path, info: info)
            report.candidates.append(owned)
            try signal(owned, value: SIGTERM, label: "TERM")
            if try !waitForExit(owned, seconds: 2) {
                try signal(owned, value: SIGKILL, label: "KILL")
                guard try waitForExit(owned, seconds: 2) else { throw Failure.refused("fixture did not exit: \(pid)") }
            }
            report.actions.append(Action(pid: pid, action: "original-instance-exited"))
        } catch { report.errors.append(String(describing: error)) }
    }
    report.ok = report.errors.isEmpty
} catch { report.errors.append(String(describing: error)) }
let bytes = try JSONEncoder().encode(report)
FileHandle.standardOutput.write(bytes)
FileHandle.standardOutput.write(Data("\n".utf8))
exit(report.ok ? 0 : 1)
