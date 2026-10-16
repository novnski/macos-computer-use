import AppKit

// Deliberately runs in another process. This proves OS-delivered external input, not physical
// hardware input. No application action or worker testing bypass is involved.
guard CommandLine.arguments.count == 2, let pid = pid_t(CommandLine.arguments[1]) else { exit(2) }
for down in [true, false] {
    guard let event = CGEvent(keyboardEventSource: nil, virtualKey: 59, keyDown: down) else { exit(3) }
    event.type = .flagsChanged
    event.flags = down ? .maskControl : []
    event.postToPid(pid)
    usleep(40_000)
}
