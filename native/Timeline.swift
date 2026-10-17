import AppKit
import ScreenCaptureKit

/// Activity timeline: a local, metadata-only record of every action (docs/features/activity.md).
/// The store never sees typed text, field values, clipboard contents, key names or error messages:
/// entries are built from an allowlist below, and thumbnails exist only when the user turns them on.
/// Nothing here runs on the action's critical path: the action thread captures a few values and
/// enqueues them; naming, formatting, file writes and pruning happen on a background queue.

/// Launch options that only a private transport may set, so the user's worker on the default
/// socket can never be redirected or put into a test mode by a client.
enum ActivityLaunch {
    static let arguments = CommandLine.arguments
    static func value(_ flag: String) -> String? {
        guard let index = arguments.firstIndex(of: flag), arguments.count > index + 1 else { return nil }
        return arguments[index + 1]
    }
    static let defaultSocket = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Caches/macos-computer-use/control.sock").path
    /// stdio, or a daemon on a socket other than the default control.sock.
    static let privateTransport: Bool = {
        if arguments.contains("--stdio") { return true }
        guard let socket = value("--daemon") else { return false }
        return URL(fileURLWithPath: socket).standardizedFileURL.path != URL(fileURLWithPath: defaultSocket).standardizedFileURL.path
    }()
    static let directoryOverride: String? = privateTransport ? value("--activity-dir") : nil
    /// E2E: simulate the Reduce Motion setting without changing system settings.
    static let reduceMotionOverride = privateTransport && arguments.contains("--e2e-reduce-motion")
    /// E2E: a short keep-awake idle limit, in seconds.
    static let keepAwakeIdleOverride: TimeInterval? = privateTransport ? value("--e2e-keep-awake-idle").flatMap(TimeInterval.init) : nil
    /// Measurement only (e2e/bench.ts): no timeline, notices, keep-awake or cursor motion, to
    /// compare action timings with and without them.
    static let activityOff = privateTransport && arguments.contains("--activity-off")
    /// A test worker (private transport with its own activity directory) may open the Timeline
    /// window behind other windows for E2E; the user's worker never offers that.
    static var testMode: Bool { directoryOverride != nil }
}

/// The client name each session reported (MCP clientInfo), for timeline rows, cursor labels and
/// notices. Main thread. Bounded: the oldest sessions are forgotten first.
final class SessionClients {
    static let shared = SessionClients()
    private var names: [String: String] = [:]
    private var order: [String] = []
    func note(_ session: String, _ input: [String: Any]) {
        guard let info = input["activityClient"] as? [String: Any], let raw = info["name"] as? String, names[session] != raw else { return }
        // The raw name is compared first, so an unchanged name costs one lookup per request.
        let name = ActivityStore.clean(raw, limit: 80)
        guard !name.isEmpty else { return }
        names[session] = name
        order.removeAll { $0 == session }
        order.append(session)
        if order.count > 256 { names.removeValue(forKey: order.removeFirst()) }
    }
    func name(_ session: String) -> String? { names[session] }
    func display(_ session: String) -> String { names[session] ?? "An agent" }
}

struct ActivitySettings {
    static let noticePositions = ["top-center", "top-right", "bottom-center", "bottom-right"]
    var thumbnails = false
    var displayAwakeAllowed = false
    /// Presence notices are opt-in (the menu-bar icon already shows activity).
    var notices = false
    var noticePosition = "top-center"
    var maxEntries = 5000
    var maxAgeDays = 30.0
    init() {}
    init(_ json: [String: Any]) {
        thumbnails = json["thumbnails"] as? Bool ?? false
        displayAwakeAllowed = json["displayAwakeAllowed"] as? Bool ?? false
        if let notices = json["notices"] as? [String: Any] {
            self.notices = notices["enabled"] as? Bool ?? false
            if let position = notices["position"] as? String, ActivitySettings.noticePositions.contains(position) { noticePosition = position }
        }
        if let count = json["maxEntries"] as? Int { maxEntries = min(50000, max(10, count)) }
        if let days = json["maxAgeDays"] as? Double, days.isFinite { maxAgeDays = min(365, max(1, days)) }
    }
    var json: [String: Any] {
        ["thumbnails": thumbnails, "displayAwakeAllowed": displayAwakeAllowed, "notices": ["enabled": notices, "position": noticePosition],
         "maxEntries": maxEntries, "maxAgeDays": maxAgeDays]
    }
}

