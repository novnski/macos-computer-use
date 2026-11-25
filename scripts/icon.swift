import AppKit

// The drawn app icon (design 1C, "Path"): a graphite squircle, the agent dart, and the curved path
// it travelled as a gradient tube with three action beats. After changing the artwork, render
// an iconset with this script and copy icon_NxN.png to extension/iconN.png for N = 16, 32, 128.
// macOS 26+ shows the layered Liquid Glass version from assets/AppIcon.icon, which
// is the same geometry (design/Prototypes/Icon/IconDesigns.swift).
let directory = CommandLine.arguments[1]
try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true)

func rounded(_ points: [CGPoint], _ radii: [CGFloat], in rect: CGRect) -> CGPath {
    let raw = CGMutablePath()
    let pts = points.map { CGPoint(x: $0.x * 100, y: $0.y * 100) }
    raw.move(to: CGPoint(x: (pts[pts.count - 1].x + pts[0].x) / 2, y: (pts[pts.count - 1].y + pts[0].y) / 2))
    for i in 0..<pts.count { raw.addArc(tangent1End: pts[i], tangent2End: pts[(i + 1) % pts.count], radius: radii[i] * 100) }
    raw.closeSubpath()
    let box = raw.boundingBoxOfPath
    let s = min(rect.width / box.width, rect.height / box.height)
    var transform = CGAffineTransform(translationX: rect.minX, y: rect.minY).scaledBy(x: s, y: s).translatedBy(x: -box.minX, y: -box.minY)
    return raw.copy(using: &transform)!
}
let angle = -22.5 * Double.pi / 180
let dart = [CGPoint(x: 0, y: -1), CGPoint(x: 0.72, y: 0.84), CGPoint(x: 0, y: 0.42), CGPoint(x: -0.72, y: 0.84)].map {
    CGPoint(x: $0.x * cos(angle) - $0.y * sin(angle), y: $0.x * sin(angle) + $0.y * cos(angle))
}
let dartRadii: [CGFloat] = [0.10, 0.16, 0.10, 0.16]
let cursorRect = CGRect(x: 214, y: 172, width: 340, height: 486)
let cursor = rounded(dart, dartRadii, in: cursorRect)
// The notch (the dart's tail) where the path leaves the cursor, fitted like the outline.
let notch: CGPoint = {
    let pts = dart.map { CGPoint(x: $0.x * 100, y: $0.y * 100) }
    let raw = CGMutablePath()
    raw.move(to: CGPoint(x: (pts[3].x + pts[0].x) / 2, y: (pts[3].y + pts[0].y) / 2))
    for i in 0..<4 { raw.addArc(tangent1End: pts[i], tangent2End: pts[(i + 1) % 4], radius: dartRadii[i] * 100) }
    let box = raw.boundingBoxOfPath
    let s = min(cursorRect.width / box.width, cursorRect.height / box.height)
    return CGPoint(x: cursorRect.minX + (pts[2].x - box.minX) * s, y: cursorRect.minY + (pts[2].y - box.minY) * s)
}()
let trail = (notch, CGPoint(x: notch.x + 30, y: notch.y + 210), CGPoint(x: 590, y: 800), CGPoint(x: 812, y: 806))
func trailPoint(_ t: CGFloat) -> CGPoint {
    let (a, b, c, d) = trail, m = 1 - t
    return CGPoint(x: m * m * m * a.x + 3 * m * m * t * b.x + 3 * m * t * t * c.x + t * t * t * d.x,
                   y: m * m * m * a.y + 3 * m * m * t * b.y + 3 * m * t * t * c.y + t * t * t * d.y)
}

