import AppKit
import Darwin
import Security

/// Suspends a target app's automatic text substitutions around one insert and restores the exact
/// prior settings (docs/features/native-actions.md). Only the app's own preference domain is
/// written, never the global domain the user's other apps read.
///
/// Ownership: the worker re-execs itself as `--substitution-guard`. That owner journals the prior
/// values before writing anything, writes the suspension, and restores when the worker closes the
/// pipe, exits or crashes (EOF), on SIGTERM, or at its own deadline. A journal left by an owner
/// that died too (SIGKILL, power loss) is restored by the next worker launch or suspension.
enum Substitutions {
    /// AppKit (NSTextView, NSSpellChecker) and WebKit (TextChecker) keys. Values are booleans in
    /// practice; any stored value is journalled and restored as it was.
    static let keys = [
        "NSAutomaticSpellingCorrectionEnabled", "NSAutomaticTextReplacementEnabled",
        "NSAutomaticQuoteSubstitutionEnabled", "NSAutomaticDashSubstitutionEnabled",
        "NSAutomaticPeriodSubstitutionEnabled", "NSAutomaticCapitalizationEnabled",
        "WebAutomaticSpellingCorrectionEnabled", "WebAutomaticTextReplacementEnabled",
        "WebAutomaticQuoteSubstitutionEnabled", "WebAutomaticDashSubstitutionEnabled",
    ]
    static let maxSeconds: TimeInterval = 120
    static var directory: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/macos-computer-use/substitutions")
    }

    // MARK: Preferences of another app's domain (current user, any host: what `defaults` uses)

    static func read(_ key: String, _ domain: String) -> Any? {
        CFPreferencesCopyValue(key as CFString, domain as CFString, kCFPreferencesCurrentUser, kCFPreferencesAnyHost)
    }
    static func write(_ key: String, _ value: Any?, _ domain: String) {
        CFPreferencesSetValue(key as CFString, value.map { $0 as CFPropertyList }, domain as CFString, kCFPreferencesCurrentUser, kCFPreferencesAnyHost)
    }
    static func synchronize(_ domain: String) -> Bool {
        CFPreferencesSynchronize(domain as CFString, kCFPreferencesCurrentUser, kCFPreferencesAnyHost)
    }
    static func isWrittenFalse(_ value: Any?) -> Bool {
        guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { return false }
        return number.boolValue == false
    }
    static func same(_ a: Any?, _ b: Any?) -> Bool {
        switch (a, b) {
        case (nil, nil): return true
        case let (a?, b?): return CFEqual(a as CFTypeRef, b as CFTypeRef)
        default: return false
        }
    }

    /// Sandboxed apps read preferences from their container, which a write to
    /// ~/Library/Preferences never reaches. Read from the signature, not the container (reading
    /// another app's container raises the "access data from other apps" prompt).
    static func sandboxed(_ bundle: URL) -> Bool {
        var code: SecStaticCode?
        guard SecStaticCodeCreateWithPath(bundle as CFURL, [], &code) == errSecSuccess, let code = code else { return false }
        var info: CFDictionary?
        guard SecCodeCopySigningInformation(code, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
              let dictionary = info as? [String: Any], let entitlements = dictionary[kSecCodeInfoEntitlementsDict as String] as? [String: Any] else { return false }
        return entitlements["com.apple.security.app-sandbox"] as? Bool == true
    }

    // MARK: Journal

    /// Start time of a live process, so a reused PID never passes for a live owner.
    static func startTime(_ pid: pid_t) -> Double? {
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
        guard sysctl(&mib, 4, &info, &size, nil, 0) == 0, size > 0 else { return nil }
        let start = info.kp_proc.p_starttime
        return Double(start.tv_sec) + Double(start.tv_usec) / 1_000_000
    }
    static func alive(pid: Int, start: Double) -> Bool {
        guard pid > 0, kill(pid_t(pid), 0) == 0 || errno == EPERM, let now = startTime(pid_t(pid)) else { return false }
        return abs(now - start) < 0.01
    }
    /// The journal: domain, owner identity and each written key's prior app-domain value as a binary
    /// property list (absent keys listed separately). Never any typed text.
    struct Journal {
        var domain: String
        var ownerPid: Int
        var ownerStart: Double
        var workerPid: Int
        var created: Date
        var priors: [String: Any]
        var absent: [String]
        var written: Bool
        var keys: [String] { (Array(priors.keys) + absent).sorted() }
        func data() throws -> Data {
            let plist = try PropertyListSerialization.data(fromPropertyList: priors, format: .binary, options: 0)
            let json: [String: Any] = ["version": 1, "domain": domain, "ownerPid": ownerPid, "ownerStart": ownerStart, "workerPid": workerPid,
                                       "created": created.timeIntervalSince1970, "priors": plist.base64EncodedString(), "absent": absent, "written": written]
            return try JSONSerialization.data(withJSONObject: json, options: [.sortedKeys])
        }
        static func load(_ url: URL) -> Journal? {
            guard let data = try? Data(contentsOf: url), let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  json["version"] as? Int == 1, let domain = json["domain"] as? String, !domain.isEmpty,
                  let encoded = json["priors"] as? String, let plist = Data(base64Encoded: encoded),
                  let priors = try? PropertyListSerialization.propertyList(from: plist, format: nil) as? [String: Any] else { return nil }
            return Journal(domain: domain, ownerPid: json["ownerPid"] as? Int ?? 0, ownerStart: json["ownerStart"] as? Double ?? 0,
                           workerPid: json["workerPid"] as? Int ?? 0, created: Date(timeIntervalSince1970: json["created"] as? Double ?? 0),
                           priors: priors, absent: json["absent"] as? [String] ?? [], written: json["written"] as? Bool ?? true)
        }
        func save(to url: URL) throws {
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            let temporary = url.appendingPathExtension("tmp")
            try data().write(to: temporary, options: .atomic)
            chmod(temporary.path, 0o600)
            guard rename(temporary.path, url.path) == 0 else { try fail("substitution_journal_failed", "Cannot write the substitution journal") }
        }
        /// Compare-and-restore: a key still holding the `false` we wrote gets its prior value back
        /// (an absent key is removed); a key someone changed meanwhile is left as they set it.
        func restore() -> [String: String] {
            var outcome: [String: String] = [:]
            for key in keys {
                let current = Substitutions.read(key, domain)
                guard Substitutions.isWrittenFalse(current) else { outcome[key] = current == nil && absent.contains(key) ? "restored" : "preserved_user_change"; continue }
                Substitutions.write(key, priors[key], domain)
                outcome[key] = "restored"
            }
            if !Substitutions.synchronize(domain) { for key in keys where outcome[key] == "restored" { outcome[key] = "restore_failed" } }
            else {
                for key in keys where outcome[key] == "restored" && !Substitutions.same(Substitutions.read(key, domain), priors[key]) { outcome[key] = "restore_failed" }
            }
            return outcome
        }
    }

    /// Restores every journal whose owner process is gone. Called at worker launch and before each
    /// suspension; journals of a live owner (another worker's suspension) are left alone.
    @discardableResult static func recoverAbandoned() -> [[String: Any]] {
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: directory.path) else { return [] }
        var recovered: [[String: Any]] = []
        for name in names where name.hasSuffix(".json") {
            let url = directory.appendingPathComponent(name)
            guard let journal = Journal.load(url) else {
                // An unreadable journal older than the owner's maximum lifetime cannot be acted on.
                if let date = (try? FileManager.default.attributesOfItem(atPath: url.path))?[.modificationDate] as? Date,
                   Date().timeIntervalSince(date) > maxSeconds * 2 { try? FileManager.default.removeItem(at: url) }
                continue
            }
            if alive(pid: journal.ownerPid, start: journal.ownerStart) { continue }
            let outcome = journal.written ? journal.restore() : [:]
            if !outcome.values.contains("restore_failed") { try? FileManager.default.removeItem(at: url) }
            recovered.append(["domain": journal.domain, "ownerPid": journal.ownerPid, "restoration": outcome])
        }
        return recovered
    }
}

