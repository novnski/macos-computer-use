import AppKit
import CoreImage
import ImageIO
import SwiftUI
import UniformTypeIdentifiers

// Offscreen renderer for the design prototypes. Nothing here is ever ordered on screen: windows are
// created, laid out and drawn with cacheDisplay(in:to:) while the process runs with the
// `.prohibited` activation policy, so it cannot take focus, show a Dock icon or raise a prompt.
// Controls draw in their active state because the window and app report key/active to AppKit.
// The legacy (macOS 14/15) renders come from a copy of this binary whose LC_BUILD_VERSION SDK is
// rewritten to 15.0, which makes AppKit draw the pre-Liquid Glass control set.

final class SnapshotWindow: NSWindow {
    override var isKeyWindow: Bool { true }
    override var isMainWindow: Bool { true }
    override var canBecomeKey: Bool { true }
    @objc(_hasActiveAppearance) func snapshotActive1() -> Bool { true }
    @objc(_hasActiveAppearanceIgnoringKeyFocus) func snapshotActive2() -> Bool { true }
    @objc(_hasKeyAppearance) func snapshotActive3() -> Bool { true }
    @objc(_hasMainAppearance) func snapshotActive4() -> Bool { true }
    @objc(_isKeyWindow) func snapshotActive5() -> Bool { true }
    @objc(_isKeyWindowIgnoringFocus) func snapshotActive6() -> Bool { true }
    @objc(hasKeyAppearance) func snapshotActive7() -> Bool { true }
    @objc(hasMainAppearance) func snapshotActive8() -> Bool { true }
}

extension NSApplication {
    @objc var snapshotIsActive: Bool { true }
    static func prepareForSnapshots() {
        NSApplication.shared.setActivationPolicy(.prohibited)
        if let original = class_getInstanceMethod(NSApplication.self, #selector(getter: NSApplication.isActive)),
           let replacement = class_getInstanceMethod(NSApplication.self, #selector(getter: NSApplication.snapshotIsActive)) {
            method_exchangeImplementations(original, replacement)
        }
    }
}

final class SnapshotState: ObservableObject {
    @Published var pass: GlassSnapshotPass = .live
    @Published var reduceMotion = false
}

struct SnapshotRoot: View {
    @ObservedObject var state: SnapshotState
    let content: AnyView
    let generation: DesignGeneration
    var body: some View {
        content
            .environment(\.designGeneration, generation)
            .environment(\.glassSnapshotPass, state.pass)
            .environment(\.controlActiveState, .key)
            .environment(\.prototypeReduceMotion, state.reduceMotion)
            .coordinateSpace(name: Snapshot.space)
    }
}

enum Render {
    static let scale: CGFloat = 2
    static let ci = CIContext(options: [.workingColorSpace: CGColorSpace(name: CGColorSpace.sRGB)!])
    nonisolated(unsafe) static var generation: DesignGeneration = .liquidGlass

    static func pump(_ seconds: TimeInterval = 0.12) { RunLoop.current.run(until: Date().addingTimeInterval(seconds)) }

    static func capture(_ view: NSView) -> CGImage {
        view.layoutSubtreeIfNeeded()
        let size = view.bounds.size
        let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(size.width * scale), pixelsHigh: Int(size.height * scale), bitsPerSample: 8, samplesPerPixel: 4,
                                   hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        rep.size = size
        view.cacheDisplay(in: view.bounds, to: rep)
        return rep.cgImage!
    }

    static func blur(_ image: CGImage, radius: CGFloat, saturation: CGFloat = 1.35) -> CGImage {
        let input = CIImage(cgImage: image)
        let extent = input.extent
        let output = input.clampedToExtent()
            .applyingGaussianBlur(sigma: radius * scale)
            .applyingFilter("CIColorControls", parameters: [kCIInputSaturationKey: saturation])
            .cropped(to: extent)
        return ci.createCGImage(output, from: extent)!
    }

    static func backdrop(_ image: CGImage, size: CGSize) -> GlassBackdrop {
        GlassBackdrop(light: blur(image, radius: 3, saturation: 1.2), regular: blur(image, radius: 9), heavy: blur(image, radius: 22, saturation: 1.5), scale: scale, canvas: size)
    }

    /// Renders a SwiftUI view in an offscreen window: twice when it holds glass surfaces.
    static func two(pass window: NSWindow, state: SnapshotState, capture target: () -> NSView, size: CGSize) -> CGImage {
        state.pass = .backdrop
        pump(0.25)
        let first = capture(target())
        state.pass = .composite(backdrop(first, size: size))
        pump(0.3)
        return capture(target())
    }

    // MARK: Windows

