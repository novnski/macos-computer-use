import AppKit
import Darwin
import Foundation

/// The request a worker is running on the main thread, and the deadline its client waits for
/// (docs/features/worker-health.md, items 6 and 9).
struct RequestInfo {
    let method: String
    let client: String
    let started: Date
    let deadline: Date
    /// The client's transport deadline (`deadlineMs`), else the gateway's own rule for one
    /// (src/native.ts nativeRequestTimeout) for clients that send none.
    init(_ input: [String: Any], received: Date = Date()) {
        method = input["method"] as? String ?? "?"
        client = (input["activityClient"] as? [String: Any])?["name"] as? String ?? ""
        started = received
        deadline = received.addingTimeInterval(RequestInfo.deadlineSeconds(input))
    }
    static func deadlineSeconds(_ input: [String: Any]) -> TimeInterval {
        if let explicit = input["deadlineMs"] as? Double, explicit > 0 { return explicit / 1000 }
        func positive(_ key: String) -> Double { (input[key] as? Double).flatMap { $0.isFinite && $0 > 0 ? $0 : nil } ?? 0 }
        let lease = input["foreground"] as? String == "lease" ? (input["leaseTimeoutMs"] as? Double ?? 15000) : 0
        return max(60000, positive("durationMs") * max(1, positive("count")) + positive("timeoutMs") + lease + 30000) / 1000
    }
}

/// Who holds `action.lock` (items 9 and 10): written into the lock file by the holder right after
/// it takes the lock and cleared before it lets go, so `action_busy` can name the holder.
enum ActionLockHolder {
    /// How long past its deadline a holder may run before it counts as abandoned.
    static let grace: TimeInterval = 10
    static func write(_ fd: Int32, _ info: RequestInfo?) {
        var row: [String: Any] = ["pid": Int(getpid()), "since": Int(Date().timeIntervalSince1970 * 1000)]
        if let info = info {
            row["method"] = info.method
            row["client"] = info.client
            row["deadline"] = Int(info.deadline.timeIntervalSince1970 * 1000)
        }
        guard let data = try? JSONSerialization.data(withJSONObject: row) else { return }
        ftruncate(fd, 0)
        _ = data.withUnsafeBytes { pwrite(fd, $0.baseAddress, data.count, 0) }
    }
    static func clear(_ fd: Int32) { ftruncate(fd, 0) }
    static func read(_ fd: Int32) -> [String: Any]? {
        var buffer = [UInt8](repeating: 0, count: 2048)
        let count = pread(fd, &buffer, buffer.count, 0)
        guard count > 0 else { return nil }
        return (try? JSONSerialization.jsonObject(with: Data(buffer.prefix(count)))) as? [String: Any]
    }
    /// The details `action_busy` reports; nil when the file names no live holder (written by a
    /// holder that already let go, or not yet written by a new one).
    static func details(_ holder: [String: Any]?) -> [String: Any]? {
        guard let holder = holder, let pid = holder["pid"] as? Int, pid > 0, kill(pid_t(pid), 0) == 0 || errno == EPERM else { return nil }
        let now = Date().timeIntervalSince1970 * 1000
        var details: [String: Any] = ["holderPid": pid, "holderIsThisWorker": pid == Int(getpid())]
        if let since = holder["since"] as? Double { details["heldMs"] = Int(now - since) }
        if let method = holder["method"] as? String { details["method"] = method }
        if let client = holder["client"] as? String, !client.isEmpty { details["client"] = client }
        if let deadline = holder["deadline"] as? Double, now > deadline { details["overdueMs"] = Int(now - deadline) }
        return details
    }
    /// A holder in another process that is this user's worker and past its deadline plus the grace.
    static func abandoned(_ details: [String: Any]?) -> pid_t? {
        guard let details = details, details["holderIsThisWorker"] as? Bool == false, let pid = details["holderPid"] as? Int,
              let overdue = details["overdueMs"] as? Int, Double(overdue) > grace * 1000, isWorker(pid_t(pid)) else { return nil }
        return pid_t(pid)
    }
    /// This user's worker executable (any build), never another program.
    static func isWorker(_ pid: pid_t) -> Bool {
        var buffer = [CChar](repeating: 0, count: 4096)
        guard proc_pidpath(pid, &buffer, UInt32(buffer.count)) > 0 else { return false }
        var info = proc_bsdinfo()
        guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, Int32(MemoryLayout<proc_bsdinfo>.size)) > 0, info.pbi_uid == getuid() else { return false }
        return URL(fileURLWithPath: String(cString: buffer)).lastPathComponent == "macos-computer-use-worker"
    }
    /// SIGTERM, then SIGKILL after 2 s, until `fd` can be locked (at most 4 s in all).
    static func breakLock(_ fd: Int32, holder pid: pid_t) -> Bool {
        fputs("macos-computer-use: worker \(pid) held the action lock past its deadline; terminating it.\n", stderr)
        for (signal, wait) in [(SIGTERM, 2.0), (SIGKILL, 2.0)] {
            kill(pid, signal)
            let until = Date().addingTimeInterval(wait)
            while Date() < until {
                if flock(fd, LOCK_EX | LOCK_NB) == 0 { return true }
                usleep(50_000)
            }
        }
        return false
    }
}