/// The independent owner (`--substitution-guard`). Reads one JSON line {domain, seconds}, journals,
/// suspends, emits `ready`, and restores on EOF, SIGTERM or the deadline.
enum SubstitutionGuard {
    static func emit(_ event: [String: Any]) {
        if let data = try? JSONSerialization.data(withJSONObject: event, options: [.sortedKeys]) {
            try? FileHandle.standardOutput.write(contentsOf: data + Data([10]))
        }
    }
    static func parentClosed() -> Bool {
        var byte: UInt8 = 0
        let count = Darwin.read(STDIN_FILENO, &byte, 1)
        return count == 0 || (count < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR)
    }
    static func run() {
        signal(SIGPIPE, SIG_IGN)
        // When the worker dies, the owner's process group becomes orphaned and a stopped owner gets
        // SIGHUP then SIGCONT (measured): ignore it and restore on the pipe's EOF instead.
        signal(SIGHUP, SIG_IGN)
        var terminated = false
        var sources: [DispatchSourceSignal] = []
        for number in [SIGTERM, SIGINT] {
            signal(number, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
            source.setEventHandler { terminated = true }
            source.resume()
            sources.append(source)
        }
        defer { sources.forEach { $0.cancel() } }
        guard let line = readLine(), line.utf8.count <= 4096, let data = line.data(using: .utf8),
              let request = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let domain = request["domain"] as? String, !domain.isEmpty, domain.utf8.count <= 300 else {
            emit(["event": "error", "code": "substitution_guard_invalid", "message": "Invalid substitution guard request"]); return
        }
        let seconds = min(max(request["seconds"] as? Double ?? 60, 1), Substitutions.maxSeconds)
        _ = fcntl(STDIN_FILENO, F_SETFL, fcntl(STDIN_FILENO, F_GETFL) | O_NONBLOCK)
        // Earlier abandoned suspensions first, so a stale `false` is never recorded as the prior value.
        let recovered = Substitutions.recoverAbandoned()
        var priors: [String: Any] = [:]
        var absent: [String] = []
        var unchanged: [String] = []
        for key in Substitutions.keys {
            let value = Substitutions.read(key, domain)
            if Substitutions.isWrittenFalse(value) { unchanged.append(key); continue }
            if let value = value { priors[key] = value } else { absent.append(key) }
        }
        let me = getpid()
        var journal = Substitutions.Journal(domain: domain, ownerPid: Int(me), ownerStart: Substitutions.startTime(me) ?? 0, workerPid: Int(getppid()),
                                            created: Date(), priors: priors, absent: absent, written: false)
        let url = Substitutions.directory.appendingPathComponent("\(domain)-\(me).json")
        do {
            journal.written = !journal.keys.isEmpty
            // Journal before the first write: a crash after this point is always recoverable.
            if journal.written { try journal.save(to: url) }
        } catch {
            emit(["event": "error", "code": "substitution_journal_failed", "message": "Cannot write the substitution journal; nothing was changed"]); return
        }
        for key in journal.keys { Substitutions.write(key, false, domain) }
        let synchronized = journal.keys.isEmpty || Substitutions.synchronize(domain)
        func priorDescription(_ key: String) -> String { absent.contains(key) ? "absent" : (priors[key].map { "\($0)" } ?? "absent") }
        emit(["event": "ready", "pid": Int(me), "suspended": journal.keys, "alreadyOff": unchanged, "synchronized": synchronized,
              "priors": Dictionary(uniqueKeysWithValues: journal.keys.map { ($0, priorDescription($0)) }), "recovered": recovered.count, "journal": url.path])
        let deadline = ProcessInfo.processInfo.systemUptime + seconds
        while !parentClosed(), !terminated, ProcessInfo.processInfo.systemUptime < deadline {
            RunLoop.current.run(until: Date().addingTimeInterval(0.02))
        }
        let reason = terminated ? "terminated" : ProcessInfo.processInfo.systemUptime >= deadline ? "deadline" : "closed"
        let outcome = journal.written ? journal.restore() : [:]
        if !outcome.values.contains("restore_failed") { try? FileManager.default.removeItem(at: url) }
        emit(["event": "finished", "reason": reason, "restoration": outcome])
    }
}

/// The worker's side of one suspension.
final class SubstitutionSuspension {
    private let process = Process()
    private let input = Pipe()
    private let output = Pipe()
    private var buffer = Data()
    private var closed = false
    private var eof = false
    private(set) var ready: [String: Any]?
    private(set) var finished: [String: Any]?
    private var failure: Failure?
    let domain: String