    struct WindowSpec {
        var size: CGSize
        var title = ""
        var titled = true
        var toolbar = false
        var toolbarStyle: NSWindow.ToolbarStyle = .unified
        var titleVisible = true
        var transparentTitlebar = false
        var resizable = true
        var miniaturizable = true
        var fullSizeContent = true
        /// Use the toolbar-window corner radius even without an AppKit toolbar (System Settings).
        var toolbarRadius = false
    }

    struct RenderedWindow {
        let image: CGImage
        let size: CGSize
        let cornerRadius: CGFloat
    }

    @MainActor static func window(_ spec: WindowSpec, appearance: NSAppearance.Name, reduceMotion: Bool = false, content: AnyView) -> RenderedWindow {
        var mask: NSWindow.StyleMask = spec.titled ? [.titled, .closable] : [.borderless]
        if spec.titled && spec.miniaturizable { mask.insert(.miniaturizable) }
        if spec.titled && spec.resizable { mask.insert(.resizable) }
        if spec.fullSizeContent { mask.insert(.fullSizeContentView) }
        let window = SnapshotWindow(contentRect: NSRect(origin: .zero, size: spec.size), styleMask: mask, backing: .buffered, defer: false)
        window.appearance = NSAppearance(named: appearance)
        window.title = spec.title
        window.titleVisibility = spec.titleVisible ? .visible : .hidden
        window.titlebarAppearsTransparent = spec.transparentTitlebar
        window.isReleasedWhenClosed = false
        let state = SnapshotState()
        state.reduceMotion = reduceMotion
        let host = NSHostingView(rootView: SnapshotRoot(state: state, content: content, generation: generation))
        host.sceneBridgingOptions = spec.toolbar ? [.toolbars, .title] : [.title]
        // The window keeps the spec's size, like the product windows that set their own size.
        host.sizingOptions = []
        window.contentView = host
        if spec.toolbar { window.toolbarStyle = spec.toolbarStyle }
        window.setContentSize(spec.size)
        pump(0.35)
        let frameView = window.contentView!.superview!
        let image = two(pass: window, state: state, capture: { frameView }, size: frameView.bounds.size)
        let radius = cornerRadius(titled: spec.titled, toolbar: spec.toolbar || spec.toolbarRadius)
        let size = frameView.bounds.size
        window.contentView = nil
        return RenderedWindow(image: image, size: size, cornerRadius: radius)
    }

    /// Offscreen theme frames report a fixed 16 pt on macOS 27, so the renderer uses each
    /// generation's on-screen radii: 10 pt on 14/15, 16 pt for titlebar-only and 26 pt for toolbar
    /// windows on 26+.
    /// A window built by product code (for example an NSTabViewController), with every SwiftUI
    /// root wrapped by the caller in SnapshotRoot(state:).
    @MainActor static func window(appearance: NSAppearance.Name, toolbar: Bool, build: (SnapshotState) -> NSWindow) -> RenderedWindow {
        let state = SnapshotState()
        let window = build(state)
        window.appearance = NSAppearance(named: appearance)
        window.isReleasedWhenClosed = false
        pump(0.45)
        let frameView = window.contentView!.superview!
        let image = two(pass: window, state: state, capture: { frameView }, size: frameView.bounds.size)
        let size = frameView.bounds.size
        window.contentViewController = nil
        window.contentView = nil
        return RenderedWindow(image: image, size: size, cornerRadius: cornerRadius(titled: true, toolbar: toolbar))
    }

    static func cornerRadius(titled: Bool, toolbar: Bool) -> CGFloat {
        guard titled else { return 0 }
        if generation == .legacy { return 10 }
        return toolbar ? 26 : 16
    }

    // MARK: Desktop

    struct Placed {
        let window: RenderedWindow
        let origin: CGPoint  // top-left, in points
        var shadow = true
    }

