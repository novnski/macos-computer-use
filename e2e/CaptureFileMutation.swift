import Foundation
import Darwin

// External, bounded file growth for the private capture adapter E2E. VM harness supplies only
// paths in its own private artifact directory. Stop never deletes or rewrites another file.
let arguments = CommandLine.arguments
if arguments.count != 4 { exit(2) }
let path = arguments[1]
let ready = arguments[2]
let stop = arguments[3]
let descriptor = open(path, O_WRONLY | O_APPEND | O_NOFOLLOW | O_CLOEXEC)
if descriptor < 0 { exit(3) }
defer { close(descriptor) }
let bytes = [UInt8](repeating: 0x5a, count: 64 * 1024)
var total = 0
for _ in 0..<64 {
    if FileManager.default.fileExists(atPath: stop) { break }
    let written = bytes.withUnsafeBytes { write(descriptor, $0.baseAddress, $0.count) }
    if written != bytes.count { exit(4) }
    total += written
    if total == bytes.count {
        try Data("started\n".utf8).write(to: URL(fileURLWithPath: ready), options: .atomic)
    }
    usleep(1_000)
}
print(total)