/// The daemon's watchdog (docs/features/worker-health.md, item 6): the requests it runs, each
/// with the deadline its client waits for, and the main thread's heartbeat. A request still
/// running `ActionLockHolder.grace` past its deadline while it holds the action lock, or while the
/// main thread has not turned for 10 s, was given up by its client and blocks every other one:
/// the worker terminates itself, the kernel releases the lock, and the next request starts a new
/// worker.
final class DaemonWatchdog: @unchecked Sendable {
    static let shared = DaemonWatchdog()
    private struct Entry {
        let info: RequestInfo
        weak var worker: Worker?
    }
    private let lock = NSLock()
    private var entries: [Int: Entry] = [:]
    private var next = 0
    private var heartbeat = Date()
    private var started = false
    func begin(_ line: String, worker: Worker) -> Int {
        let input = line.utf8.count <= 1_000_000 ? ((try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any] ?? [:]) : [:]
        lock.lock(); defer { lock.unlock() }
        next += 1
        entries[next] = Entry(info: RequestInfo(input), worker: worker)
        return next
    }
    func end(_ token: Int) {
        lock.lock(); entries.removeValue(forKey: token); lock.unlock()
    }
    func start() {
        lock.lock(); defer { lock.unlock() }
        guard !started else { return }
        started = true
        let thread = Thread { [self] in
            while true {
                Thread.sleep(forTimeInterval: 1)
                RunLoop.main.perform(inModes: [.common]) { [self] in lock.lock(); heartbeat = Date(); lock.unlock() }
                CFRunLoopWakeUp(CFRunLoopGetMain())
                check()
            }
        }
        thread.name = "macos-computer-use.watchdog"
        thread.start()
    }
    private func check() {
        lock.lock()
        let now = Date()
        let mainStale = now.timeIntervalSince(heartbeat) > 10
        let overdue = entries.values.filter { now.timeIntervalSince($0.info.deadline) > ActionLockHolder.grace }
        lock.unlock()
        for entry in overdue {
            let holdsLock = entry.worker?.actionLockHeld == true
            guard holdsLock || mainStale else { continue }
            let late = Int(now.timeIntervalSince(entry.info.deadline))
            let client = entry.info.client.isEmpty ? "" : " for \(entry.info.client)"
            fputs("macos-computer-use: watchdog: \(entry.info.method)\(client) is \(late) s past its deadline and \(holdsLock ? "holds the action lock" : "the main thread has not turned for 10 s"); the worker exits so the next request starts a new one.\n", stderr)
            // SIGTERM first: a running recording and the Agent Desk restore as on any SIGTERM.
            DispatchQueue.global().asyncAfter(deadline: .now() + 3) { _exit(70) }
            kill(getpid(), SIGTERM)
            return
        }
    }
}
