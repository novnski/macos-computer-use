// VM-only E2E launcher: real mcu-server stdout over a bounded Unix socketpair.
// Padding is JSON whitespace, not a fabricated progress frame or action result.
import Foundation
import Darwin
import Dispatch

var virtualized: Int32 = 0
var virtualizedSize = MemoryLayout<Int32>.size
guard ProcessInfo.processInfo.environment["MACOS_COMPUTER_USE_E2E_VM"] == "1",
      sysctlbyname("kern.hv_vmm_present", &virtualized, &virtualizedSize, nil, 0) == 0,
      virtualized == 1 else { exit(64) }
let args = CommandLine.arguments
guard args.count == 6 else { exit(64) }
let executable = args[1], arm = args[2], ready = args[3], release = args[4], evidence = args[5]
var sockets: [Int32] = [0, 0]
guard socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0 else { exit(70) }
let reader = sockets[0], writer = sockets[1]
var requested: Int32 = 1024
let sendBufferStatus = setsockopt(writer, SOL_SOCKET, SO_SNDBUF, &requested, socklen_t(MemoryLayout<Int32>.size))
var lowWater: Int32 = 1
let lowStatus = setsockopt(writer, SOL_SOCKET, SO_SNDLOWAT, &lowWater, socklen_t(MemoryLayout<Int32>.size))
var actualBuffer: Int32 = 0, actualLow: Int32 = 0
var size = socklen_t(MemoryLayout<Int32>.size)
let bufferReadStatus = getsockopt(writer, SOL_SOCKET, SO_SNDBUF, &actualBuffer, &size)
let bufferSizeValid = size == socklen_t(MemoryLayout<Int32>.size)
size = socklen_t(MemoryLayout<Int32>.size)
let lowReadStatus = getsockopt(writer, SOL_SOCKET, SO_SNDLOWAT, &actualLow, &size)
let lowSizeValid = size == socklen_t(MemoryLayout<Int32>.size)
let child = Process()
child.executableURL = URL(fileURLWithPath: executable)
child.standardInput = FileHandle.standardInput
child.standardOutput = FileHandle(fileDescriptor: writer, closeOnDealloc: false)
child.standardError = FileHandle.standardError
do { try child.run() } catch { exit(70) }
// Cleanup signals affect only the subprocess this launcher created.
signal(SIGTERM, SIG_IGN)
let termination = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
termination.setEventHandler {
    if child.isRunning {
        child.terminate()
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.5) {
            if child.isRunning { _ = kill(child.processIdentifier, SIGKILL) }
        }
    }
}
termination.resume()

func writeJSON(_ path: String, _ value: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) else { return }
    try? data.write(to: URL(fileURLWithPath: path), options: .atomic)
}
func forward(_ bytes: [UInt8]) {
    if !bytes.isEmpty { try? FileHandle.standardOutput.write(contentsOf: Data(bytes)) }
}
func receive(_ max: Int) -> [UInt8]? {
    var bytes = [UInt8](repeating: 0, count: max)
    let count = recv(reader, &bytes, bytes.count, MSG_DONTWAIT)
    if count > 0 { return Array(bytes.prefix(count)) }
    return nil
}

var armed = false, prepared = false, filled = 0, freed = 0
var suffix = [UInt8]()
let padding = [UInt8](repeating: 32, count: 4096)
let deadline = Date().addingTimeInterval(60)
while child.isRunning && Date() < deadline {
    if !prepared && FileManager.default.fileExists(atPath: arm) {
        // The caller waits for its prior response before arming, so no server frame is in flight.
        while let bytes = receive(8192) { forward(bytes) }
        guard sendBufferStatus == 0 && lowStatus == 0 && bufferReadStatus == 0 &&
              lowReadStatus == 0 && bufferSizeValid && lowSizeValid && actualBuffer > 0 && actualLow == 1 else {
            writeJSON(ready, ["supported": false, "reason": "socket_option_unavailable",
                              "requestedSendBuffer": requested, "sndbuf": actualBuffer, "lowat": actualLow])
            prepared = true
            continue
        }
        while filled < 2 * 1024 * 1024 {
            let sent = padding.withUnsafeBytes { pointer in
                send(writer, pointer.baseAddress, pointer.count, MSG_DONTWAIT | MSG_NOSIGNAL)
            }
            if sent > 0 { filled += sent; continue }
            if sent < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) { break }
            writeJSON(ready, ["supported": false, "reason": "fill_failed", "requestedSendBuffer": requested,
                              "sndbuf": actualBuffer, "lowat": actualLow, "filledBytes": filled])
            prepared = true
            break
        }
        if prepared { continue }
        if let bytes = receive(128) { freed = bytes.count; forward(bytes) }
        let supported = filled > 0 && freed == 128
        writeJSON(ready, ["supported": supported, "requestedSendBuffer": requested, "sndbuf": actualBuffer,
                          "lowat": actualLow, "filledBytes": filled, "freedBytes": freed])
        prepared = true
        armed = supported
    }
    if armed && FileManager.default.fileExists(atPath: release) { armed = false }
    if !armed, let bytes = receive(8192) { forward(bytes) }
    usleep(10_000)
}
if child.isRunning {
    // Owned child only; preserve a failure receipt rather than leave a test process behind.
    child.terminate()
    for _ in 0..<200 {
        if !child.isRunning { break }
        usleep(10_000)
    }
    if child.isRunning { _ = kill(child.processIdentifier, SIGKILL) }
}
child.waitUntilExit()
close(writer)
while let bytes = receive(8192) { suffix.append(contentsOf: bytes) }
forward(suffix)
let text = String(decoding: suffix, as: UTF8.self)
let marker = text.range(of: "notifications/progress", options: .backwards)
let tail = marker.map { String(text[$0.lowerBound...]) }
let progressStart = marker.flatMap { text[..<$0.lowerBound].lastIndex(of: "{") }
let progressPrefixBytes = progressStart.map { text[$0...].utf8.count } ?? 0
writeJSON(evidence, [
    "exitStatus": child.terminationStatus,
    "exitReason": child.terminationReason == .exit ? "exit" : "signal",
    "filledBytes": filled,
    "freedBytes": freed,
    "requestedSendBuffer": requested,
    "sndbuf": actualBuffer,
    "suffixBytes": suffix.count,
    "progressPrefix": tail != nil,
    "progressPrefixBytes": progressPrefixBytes,
    "progressTerminated": tail?.contains("\n") ?? false,
])
close(reader)
exit(child.terminationStatus == 0 ? 0 : 70)