/// What the action thread hands to the store: raw values only, formatted in the background.
struct ActivityDraft {
    let session: String
    let client: String?
    let method: String
    let operation: String
    let pid: pid_t?
    let identity: String?
    /// A caller's own name for the target ("Shortcuts: <name>"), used when there is no app.
    let label: String?
    let summary: String?
    let started: Date
    let ended: Date
    let outcome: String
    let error: String?
    let effect: String?
    let resultApp: [String: Any]?
    let steps: Int?
    let stepsCompleted: Int?
}

final class ActivityStore: @unchecked Sendable {
    static let shared = ActivityStore()
    static let didChange = Notification.Name("dev.novnski.macos-computer-use.activity.changed")
    /// Every file operation and the entry list live on this serial queue.
    let queue = DispatchQueue(label: "dev.novnski.macos-computer-use.activity", qos: .utility)
    let directory: URL
    var file: URL { directory.appendingPathComponent("timeline.jsonl") }
    var thumbnailDirectory: URL { directory.appendingPathComponent("thumbnails", isDirectory: true) }
    private var settingsFile: URL { directory.appendingPathComponent("settings.json") }
    private var lockFile: URL { directory.appendingPathComponent("timeline.lock") }
    // Queue state.
    private var entries: [[String: Any]] = []
    private var pending: [[String: Any]] = []
    private var flushScheduled = false
    private var queueStorageError: String?
    private var skippedLines = 0
    private var signature: [Int] = []
    private var loaded = false
    private var capturing: Set<Int> = []
    // Settings, read from any thread through a lock and refreshed at most once a second.
    private let settingsLock = NSLock()
    private var settingsSignature: [Int] = []
    private var cachedSettings = ActivitySettings()
    private var settingsCheckedAt = Date.distantPast

