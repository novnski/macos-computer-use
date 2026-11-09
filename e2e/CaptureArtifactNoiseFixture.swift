import AppKit
import CoreGraphics

final class NoiseView: NSView {
    private let bitmap: NSBitmapImageRep
    override init(frame frameRect: NSRect) {
        let width = 920
        let height = 610
        bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: width, pixelsHigh: height,
            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
            colorSpaceName: .deviceRGB, bytesPerRow: width * 4, bitsPerPixel: 32)!
        super.init(frame: frameRect)
        var state: UInt64 = 0x123456789abcdef
        let bytes = bitmap.bitmapData!
        for index in 0..<(width * height) {
            state ^= state << 13
            state ^= state >> 7
            state ^= state << 17
            bytes[index * 4] = UInt8(truncatingIfNeeded: state)
            bytes[index * 4 + 1] = UInt8(truncatingIfNeeded: state >> 8)
            bytes[index * 4 + 2] = UInt8(truncatingIfNeeded: state >> 16)
            bytes[index * 4 + 3] = 255
        }
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
    override func draw(_ dirtyRect: NSRect) { bitmap.draw(in: bounds) }
}

final class Delegate: NSObject, NSApplicationDelegate {
    var window: NSWindow!
    let statePath: String
    init(_ statePath: String) { self.statePath = statePath; super.init() }
    func applicationDidFinishLaunching(_ notification: Notification) {
        window = NSWindow(contentRect: NSRect(x: 30, y: 40, width: 960, height: 640),
            styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Capture Artifact Byte Budget Fixture"
        window.contentView = NoiseView(frame: NSRect(x: 0, y: 0, width: 960, height: 640))
        window.orderFrontRegardless()
        window.displayIfNeeded()
        let deadline = Date().addingTimeInterval(5)
        _ = Timer.scheduledTimer(withTimeInterval: 0.02, repeats: true) { [weak self] timer in
            guard let self else { timer.invalidate(); return }
            let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
            let visible = rows.contains { ($0[kCGWindowNumber as String] as? NSNumber)?.intValue == self.window.windowNumber }
            if !visible && Date() < deadline { return }
            let state: [String: Any] = ["pid": ProcessInfo.processInfo.processIdentifier,
                "windowNumber": self.window.windowNumber, "compositorReady": visible]
            let data = try! JSONSerialization.data(withJSONObject: state, options: [.sortedKeys])
            try! data.write(to: URL(fileURLWithPath: self.statePath), options: .atomic)
            timer.invalidate()
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = Delegate(CommandLine.arguments[1])
app.delegate = delegate
app.run()
