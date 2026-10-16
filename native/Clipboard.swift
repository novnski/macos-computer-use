// Standalone clipboard bridge used by tests to inspect the clipboard independently of the
// worker. The server routes browser clipboard requests through the worker (ClipboardService),
// so macOS charges pasteboard access to macOS Computer Use Worker rather than to the process that
// spawned this bridge. Shares ClipboardCore with the worker.
@main enum ClipboardBridge {
    static func main() { ClipboardCore.serve() }
}