    init() {
        if let override = ActivityLaunch.directoryOverride { directory = URL(fileURLWithPath: override, isDirectory: true) }
        else { directory = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/macos-computer-use/activity", isDirectory: true) }
    }

    // MARK: Files

    /// Text a caller supplied, as one bounded line without control characters.
    static func clean(_ text: String, limit: Int) -> String {
        let flat = text.unicodeScalars.map { CharacterSet.controlCharacters.contains($0) || CharacterSet.newlines.contains($0) ? " " : String($0) }.joined()
        let trimmed = flat.trimmingCharacters(in: .whitespaces)
        return trimmed.count > limit ? String(trimmed.prefix(limit - 1)) + "…" : trimmed
    }
    private func fileSignature(_ path: String) -> [Int] {
        var info = stat()
        guard lstat(path, &info) == 0 else { return [] }
        return [Int(info.st_ino), Int(info.st_size), Int(info.st_mtimespec.tv_sec), Int(info.st_mtimespec.tv_nsec)]
    }
    /// The private directory (0700). A symbolic link or a non-directory at the path is refused.
    private func prepareDirectory() throws {
        for url in [directory, thumbnailDirectory] {
            var info = stat()
            if lstat(url.path, &info) != 0 {
                try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
                guard lstat(url.path, &info) == 0 else { throw Failure(code: "activity_storage_failed", message: "Cannot create \(url.path)") }
            }
            guard (info.st_mode & S_IFMT) == S_IFDIR else { throw Failure(code: "activity_storage_refused", message: "\(url.path) is not a plain directory (a symbolic link or file is there); the timeline is off") }
            if info.st_mode & 0o077 != 0 { chmod(url.path, 0o700) }
        }
    }
    /// Opens a file for this store with mode 0600, never through a symbolic link.
    private func openPrivate(_ url: URL, _ flags: Int32) throws -> Int32 {
        let fd = open(url.path, flags | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw Failure(code: "activity_storage_failed", message: "Cannot open \(url.lastPathComponent): \(String(cString: strerror(errno)))") }
        fchmod(fd, 0o600)
        return fd
    }
    /// Runs body under the store's exclusive lock (shared with other workers using this directory).
    private func locked<T>(_ body: () throws -> T) throws -> T {
        try prepareDirectory()
        let fd = try openPrivate(lockFile, O_RDWR | O_CREAT)
        defer { close(fd) }
        flock(fd, LOCK_EX)
        defer { flock(fd, LOCK_UN) }
        return try body()
    }
    private func failed(_ error: Error) {
        let message = (error as? Failure).map { "\($0.code): \($0.message)" } ?? String(describing: error)
        if queueStorageError == nil { fputs("macos-computer-use: activity timeline unavailable (\(message))\n", stderr) }
        queueStorageError = message
    }
    private func changed() { DispatchQueue.main.async { NotificationCenter.default.post(name: ActivityStore.didChange, object: nil) } }

    // MARK: Settings

    /// The user's menu choices, refreshed from disk at most once a second (any thread).
    var settings: ActivitySettings {
        settingsLock.lock()
        defer { settingsLock.unlock() }
        let now = Date()
        guard now.timeIntervalSince(settingsCheckedAt) >= 1 else { return cachedSettings }
        settingsCheckedAt = now
        let current = fileSignature(settingsFile.path)
        if current != settingsSignature {
            settingsSignature = current
            let data = try? Data(contentsOf: settingsFile)
            let previous = cachedSettings
            cachedSettings = data.flatMap { (try? JSONSerialization.jsonObject(with: $0)) as? [String: Any] }.map(ActivitySettings.init) ?? ActivitySettings()
            // Turning thumbnails off deletes the saved ones, however the setting changed.
            if previous.thumbnails && !cachedSettings.thumbnails { queue.async { self.deleteThumbnails() } }
        }
        return cachedSettings
    }
    /// The menu's change: written at once and applied without waiting for the next refresh.
    func update(_ change: (inout ActivitySettings) -> Void) {
        var next = settings
        change(&next)
        let json = next.json
        let result: Result<Void, Error> = queue.sync {
            Result {
                try locked {
                    let temporary = directory.appendingPathComponent("settings.json.\(getpid()).tmp")
                    unlink(temporary.path)
                    let fd = try openPrivate(temporary, O_WRONLY | O_CREAT | O_EXCL)
                    let data = try JSONSerialization.data(withJSONObject: json, options: [.prettyPrinted, .sortedKeys])
                    _ = data.withUnsafeBytes { write(fd, $0.baseAddress, data.count) }
                    close(fd)
                    guard rename(temporary.path, settingsFile.path) == 0 else { throw Failure(code: "activity_storage_failed", message: "Cannot save settings") }
                }
                if !next.thumbnails { deleteThumbnails() }
            }
        }
        switch result {
        case .success:
            settingsLock.lock()
            cachedSettings = next
            settingsSignature = fileSignature(settingsFile.path)
            settingsCheckedAt = Date()
            settingsLock.unlock()
            NotificationCenter.default.post(name: ActivityStore.didChange, object: nil)
        case .failure(let error): queue.async { self.failed(error) }
        }
    }

    // MARK: Entries (queue)

    /// Reloads the file when another worker (or a manual edit) changed it since this process last
    /// read or wrote it. Entries not yet flushed stay at the end.
    private func reloadIfChanged() {
        let current = fileSignature(file.path)
        guard !loaded || current != signature else { return }
        var parsed: [[String: Any]] = []
        var skipped = 0
        if let data = try? Data(contentsOf: file) {
            for line in data.split(separator: 10) where !line.isEmpty {
                if let entry = (try? JSONSerialization.jsonObject(with: Data(line))) as? [String: Any], entry["id"] is String, entry["t"] is Double { parsed.append(entry) }
                else { skipped += 1 }
            }
        }
        entries = parsed + pending
        skippedLines = skipped
        signature = current
        if !loaded { loaded = true; removeOrphanThumbnails() }
    }
    private func rewrite() throws {
        let temporary = directory.appendingPathComponent("timeline.jsonl.\(getpid()).tmp")
        unlink(temporary.path)
        let fd = try openPrivate(temporary, O_WRONLY | O_CREAT | O_EXCL)
        var data = Data()
        for entry in entries { if let line = try? JSONSerialization.data(withJSONObject: entry, options: [.sortedKeys]) { data.append(line); data.append(10) } }
        let written = data.withUnsafeBytes { write(fd, $0.baseAddress, data.count) }
        close(fd)
        guard written == data.count, rename(temporary.path, file.path) == 0 else {
            unlink(temporary.path)
            throw Failure(code: "activity_storage_failed", message: "Cannot rewrite the timeline")
        }
        skippedLines = 0
        pending.removeAll()
        signature = fileSignature(file.path)
    }
    /// Drops expired entries and the oldest beyond the count limit (with their thumbnails).
    private func prune(_ limits: ActivitySettings, force: Bool) throws {
        let cutoff = (Date().timeIntervalSince1970 - limits.maxAgeDays * 86400) * 1000
        let expired = (entries.first?["t"] as? Double).map { $0 < cutoff } ?? false
        let slack = max(1, limits.maxEntries / 10)
        guard force || expired || entries.count > limits.maxEntries + slack || skippedLines > 0 else { return }
        var dropped = entries.prefix { ($0["t"] as? Double ?? 0) < cutoff }.count
        dropped = max(dropped, entries.count - limits.maxEntries)
        let removed = entries.prefix(dropped)
        entries.removeFirst(dropped)
        try rewrite()
        for entry in removed where entry["thumbnail"] as? Bool == true {
            if let id = entry["id"] as? String { unlink(thumbnailURL(id).path) }
        }
    }
    /// The entry from a draft: app identity, timestamps and cleaned text, off the action thread.
    private func entry(_ draft: ActivityDraft, id: String, thumbnail: Bool) -> [String: Any] {
        var entry: [String: Any] = ["id": id, "session": draft.session, "client": draft.client ?? "MCP client", "method": draft.method, "operation": draft.operation,
                                    "time": ActivityStore.timestamp(draft.started), "t": (draft.started.timeIntervalSince1970 * 1000).rounded(),
                                    "durationMs": Int(draft.ended.timeIntervalSince(draft.started) * 1000), "outcome": draft.outcome]
        var app: NSRunningApplication?
        if let pid = draft.pid { app = NSRunningApplication(processIdentifier: pid) }
        else if let identity = draft.identity {
            let matches = NSWorkspace.shared.runningApplications.filter {
                $0.bundleIdentifier == identity || $0.localizedName == identity || $0.bundleURL?.path == identity || String($0.processIdentifier) == identity
            }
            app = matches.count == 1 ? matches[0] : nil
        }
        if let app = app {
            entry["app"] = ActivityStore.clean(app.localizedName ?? draft.identity ?? "App", limit: 120)
            entry["pid"] = Int(app.processIdentifier)
            if let bundleId = app.bundleIdentifier { entry["bundleId"] = bundleId }
        } else if let result = draft.resultApp, let name = result["name"] as? String {
            entry["app"] = ActivityStore.clean(name, limit: 120)
            if let bundleId = result["bundleId"] as? String, !bundleId.isEmpty { entry["bundleId"] = bundleId }
            if let pid = result["pid"] as? Int { entry["pid"] = pid }
        } else {
            entry["app"] = ActivityStore.clean(draft.label ?? draft.identity ?? "macOS Computer Use", limit: 120)
            if let pid = draft.pid { entry["pid"] = Int(pid) }
        }
        if let summary = draft.summary {
            let line = ActivityStore.clean(summary, limit: 200)
            if !line.isEmpty { entry["summary"] = line }
        }
        if let error = draft.error { entry["error"] = error }
        // The effect's kind only: its summary and details can quote element labels and values.
        if let kind = draft.effect { entry["effect"] = ActivityStore.clean(kind, limit: 40) }
        if let steps = draft.steps { entry["steps"] = steps }
        if let completed = draft.stepsCompleted { entry["stepsCompleted"] = completed }
        if thumbnail { entry["thumbnail"] = true }
        return entry
    }
    /// Records an action without blocking the caller: formatted and appended on the queue, written
    /// to disk in batches within ~50 ms. A crash can lose the last unflushed batch.
    func record(_ draft: ActivityDraft, id: String = UUID().uuidString.lowercased(), thumbnail: Bool = false) {
        queue.async { [self] in
            if !loaded { do { try locked { reloadIfChanged() } } catch { failed(error) } }
            let row = entry(draft, id: id, thumbnail: thumbnail)
            entries.append(row)
            pending.append(row)
            changed()
            guard !flushScheduled else { return }
            flushScheduled = true
            queue.asyncAfter(deadline: .now() + 0.05) { [self] in flush() }
        }
    }
    private func flush() {
        flushScheduled = false
        guard !pending.isEmpty else { return }
        let limits = settings
        do {
            try locked {
                reloadIfChanged()
                let fd = try openPrivate(file, O_WRONLY | O_APPEND | O_CREAT)
                var data = Data()
                for row in pending { if let line = try? JSONSerialization.data(withJSONObject: row, options: [.sortedKeys]) { data.append(line); data.append(10) } }
                let written = data.withUnsafeBytes { write(fd, $0.baseAddress, data.count) }
                close(fd)
                guard written == data.count else { throw Failure(code: "activity_storage_failed", message: "Short write to the timeline") }
                pending.removeAll()
                signature = fileSignature(file.path)
                try prune(limits, force: false)
            }
            queueStorageError = nil
        } catch {
            pending.removeAll()
            failed(error)
        }
    }
    /// The current entries, oldest first, never more than the count limit.
    func current() -> [[String: Any]] {
        let limits = settings
        return queue.sync {
            do { try locked { reloadIfChanged() } } catch { failed(error) }
            let cutoff = (Date().timeIntervalSince1970 - limits.maxAgeDays * 86400) * 1000
            return Array(entries.filter { ($0["t"] as? Double ?? 0) >= cutoff }.suffix(limits.maxEntries))
        }
    }
    /// One session's own entries, newest last.
    func list(session: String, limit: Int) -> [[String: Any]] {
        current().filter { $0["session"] as? String == session }.suffix(limit).map(publicEntry)
    }
    /// What callers and exports see: the stored metadata plus the thumbnail's file name when it exists.
    func publicEntry(_ entry: [String: Any]) -> [String: Any] {
        var row = entry
        row.removeValue(forKey: "thumbnail")
        if entry["thumbnail"] as? Bool == true, let id = entry["id"] as? String, FileManager.default.fileExists(atPath: thumbnailURL(id).path) {
            row["thumbnail"] = "thumbnails/\(id).jpg"
        }
        return row
    }
    var storageError: String? { queue.sync { queueStorageError } }
    /// The user's Clear History: every entry and thumbnail, on disk too.
    func clear() {
        queue.sync {
            do {
                try locked {
                    entries.removeAll()
                    pending.removeAll()
                    try rewrite()
                    deleteThumbnails()
                }
                queueStorageError = nil
            } catch { failed(error) }
        }
        NotificationCenter.default.post(name: ActivityStore.didChange, object: nil)
    }
    func exportData(_ rows: [[String: Any]]) -> Data {
        let limits = settings
        let document: [String: Any] = ["format": "macos-computer-use.activity/1", "exportedAt": ActivityStore.timestamp(Date()),
                                       "retention": ["maxEntries": limits.maxEntries, "maxAgeDays": limits.maxAgeDays],
                                       "entries": rows.map(publicEntry)]
        return (try? JSONSerialization.data(withJSONObject: document, options: [.prettyPrinted, .sortedKeys])) ?? Data()
    }
    func writeExport(_ data: Data, to url: URL) throws {
        unlink(url.path)
        let fd = open(url.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw Failure(code: "activity_export_failed", message: "Cannot write \(url.path): \(String(cString: strerror(errno)))") }
        defer { close(fd) }
        fchmod(fd, 0o600)
        guard data.withUnsafeBytes({ write(fd, $0.baseAddress, data.count) }) == data.count else { throw Failure(code: "activity_export_failed", message: "Short write to \(url.path)") }
    }
    static func timestamp(_ date: Date) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: date)
    }
    func status() -> [String: Any] {
        let limits = settings
        let count = current().count
        return queue.sync {
            var row: [String: Any] = ["directory": directory.path, "entries": count, "settings": limits.json,
                                      "thumbnailFiles": (try? FileManager.default.contentsOfDirectory(atPath: thumbnailDirectory.path))?.count ?? 0,
                                      "skippedLines": skippedLines, "unflushed": pending.count, "testDirectory": ActivityLaunch.directoryOverride != nil,
                                      "recording": !ActivityLaunch.activityOff]
            if let error = queueStorageError { row["storageError"] = error }
            return row
        }
    }

    // MARK: Thumbnails

    func thumbnailURL(_ id: String) -> URL { thumbnailDirectory.appendingPathComponent("\(id).jpg") }
    private func deleteThumbnails() {
        for name in (try? FileManager.default.contentsOfDirectory(atPath: thumbnailDirectory.path)) ?? [] {
            unlink(thumbnailDirectory.appendingPathComponent(name).path)
        }
    }
    private func removeOrphanThumbnails() {
        let known = Set(entries.compactMap { $0["thumbnail"] as? Bool == true ? "\($0["id"] as? String ?? "").jpg" : nil })
        for name in (try? FileManager.default.contentsOfDirectory(atPath: thumbnailDirectory.path)) ?? [] where !known.contains(name) {
            unlink(thumbnailDirectory.appendingPathComponent(name).path)
        }
    }
    /// A low-resolution JPEG of the exact target window, taken shortly after the action without
    /// delaying its reply. One capture per window at a time; a busy window is skipped.
    func captureThumbnail(windowId: Int, entryId: String, pid: pid_t) {
        guard CGPreflightScreenCaptureAccess() else { return }
        let destination = thumbnailURL(entryId)
        queue.async { [self] in
            guard !capturing.contains(windowId) else { return }
            capturing.insert(windowId)
            queue.asyncAfter(deadline: .now() + 0.3) { [self] in
                Task.detached {
                    defer { self.queue.async { self.capturing.remove(windowId) } }
                    do {
                        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
                        guard let window = content.windows.first(where: { $0.windowID == UInt32(windowId) }) else { return }
                        let filter = SCContentFilter(desktopIndependentWindow: window)
                        let configuration = SCStreamConfiguration()
                        let scale = min(1, 320 / max(window.frame.width, window.frame.height, 1))
                        configuration.width = max(1, Int(window.frame.width * scale))
                        configuration.height = max(1, Int(window.frame.height * scale))
                        configuration.showsCursor = false
                        configuration.ignoreShadowsSingleWindow = true
                        let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
                        // Secure fields are filled like in every other capture (capture-privacy.md, item 18).
                        let raw = CapturedFrame(image: image, windowId: windowId, pid: pid, bounds: window.frame, pixelWidth: image.width, pixelHeight: image.height, capturedAt: Date())
                        guard CapturePrivacy.exclusion(pid: pid) == nil, let filled = try? CapturePrivacy.redactWindow(raw),
                              let jpeg = NSBitmapImageRep(cgImage: filled.image).representation(using: .jpeg, properties: [.compressionFactor: 0.6]) else { return }
                        self.queue.async {
                            guard self.settings.thumbnails, self.entries.contains(where: { $0["id"] as? String == entryId }) else { return }
                            try? self.locked { try self.writeExport(jpeg, to: destination) }
                            self.changed()
                        }
                    } catch {
                        DispatchQueue.main.async { ScreenCaptureConsent.shared.record(error) }
                    }
                }
            }
        }
    }
}