    /// Wallpaper + windows (with system-like shadows and rims), as one image.
    static func desktop(size: CGSize, dark: Bool, windows: [Placed], wallpaper: CGImage? = nil) -> CGImage {
        let w = Int(size.width * scale), h = Int(size.height * scale)
        let context = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        let paper = wallpaper ?? Wallpaper.image(size: size, dark: dark)
        context.draw(paper, in: CGRect(x: 0, y: 0, width: w, height: h))
        for placed in windows {
            let r = placed.window
            let rect = CGRect(x: placed.origin.x * scale, y: CGFloat(h) - (placed.origin.y + r.size.height) * scale, width: r.size.width * scale, height: r.size.height * scale)
            let path = CGPath(roundedRect: rect, cornerWidth: r.cornerRadius * scale, cornerHeight: r.cornerRadius * scale, transform: nil)
            if placed.shadow {
                context.saveGState()
                context.setShadow(offset: CGSize(width: 0, height: -24 * scale), blur: 64 * scale, color: NSColor.black.withAlphaComponent(dark ? 0.75 : 0.5).cgColor)
                context.beginTransparencyLayer(auxiliaryInfo: nil)
                context.setShadow(offset: CGSize(width: 0, height: -3 * scale), blur: 10 * scale, color: NSColor.black.withAlphaComponent(dark ? 0.5 : 0.25).cgColor)
                context.beginTransparencyLayer(auxiliaryInfo: nil)
                context.addPath(path); context.clip()
                context.draw(r.image, in: rect)
                context.endTransparencyLayer()
                context.endTransparencyLayer()
                context.restoreGState()
            } else {
                context.saveGState(); context.addPath(path); context.clip(); context.draw(r.image, in: rect); context.restoreGState()
            }
            if r.cornerRadius > 0 {
                // Outer hairline, and the light inner rim dark windows get.
                context.saveGState()
                context.addPath(path)
                context.setStrokeColor(NSColor.black.withAlphaComponent(dark ? 0.6 : 0.18).cgColor)
                context.setLineWidth(1 * scale)
                context.strokePath()
                if dark {
                    let inner = CGPath(roundedRect: rect.insetBy(dx: 1 * scale, dy: 1 * scale), cornerWidth: (r.cornerRadius - 1) * scale, cornerHeight: (r.cornerRadius - 1) * scale, transform: nil)
                    context.addPath(inner)
                    context.setStrokeColor(NSColor.white.withAlphaComponent(0.14).cgColor)
                    context.setLineWidth(0.5 * scale)
                    context.strokePath()
                }
                context.restoreGState()
            }
        }
        return context.makeImage()!
    }

    /// A SwiftUI overlay (HUD, menu, cursor, menu bar) drawn over a desktop image, with glass
    /// sampling the desktop beneath it.
    @MainActor static func overlay(desktop: CGImage, size: CGSize, appearance: NSAppearance.Name, reduceMotion: Bool = false, content: AnyView) -> CGImage {
        let window = SnapshotWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
        window.appearance = NSAppearance(named: appearance)
        window.isReleasedWhenClosed = false
        let state = SnapshotState()
        state.reduceMotion = reduceMotion
        let root = ZStack(alignment: .topLeading) {
            Image(decorative: desktop, scale: scale).resizable().frame(width: size.width, height: size.height)
            content.frame(width: size.width, height: size.height, alignment: .topLeading)
        }
        .frame(width: size.width, height: size.height)
        let host = NSHostingView(rootView: SnapshotRoot(state: state, content: AnyView(root), generation: generation))
        host.frame = NSRect(origin: .zero, size: size)
        window.contentView = host
        pump(0.2)
        let image = two(pass: window, state: state, capture: { host }, size: size)
        window.contentView = nil
        return image
    }

    /// Transparent rendering of a SwiftUI view (glyphs, cursors, icons).
    @MainActor static func view(size: CGSize, appearance: NSAppearance.Name, content: AnyView) -> CGImage {
        let window = SnapshotWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
        window.appearance = NSAppearance(named: appearance)
        window.isOpaque = false
        window.backgroundColor = .clear
        let state = SnapshotState()
        let host = NSHostingView(rootView: SnapshotRoot(state: state, content: content, generation: generation))
        host.frame = NSRect(origin: .zero, size: size)
        window.contentView = host
        pump(0.15)
        let image = two(pass: window, state: state, capture: { host }, size: size)
        window.contentView = nil
        return image
    }

    // MARK: Output

    static func crop(_ image: CGImage, _ rect: CGRect) -> CGImage {
        image.cropping(to: CGRect(x: rect.minX * scale, y: rect.minY * scale, width: rect.width * scale, height: rect.height * scale)) ?? image
    }

    static func writePNG(_ image: CGImage, _ url: URL) {
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        let destination = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil)!
        CGImageDestinationAddImage(destination, image, [kCGImagePropertyDPIWidth: 144, kCGImagePropertyDPIHeight: 144] as CFDictionary)
        CGImageDestinationFinalize(destination)
    }

