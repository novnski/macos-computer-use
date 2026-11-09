import AppKit
import CoreGraphics

final class CaptureView: NSView {
    var frameNumber = 0
    override func draw(_ dirtyRect: NSRect) {
        let color = CGFloat(frameNumber % 251) / 251
        NSColor(calibratedRed: color, green: 0.4, blue: 1 - color, alpha: 1).setFill()
        bounds.fill()
        ("CLI capture frame \(frameNumber)" as NSString).draw(at: NSPoint(x: 30, y: 60),
            withAttributes: [.font: NSFont.systemFont(ofSize: 28), .foregroundColor: NSColor.white])
    }
}

final class Delegate: NSObject, NSApplicationDelegate {
    let statePath: String
    var window: NSWindow!
    let captureView = CaptureView(frame: NSRect(x: 0, y: 0, width: 600, height: 300))
    init(_ statePath: String) { self.statePath = statePath; super.init() }
    func applicationDidFinishLaunching(_ notification: Notification) {
        window = NSWindow(contentRect: captureView.frame, styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "CLI Binary Capture Fixture"
        window.contentView = captureView
        window.orderFrontRegardless()
        var publishedFrozen: Bool?
        _ = Timer.scheduledTimer(withTimeInterval: 0.02, repeats: true) { [weak self] timer in
            guard let self else { timer.invalidate(); return }
            let frozen = FileManager.default.fileExists(atPath: self.statePath + ".freeze")
            if !frozen {
                self.captureView.frameNumber += 1
                self.captureView.needsDisplay = true
            }
            guard publishedFrozen != frozen else { return }
            let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
            let visible = rows.contains {
                ($0[kCGWindowNumber as String] as? NSNumber)?.intValue == self.window.windowNumber
                    && ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == getpid()
            }
            guard visible else { return }
            let value: [String: Any] = [
                "pid": getpid(),
                "windowNumber": self.window.windowNumber,
                "compositorReady": true,
                "frozen": frozen,
                "frameNumber": self.captureView.frameNumber,
                "keyWindowNumber": NSApp.keyWindow?.windowNumber ?? 0,
                "mainWindowNumber": NSApp.mainWindow?.windowNumber ?? 0,
            ]
            try! JSONSerialization.data(withJSONObject: value).write(to: URL(fileURLWithPath: self.statePath), options: .atomic)
            publishedFrozen = frozen
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = Delegate(CommandLine.arguments[1])
app.delegate = delegate
app.run()