    /// Nil when the app has no preference domain the suspension could reach; `report` says why.
    static func begin(_ app: NSRunningApplication?, check: () throws -> Void) throws -> (SubstitutionSuspension?, [String: Any]) {
        guard let app = app, let domain = app.bundleIdentifier, !domain.isEmpty else { return (nil, ["suspension": "unavailable_no_bundle_id"]) }
        if let url = app.bundleURL, Substitutions.sandboxed(url) { return (nil, ["suspension": "unavailable_sandboxed", "domain": domain]) }
        let suspension = try SubstitutionSuspension(domain: domain, check: check)
        return (suspension, ["suspension": "app_domain", "domain": domain, "suspended": suspension.ready?["suspended"] ?? [], "alreadyOff": suspension.ready?["alreadyOff"] ?? []])
    }

    init(domain: String, seconds: Double = 90, check: () throws -> Void) throws {
        self.domain = domain
        process.executableURL = Bundle.main.executableURL
        process.arguments = ["--substitution-guard"]
        process.standardInput = input; process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        try process.run()
        try? input.fileHandleForReading.close(); try? output.fileHandleForWriting.close()
        let fd = output.fileHandleForReading.fileDescriptor
        _ = fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK)
        do {
            let request = try JSONSerialization.data(withJSONObject: ["domain": domain, "seconds": seconds])
            try input.fileHandleForWriting.write(contentsOf: request + Data([10]))
            let deadline = Date().addingTimeInterval(3)
            while ready == nil, Date() < deadline {
                try check(); try poll()
                if eof { try refuse("substitution_guard_failed", "The substitution owner exited before it was ready; nothing was typed") }
                RunLoop.current.run(until: Date().addingTimeInterval(0.01))
            }
            guard ready != nil else { try refuse("substitution_guard_timeout", "The substitution owner did not become ready; nothing was typed") }
        } catch { _ = finish(); throw error }
    }
    var pid: Int32 { process.processIdentifier }
    private func poll() throws {
        var bytes = [UInt8](repeating: 0, count: 4096)
        while true {
            let count = Darwin.read(output.fileHandleForReading.fileDescriptor, &bytes, bytes.count)
            if count == 0 { eof = true; break }
            if count < 0 { break }
            buffer.append(contentsOf: bytes.prefix(count))
        }
        while let newline = buffer.firstIndex(of: 10) {
            let data = buffer.prefix(upTo: newline); buffer.removeSubrange(...newline)
            guard let event = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { continue }
            switch event["event"] as? String {
            case "ready": ready = event
            case "finished": finished = event
            case "error": failure = Failure(code: event["code"] as? String ?? "substitution_guard_failed", message: event["message"] as? String ?? "Substitution owner failed")
            default: break
            }
        }
        if let failure = failure { self.failure = nil; throw failure }
    }
    /// Closes the pipe and waits (bounded) for the owner's restoration report.
    @discardableResult func finish() -> [String: Any] {
        if !closed { closed = true; try? input.fileHandleForWriting.close() }
        let deadline = Date().addingTimeInterval(2)
        while finished == nil, !eof, Date() < deadline {
            _ = try? poll()
            RunLoop.current.run(until: Date().addingTimeInterval(0.01))
        }
        guard let finished = finished else {
            return ["restoration": "unconfirmed", "message": "The owner did not report restoration; the journal restores at the next worker launch or suspension."]
        }
        let outcome = finished["restoration"] as? [String: String] ?? [:]
        return ["restoration": outcome.values.contains("restore_failed") ? "restore_failed" : "restored", "keys": outcome, "reason": finished["reason"] ?? "closed"]
    }
    deinit { if !closed { try? input.fileHandleForWriting.close() } }
}
