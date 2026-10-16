import AppKit
import SwiftUI

// Vector art shared by the icon, menu-bar glyphs and agent cursors. All geometry here is original
// to this project (it replaces the recovered cursor path noted in docs/REVERSE-ENGINEERING.md).

/// A polygon with a corner radius per vertex, in unit coordinates.
struct RoundedPolygon {
    var points: [CGPoint]
    var radii: [CGFloat]

    /// The rounded outline fitted into `rect` by its real (rounded) bounds, keeping aspect ratio,
    /// anchored at the top-left (the hotspot side) or centred.
    func path(in rect: CGRect, anchorTopLeft: Bool = true) -> CGPath {
        let unit = rawPath(scale: 100)
        let box = unit.boundingBoxOfPath
        let s = min(rect.width / box.width, rect.height / box.height)
        let ox = anchorTopLeft ? rect.minX : rect.midX - box.width * s / 2
        let oy = anchorTopLeft ? rect.minY : rect.midY - box.height * s / 2
        var transform = CGAffineTransform(translationX: ox, y: oy).scaledBy(x: s, y: s).translatedBy(x: -box.minX, y: -box.minY)
        return unit.copy(using: &transform) ?? unit
    }

    /// Where a unit-space point lands once the outline is fitted into `rect`.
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

    /// Unit points rotated by `degrees` (screen coordinates, y down; negative turns counter-clockwise).
    static func rotated(_ points: [CGPoint], degrees: Double) -> [CGPoint] {
        let a = degrees * .pi / 180
        return points.map { CGPoint(x: $0.x * cos(a) - $0.y * sin(a), y: $0.x * sin(a) + $0.y * cos(a)) }
    }
}

enum PointerArt {
    /// The agent "dart": a symmetric arrowhead with a soft notch, tilted so its left edge is close to
    /// vertical like the system arrow.
    static let dart = RoundedPolygon(
        points: RoundedPolygon.rotated([CGPoint(x: 0, y: -1), CGPoint(x: 0.72, y: 0.84), CGPoint(x: 0, y: 0.42), CGPoint(x: -0.72, y: 0.84)], degrees: -22.5),
        radii: [0.10, 0.16, 0.10, 0.16])
    /// The classic macOS-proportioned arrow with a tail.
    static let classic = RoundedPolygon(
        points: [CGPoint(x: 0, y: 0), CGPoint(x: 0, y: 16.2), CGPoint(x: 3.9, y: 12.6), CGPoint(x: 6.5, y: 18.6), CGPoint(x: 9.2, y: 17.4), CGPoint(x: 6.7, y: 11.6), CGPoint(x: 11.8, y: 11.6)],
        radii: [0.7, 0.6, 0.3, 0.8, 0.8, 0.3, 0.7])
    /// A compact, wide dart for name-flag cursors.
    static let pin = RoundedPolygon(
        points: RoundedPolygon.rotated([CGPoint(x: 0, y: -1), CGPoint(x: 0.86, y: 0.72), CGPoint(x: 0, y: 0.30), CGPoint(x: -0.86, y: 0.72)], degrees: -24),
        radii: [0.12, 0.18, 0.12, 0.18])
}

struct PolygonShape: Shape {
    let polygon: RoundedPolygon
    var centered = false
    func path(in rect: CGRect) -> Path { Path(polygon.path(in: rect, anchorTopLeft: !centered)) }
}

extension CGPath {
    /// SVG path data for icon layers.
    var svgPathData: String {
        var parts: [String] = []
        func f(_ v: CGFloat) -> String { String(format: "%.2f", v) }
        applyWithBlock { element in
            let p = element.pointee.points
            switch element.pointee.type {
            case .moveToPoint: parts.append("M\(f(p[0].x)) \(f(p[0].y))")
            case .addLineToPoint: parts.append("L\(f(p[0].x)) \(f(p[0].y))")
            case .addQuadCurveToPoint: parts.append("Q\(f(p[0].x)) \(f(p[0].y)) \(f(p[1].x)) \(f(p[1].y))")
            case .addCurveToPoint: parts.append("C\(f(p[0].x)) \(f(p[0].y)) \(f(p[1].x)) \(f(p[1].y)) \(f(p[2].x)) \(f(p[2].y))")
            case .closeSubpath: parts.append("Z")
            @unknown default: break
            }
        }
        return parts.joined(separator: " ")
    }
}