/// Records one timeline entry per action, around the worker's request handling.
enum ActivityRecorder {
    /// Methods that only read or report. Everything else is an action, including methods added later.
    static let reads: Set<String> = ["observe", "observe_with_screenshot", "screenshot", "read_text", "blockers", "menu", "notifications", "dock_items",
                                     "macos_layout", "wait", "activity", "keep_awake", "find", "zoom", "consent", "consent_wait",
                                     "workflow_describe", "workflow_resolve"]
    /// The recorded operation, or nil for a read.
    static func operation(_ method: String, _ input: [String: Any]) -> String? {
        if MandatoryFeedback.passive.contains(method) || reads.contains(method) { return nil }
        let operation = input["operation"] as? String
        let action = input["action"] as? String
        switch method {
        case "act": return operation ?? "act"
        case "window": return (operation ?? "get") == "get" ? nil : "window_\(operation ?? "")"
        case "menu_extras": return (operation ?? "list") == "list" ? nil : "menu_extra_\(operation ?? "")"
        case "agent_desk", "focus_guard": return (action ?? "status") == "status" ? nil : "\(method)_\(action ?? "")"
        case "record": return (action ?? "status") == "status" ? nil : "record_\(action ?? "")"
        case "clipboard": return operation?.hasPrefix("write") == true ? "clipboard_write" : nil
        case "browser_activity": return "browser_tab"
        default: return method
        }
    }
    /// The activity layer around the worker's request handling: answers `activity` and `keep_awake`
    /// and records every other action's outcome. On the action thread it only reads a few values
    /// and enqueues a draft; everything else happens on the store's queue after the reply. A caller
    /// that ran the action elsewhere (structured runs) passes its own start time.
    static func run(_ worker: Worker, _ input: [String: Any], started: Date = Date(), _ body: () throws -> [String: Any]) throws -> [String: Any] {
        let method = input["method"] as? String ?? ""
        SessionClients.shared.note(worker.sessionID, input)
        if method == "activity" { return try activity(worker, input) }
        if method == "keep_awake" { return try KeepAwake.shared.request(input, session: worker.sessionID) }
        guard !ActivityLaunch.activityOff, let operation = operation(method, input) else { return try body() }
        // An action consumes its observation: take its pid now (a dictionary lookup).
        let pid = (input["observationId"] as? String).flatMap { worker.snapshots[$0]?.pid }
        func finish(_ outcome: String, error: String? = nil, result: [String: Any]? = nil) {
            let draft = ActivityDraft(session: worker.sessionID, client: SessionClients.shared.name(worker.sessionID), method: method, operation: operation,
                                      pid: pid, identity: input["app"] as? String, label: input["activityLabel"] as? String, summary: input["summary"] as? String, started: started, ended: Date(),
                                      outcome: outcome, error: error, effect: (result?["effect"] as? [String: Any])?["kind"] as? String,
                                      resultApp: result?["app"] as? [String: Any], steps: result?["stepsTotal"] as? Int, stepsCompleted: result?["stepsCompleted"] as? Int)
            if outcome == "error" { InterfaceSounds.shared.play(error == "consent_denied" ? "blocked" : "failed") }
            let store = ActivityStore.shared
            guard store.settings.thumbnails, let target = pid ?? (result?["app"] as? [String: Any])?["pid"].flatMap({ ($0 as? Int).map(pid_t.init) }) else {
                store.record(draft)
                return
            }
            // Opt-in thumbnails: the window is chosen after the reply, on the main queue.
            let session = worker.sessionID
            DispatchQueue.main.async {
                // Never-capture apps get no thumbnail; without Accessibility no field could be filled.
                let allowed = CapturePrivacy.exclusion(pid: target) == nil && AXIsProcessTrusted()
                let window = !allowed ? nil : Feedback.current?.cursorTarget(session: session, pid: target)
                    ?? worker.windowInfo(target, cached: true).first(where: { $0["onScreen"] as? Bool == true })?["windowId"] as? Int
                let id = UUID().uuidString.lowercased()
                store.record(draft, id: id, thumbnail: window != nil)
                if let window = window { store.captureThumbnail(windowId: window, entryId: id, pid: target) }
            }
        }
        do {
            let result = try body()
            // A batch reports a stopped run in its result, not as a thrown failure.
            if result["status"] as? String == "stopped", let code = (result["error"] as? [String: Any])?["code"] as? String {
                finish("error", error: code, result: result)
            } else {
                finish("ok", result: result)
            }
            return result
        } catch let failure as Failure {
            finish("error", error: failure.code)
            throw failure
        } catch {
            finish("error", error: "native_error")
            throw error
        }
    }
    /// Read-only for clients: the calling session's own entries. Clearing and export exist only in
    /// the Timeline window. The window operations below are for E2E workers (test transport only).
    static func activity(_ worker: Worker, _ input: [String: Any]) throws -> [String: Any] {
        let store = ActivityStore.shared
        switch input["operation"] as? String ?? "list" {
        case "list":
            let limit = min(500, max(1, input["limit"] as? Int ?? 50))
            let settings = store.settings
            var result: [String: Any] = ["session": worker.sessionID, "client": SessionClients.shared.name(worker.sessionID) ?? "MCP client",
                                         "entries": store.list(session: worker.sessionID, limit: limit), "retention": ["maxEntries": settings.maxEntries, "maxAgeDays": settings.maxAgeDays],
                                         "thumbnails": settings.thumbnails, "scope": "this session's own actions; metadata only"]
            if let error = store.storageError { result["storageError"] = error }
            return result
        case "status": return store.status()
        case let operation where ActivityLaunch.testMode && ["open_settings", "settings_state", "close_settings"].contains(operation):
            // Test transport only: the Settings window behind every window, never activated.
            let settings = SettingsWindow.shared
            switch operation {
            case "open_settings": settings.show(activate: false, page: (input["page"] as? String).flatMap(SettingsPage.init(rawValue:)))
            case "close_settings": settings.testClose()
            default: break
            }
            return settings.testState()
        case let operation where ActivityLaunch.testMode:
            let window = TimelineWindow.shared
            switch operation {
            case "open_window": window.show(activate: false)
            case "close_window": window.testClose()
            case "filter_window": window.testFilter(session: input["session"] as? String, app: input["app"] as? String)
            case "window_state": break
            default: try fail("invalid_input", "Unknown activity operation")
            }
            return window.testState()
        default: try fail("invalid_input", "activity operations: list, status")
        }
    }
}