func draw(_ context: CGContext, size: CGFloat) {
    let s = size / 1024
    let space = CGColorSpace(name: CGColorSpace.sRGB)!
    func color(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat, _ a: CGFloat = 1) -> CGColor { CGColor(colorSpace: space, components: [r, g, b, a])! }
    func shadowed(blur: CGFloat, y: CGFloat, alpha: CGFloat, _ body: () -> Void) {
        context.saveGState()
        context.setShadow(offset: CGSize(width: 0, height: -y * s), blur: blur * s, color: color(0, 0, 0, alpha))
        context.beginTransparencyLayer(auxiliaryInfo: nil); body(); context.endTransparencyLayer()
        context.restoreGState()
    }
    context.translateBy(x: 0, y: size)
    context.scaleBy(x: s, y: -s)
    // Big Sur-era tile: an 824 pt continuous squircle with a soft drop shadow.
    let tile = CGPath(roundedRect: CGRect(x: 100, y: 100, width: 824, height: 824), cornerWidth: 185, cornerHeight: 185, transform: nil)
    context.saveGState()
    context.setShadow(offset: CGSize(width: 0, height: -10 * s), blur: 24 * s, color: color(0, 0, 0, 0.32))
    context.addPath(tile); context.setFillColor(color(0, 0, 0)); context.fillPath()
    context.restoreGState()
    context.saveGState()
    context.addPath(tile); context.clip()
    context.drawLinearGradient(CGGradient(colorsSpace: space, colors: [color(0.22, 0.23, 0.28), color(0.08, 0.08, 0.11)] as CFArray, locations: [0, 1])!, start: CGPoint(x: 512, y: 100), end: CGPoint(x: 512, y: 924), options: [])
    context.translateBy(x: 100, y: 100)
    context.scaleBy(x: 824 / 1024, y: 824 / 1024)
    let (a, b, c, d) = trail
    let path = CGMutablePath(); path.move(to: a); path.addCurve(to: d, control1: b, control2: c)
    let tube = path.copy(strokingWithWidth: 66, lineCap: .round, lineJoin: .round, miterLimit: 10)
    shadowed(blur: 30, y: 0, alpha: 0.6) {
        context.saveGState(); context.addPath(tube); context.clip()
        context.drawLinearGradient(CGGradient(colorsSpace: space, colors: [color(0.55, 0.36, 1), color(0.18, 0.71, 1), color(0.21, 0.89, 0.66)] as CFArray, locations: [0, 0.5, 1])!, start: a, end: d, options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
        context.restoreGState()
    }
    context.setFillColor(color(1, 1, 1, 0.92))
    for t in [0.42, 0.66, 0.9] as [CGFloat] { let p = trailPoint(t); context.fillEllipse(in: CGRect(x: p.x - 22, y: p.y - 22, width: 44, height: 44)) }
    shadowed(blur: 24, y: 14, alpha: 0.5) {
        context.saveGState(); context.addPath(cursor); context.clip()
        let box = cursor.boundingBox
        context.drawLinearGradient(CGGradient(colorsSpace: space, colors: [color(1, 1, 1), color(0.86, 0.88, 0.93)] as CFArray, locations: [0, 1])!, start: CGPoint(x: box.midX, y: box.minY), end: CGPoint(x: box.midX, y: box.maxY), options: [])
        context.restoreGState()
    }
    context.restoreGState()
    // Top sheen and a hairline edge.
    context.saveGState()
    context.addPath(tile); context.clip()
    context.drawLinearGradient(CGGradient(colorsSpace: space, colors: [color(1, 1, 1, 0.16), color(1, 1, 1, 0)] as CFArray, locations: [0, 1])!, start: CGPoint(x: 512, y: 100), end: CGPoint(x: 512, y: 420), options: [])
    context.restoreGState()
    context.addPath(tile); context.setStrokeColor(color(0, 0, 0, 0.12)); context.setLineWidth(2); context.strokePath()
}

for (pixels, name) in [(16, "icon_16x16"), (32, "icon_16x16@2x"), (32, "icon_32x32"), (64, "icon_32x32@2x"), (128, "icon_128x128"), (256, "icon_128x128@2x"), (256, "icon_256x256"), (512, "icon_256x256@2x"), (512, "icon_512x512"), (1024, "icon_512x512@2x")] {
    let context = CGContext(data: nil, width: pixels, height: pixels, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    context.interpolationQuality = .high
    draw(context, size: CGFloat(pixels))
    let bitmap = NSBitmapImageRep(cgImage: context.makeImage()!)
    try bitmap.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: "\(directory)/\(name).png"))
}