    /// An animated PNG (plays in browsers and Quick Look), looping.
    static func writeAPNG(_ frames: [CGImage], fps: Double, _ url: URL) {
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        let destination = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, frames.count, nil)!
        CGImageDestinationSetProperties(destination, [kCGImagePropertyPNGDictionary: [kCGImagePropertyAPNGLoopCount: 0]] as CFDictionary)
        for frame in frames {
            CGImageDestinationAddImage(destination, frame, [kCGImagePropertyPNGDictionary: [kCGImagePropertyAPNGDelayTime: 1 / fps]] as CFDictionary)
        }
        CGImageDestinationFinalize(destination)
    }

    /// Frames side by side (wrapping into rows), each labelled with its time.
    static func strip(_ frames: [CGImage], labels: [String], columns: Int, background: NSColor) -> CGImage {
        let fw = frames[0].width, fh = frames[0].height
        let gap = Int(12 * scale), labelHeight = Int(22 * scale)
        let rows = Int(ceil(Double(frames.count) / Double(columns)))
        let w = columns * fw + (columns + 1) * gap
        let h = rows * (fh + labelHeight) + (rows + 1) * gap
        let context = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        context.setFillColor(background.cgColor)
        context.fill(CGRect(x: 0, y: 0, width: w, height: h))
        let ns = NSGraphicsContext(cgContext: context, flipped: false)
        NSGraphicsContext.saveGraphicsState(); NSGraphicsContext.current = ns
        for (i, frame) in frames.enumerated() {
            let col = i % columns, row = i / columns
            let x = gap + col * (fw + gap)
            let yTop = gap + row * (fh + labelHeight + gap)
            let y = h - yTop - fh
            context.draw(frame, in: CGRect(x: x, y: y, width: fw, height: fh))
            let attributes: [NSAttributedString.Key: Any] = [.font: NSFont.monospacedDigitSystemFont(ofSize: 11 * scale, weight: .medium), .foregroundColor: NSColor(white: 0.35, alpha: 1)]
            (labels[i] as NSString).draw(at: CGPoint(x: CGFloat(x), y: CGFloat(y - labelHeight) + 4 * scale), withAttributes: attributes)
        }
        NSGraphicsContext.restoreGraphicsState()
        return context.makeImage()!
    }
}

// MARK: Wallpaper

/// An original abstract wallpaper (soft colour fields), so renders never depend on the user's
/// desktop picture. Light and dark variants.
enum Wallpaper {
    nonisolated(unsafe) static var cache: [String: CGImage] = [:]

    static func image(size: CGSize, dark: Bool) -> CGImage {
        let key = "\(Int(size.width))x\(Int(size.height))-\(dark)"
        if let cached = cache[key] { return cached }
        let scale = Render.scale
        let w = Int(size.width * scale), h = Int(size.height * scale)
        let space = CGColorSpace(name: CGColorSpace.sRGB)!
        let context = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        func c(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat, _ a: CGFloat = 1) -> CGColor { CGColor(colorSpace: space, components: [r, g, b, a])! }
        let base = dark ? [c(0.04, 0.06, 0.16), c(0.09, 0.05, 0.20)] : [c(0.62, 0.78, 0.98), c(0.93, 0.80, 0.86)]
        let gradient = CGGradient(colorsSpace: space, colors: base as CFArray, locations: [0, 1])!
        context.drawLinearGradient(gradient, start: CGPoint(x: 0, y: CGFloat(h)), end: CGPoint(x: CGFloat(w), y: 0), options: [])
        let blobs: [(CGFloat, CGFloat, CGFloat, CGColor)] = dark ? [
            (0.18, 0.30, 0.55, c(0.20, 0.25, 0.75, 0.85)), (0.78, 0.22, 0.50, c(0.55, 0.20, 0.62, 0.70)),
            (0.62, 0.86, 0.45, c(0.05, 0.45, 0.60, 0.65)), (0.95, 0.70, 0.35, c(0.85, 0.35, 0.30, 0.45)),
        ] : [
            (0.15, 0.25, 0.55, c(0.45, 0.62, 1.00, 0.90)), (0.80, 0.20, 0.50, c(0.98, 0.62, 0.55, 0.85)),
            (0.60, 0.85, 0.50, c(0.55, 0.85, 0.85, 0.80)), (0.98, 0.75, 0.35, c(1.00, 0.78, 0.50, 0.70)),
            (0.35, 0.95, 0.35, c(0.75, 0.62, 0.98, 0.70)),
        ]
        let side = CGFloat(max(w, h))
        for (x, y, r, color) in blobs {
            let center = CGPoint(x: x * CGFloat(w), y: CGFloat(h) - y * CGFloat(h))
            let g = CGGradient(colorsSpace: space, colors: [color, color.copy(alpha: 0)!] as CFArray, locations: [0, 1])!
            context.drawRadialGradient(g, startCenter: center, startRadius: 0, endCenter: center, endRadius: r * side, options: [])
        }
        let raw = context.makeImage()!
        let blurred = Render.blur(raw, radius: 40, saturation: 1.1)
        cache[key] = blurred
        return blurred
    }
}
