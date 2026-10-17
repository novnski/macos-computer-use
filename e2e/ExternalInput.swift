import AppKit

// Deliberately runs in another process. This proves OS-delivered external input, not physical
// hardware input. No application action or worker testing bypass is involved.
// Usage: external-input <pid> [control | escape | down-return | click <x> <y>]; control by default.
let arguments = CommandLine.arguments
guard arguments.count >= 2, let pid = pid_t(arguments[1]) else { exit(2) }
func key(_ code: CGKeyCode, modifier: CGEventFlags? = nil) {
    for down in [true, false] {
        guard let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) else { exit(3) }
        if let modifier = modifier {
            event.type = .flagsChanged
            event.flags = down ? modifier : []
        }
        event.postToPid(pid)
        usleep(40_000)
    }
}
switch arguments.count > 2 ? arguments[2] : "control" {
case "control": key(59, modifier: .maskControl)
case "escape": key(53)
case "down-return": key(125); key(36)
case "click":
    guard arguments.count == 5, let x = Double(arguments[3]), let y = Double(arguments[4]) else { exit(2) }
    for type in [CGEventType.leftMouseDown, .leftMouseUp] {
        guard let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: CGPoint(x: x, y: y), mouseButton: .left) else { exit(3) }
        event.postToPid(pid)
        usleep(40_000)
    }
default: exit(2)
}
