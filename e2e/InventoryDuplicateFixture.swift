// VM E2E fixture: a uniquely named ordinary app with a window, no input or activation.
import AppKit
import Foundation

let statePath = CommandLine.arguments.dropFirst().first
final class DuplicateFixture: NSObject, NSApplicationDelegate {
    var window: NSWindow?
    func applicationDidFinishLaunching(_ notification: Notification) {
        let content = NSRect(x: 70, y: 70, width: 260, height: 160)
        let window = NSWindow(contentRect: content, styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "MCU Inventory Duplicate Fixture"
        window.orderBack(nil)
        self.window = window
        if let statePath {
            let body = "{\"pid\":\(ProcessInfo.processInfo.processIdentifier)}\n"
            try? body.write(toFile: statePath, atomically: true, encoding: .utf8)
        }
    }
}
let application = NSApplication.shared
let delegate = DuplicateFixture()
application.delegate = delegate
application.setActivationPolicy(.regular)
application.run()
