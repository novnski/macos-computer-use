import AppKit

/// Vector art shared by the agent cursor, the menu-bar icon and the app icon fallback. The geometry
/// is original to this project (design/Kit/AppArt.swift); it replaces the recovered cursor path that
/// docs/REVERSE-ENGINEERING.md records.
struct RoundedPolygon {
    var points: [CGPoint]
    var radii: [CGFloat]

    /// The rounded outline fitted into `rect` by its real bounds, keeping aspect ratio, anchored at
    /// the top-left (the hotspot side) or centred. Coordinates are y-down.
    func path(in rect: CGRect, anchorTopLeft: Bool = true) -> CGPath {
        let unit = rawPath(scale: 100)
        let box = unit.boundingBoxOfPath
        let s = min(rect.width / box.width, rect.height / box.height)
        let ox = anchorTopLeft ? rect.minX : rect.midX - box.width * s / 2
        let oy = anchorTopLeft ? rect.minY : rect.midY - box.height * s / 2
        var transform = CGAffineTransform(translationX: ox, y: oy).scaledBy(x: s, y: s).translatedBy(x: -box.minX, y: -box.minY)
        return unit.copy(using: &transform) ?? unit
    }

    /// Where a unit point lands once the outline is fitted into `rect`.
    func point(_ unitPoint: CGPoint, in rect: CGRect, anchorTopLeft: Bool = true) -> CGPoint {
        let box = rawPath(scale: 100).boundingBoxOfPath
        let s = min(rect.width / box.width, rect.height / box.height)
        let ox = anchorTopLeft ? rect.minX : rect.midX - box.width * s / 2
        let oy = anchorTopLeft ? rect.minY : rect.midY - box.height * s / 2
        return CGPoint(x: ox + (unitPoint.x * 100 - box.minX) * s, y: oy + (unitPoint.y * 100 - box.minY) * s)
    }

    private func rawPath(scale: CGFloat) -> CGPath {
        let pts = points.map { CGPoint(x: $0.x * scale, y: $0.y * scale) }
        let path = CGMutablePath()
        let n = pts.count
        path.move(to: CGPoint(x: (pts[n - 1].x + pts[0].x) / 2, y: (pts[n - 1].y + pts[0].y) / 2))
        for i in 0..<n { path.addArc(tangent1End: pts[i], tangent2End: pts[(i + 1) % n], radius: radii[i] * scale) }
        path.closeSubpath()
        return path
    }

    /// Unit points rotated by `degrees` (y-down; negative turns counter-clockwise).
    static func rotated(_ points: [CGPoint], degrees: Double) -> [CGPoint] {
        let a = degrees * .pi / 180
        return points.map { CGPoint(x: $0.x * cos(a) - $0.y * sin(a), y: $0.x * sin(a) + $0.y * cos(a)) }
    }
}

enum PointerArt {
    /// The agent dart: a symmetric arrowhead with a soft notch, tilted so its left edge is close to
    /// vertical like the system arrow.
    static let dart = RoundedPolygon(
        points: RoundedPolygon.rotated([CGPoint(x: 0, y: -1), CGPoint(x: 0.72, y: 0.84), CGPoint(x: 0, y: 0.42), CGPoint(x: -0.72, y: 0.84)], degrees: -22.5),
        radii: [0.10, 0.16, 0.10, 0.16])
}

/// The session colours, distinct on light and dark content with a white rim.
enum InterfacePalette {
    static func readableText(on color: NSColor) -> NSColor {
        guard let rgb = color.usingColorSpace(.sRGB) else { return .white }
        let luminance = 0.2126 * rgb.redComponent + 0.7152 * rgb.greenComponent + 0.0722 * rgb.blueComponent
        return luminance > 0.62 ? .black : .white
    }
}
