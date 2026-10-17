import AppKit
import Foundation
import Darwin

final class NativeDaemon {
    let path: String
    let feedback = Feedback()
    private var listener: Int32 = -1
    private var processLock: Int32 = -1
    private var ownsSocket = false
    init(path: String) { self.path = path }
    static func showExistingSetup(at path:String) -> Bool {
        let client = socket(AF_UNIX,SOCK_STREAM,0)
        guard client >= 0 else { return false }
        defer { close(client) }
        var address = sockaddr_un(); address.sun_family = sa_family_t(AF_UNIX);address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        let bytes = Array(path.utf8)+[0]
        guard bytes.count <= MemoryLayout.size(ofValue:address.sun_path) else { return false }
        withUnsafeMutableBytes(of:&address.sun_path) { $0.copyBytes(from:bytes) }
        let connected = withUnsafePointer(to:&address) { $0.withMemoryRebound(to:sockaddr.self,capacity:1) { Darwin.connect(client,$0,socklen_t(MemoryLayout<sockaddr_un>.size)) } }
        guard connected == 0 else { return false }
        var uid:uid_t = 0;var gid:gid_t = 0
        guard getpeereid(client,&uid,&gid) == 0,uid == getuid() else { return false }
        var noSignal:Int32 = 1
        setsockopt(client,SOL_SOCKET,SO_NOSIGPIPE,&noSignal,socklen_t(MemoryLayout<Int32>.size))
        let request = Data("{\"id\":1,\"method\":\"request_permissions\"}\n".utf8)
        _ = request.withUnsafeBytes { Darwin.write(client,$0.baseAddress!,request.count) }
        return true
    }
    func start() throws {
        processLock = open((path+".lock"),O_CREAT | O_RDWR | O_NOFOLLOW,0o600)
        guard processLock >= 0, flock(processLock,LOCK_EX | LOCK_NB) == 0 else { try fail("socket_busy","Another worker owns the daemon lock") }
        listener = socket(AF_UNIX, SOCK_STREAM, 0)
        guard listener >= 0 else { try fail("socket_failed", "Cannot create local socket") }
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        let bytes = Array(path.utf8) + [0]
        guard bytes.count <= MemoryLayout.size(ofValue: address.sun_path) else { try fail("socket_path_too_long", "Local socket path is too long") }
        withUnsafeMutableBytes(of: &address.sun_path) { destination in destination.copyBytes(from: bytes) }
        if FileManager.default.fileExists(atPath:path) {
            guard let attrs = try? FileManager.default.attributesOfItem(atPath:path), attrs[.type] as? FileAttributeType == .typeSocket, attrs[.ownerAccountID] as? UInt32 == getuid() else { try fail("socket_conflict","Refusing to replace an unowned socket") }
            let probe = socket(AF_UNIX,SOCK_STREAM,0)
            let connected = withUnsafePointer(to:&address) { $0.withMemoryRebound(to:sockaddr.self,capacity:1) { Darwin.connect(probe,$0,socklen_t(MemoryLayout<sockaddr_un>.size)) } }
            let savedError = errno;close(probe)
            guard connected != 0, [ECONNREFUSED,ENOENT].contains(savedError) else { try fail("socket_busy","An existing worker is listening") }
            unlink(path)
        }
        let bound = withUnsafePointer(to: &address) { pointer in pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(listener, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
        guard bound == 0 else { try fail("socket_busy", "A native worker is already listening or its socket needs cleanup") }
        ownsSocket = true
        chmod(path, 0o600)
        guard listen(listener, 16) == 0 else { try fail("socket_listen_failed", "Cannot listen on local socket") }
        DispatchQueue.global(qos: .userInitiated).async { [self] in
            while true {
                let client = accept(listener, nil, nil)
                if client < 0 { break }
                var uid: uid_t = 0; var gid: gid_t = 0
                guard getpeereid(client, &uid, &gid) == 0, uid == getuid() else { close(client); continue }
                var enabled: Int32 = 1
                setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &enabled, socklen_t(MemoryLayout<Int32>.size))
                DispatchQueue.global(qos: .userInitiated).async { [self] in serve(client) }
            }
        }
    }
    /// Runs a request on the main thread through the run loop rather than the serial main queue, so
    /// while one client's action waits in a nested run loop (key hold, drag, capture) other clients
    /// are still answered. Conflicting input from another client is refused by the action lock.
    private func onMain<T>(_ body: @escaping () -> T) -> T {
        let done = DispatchSemaphore(value: 0)
        var result: T?
        RunLoop.main.perform(inModes: [.common]) { result = body(); done.signal() }
        CFRunLoopWakeUp(CFRunLoopGetMain())
        done.wait()
        return result!
    }
    private func serve(_ client: Int32) {
        let worker = onMain { Worker(feedback: self.feedback) }
        worker.isCancelled = {
            var byte: UInt8 = 0
            return recv(client, &byte, 1, MSG_PEEK | MSG_DONTWAIT) == 0
        }
        let writer = ReplyWriter { data in
            data.withUnsafeBytes { pointer -> Bool in
                guard let base = pointer.baseAddress else { return false }
                var offset = 0
                while offset < data.count {
                    let count = Darwin.write(client, base.advanced(by: offset), data.count - offset)
                    if count <= 0 { return false }
                    offset += count
                }
                return true
            }
        }
        // Progress lines (written on the main thread while a request runs) go through the same
        // writer, so they never interleave with a wait's reply. They arrive with their newline.
        worker.progress.write = { data in _ = writer.write(Data(data.dropLast())) }
        // Waits run on their own threads while this one keeps reading the client's requests
        // (docs/features/waits.md items 30-39). Only this reader detects end of file: it ends the
        // connection's waits and closes the socket after their threads have finished with it.
        let waits = DispatchGroup()
        defer {
            Waits.endConnection(worker, waits)
            close(client); DispatchQueue.main.async { worker.dispose() }
        }
        var pending = Data()
        var bytes = [UInt8](repeating: 0, count: 65536)
        // Bytes already searched for a newline; a large clipboard line is scanned once.
        var scanned = 0
        while true {
            let count = Darwin.read(client, &bytes, bytes.count)
            if count <= 0 { break }
            pending.append(contentsOf: bytes.prefix(count))
            if pending.count > ClipboardService.lineLimit { break }
            while let newline = pending[pending.index(pending.startIndex, offsetBy: scanned)...].firstIndex(of: 10) {
                scanned = 0
                let received = String(decoding: pending[..<newline], as: UTF8.self)
                pending.removeSubrange(...newline)
                // Consent prompts block this client's thread, not the main run loop (native/ConsentGate.swift).
                let (refused, line) = Consent.gate(received, worker: worker, client: client)
                if refused == nil, Waits.isWait(line) {
                    waits.enter()
                    DispatchQueue.global(qos: .userInitiated).async {
                        defer { waits.leave() }
                        if let output = Waits.response(line, worker: worker) { _ = writer.write(output) }
                    }
                    continue
                }
                // Structured actions run on this thread (native/StructuredActions.swift).
                let output = refused ?? Waits.response(line, worker: worker) ?? StructuredActions.response(line, worker: worker, client: client)
                    ?? onMain { WorkerMain.response(line, worker: worker) }
                if !writer.write(output) { return }
            }
            scanned = pending.count
        }
    }
    deinit { if listener >= 0 { close(listener) }; if ownsSocket { unlink(path) }; if processLock >= 0 { close(processLock) } }
}

/// Writes whole reply lines for one connection; a wait's reply never interleaves with another's.
final class ReplyWriter: @unchecked Sendable {
    private let lock = NSLock()
    private var failed = false
    private let send: (Data) -> Bool
    init(_ send: @escaping (Data) -> Bool) { self.send = send }
    func write(_ reply: Data) -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard !failed else { return false }
        if !send(reply + Data([10])) { failed = true }
        return !failed
    }
}
