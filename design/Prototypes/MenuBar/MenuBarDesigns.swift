import AppKit
import QuartzCore
import SwiftUI

// 4A/4B/4C menu-bar icons: idle, active and paused. Glyphs are template images (monochrome, they
// follow the menu bar's appearance and the macOS 26 tinted menu bar). What the icon opens is
// section 6 (MenuPanels.swift).
//
// Performance: the static glyph is a template NSImage rendered once per state. The active motion is
// a CALayer added to the status-item button with a repeating CABasicAnimation, so the render server
// animates it with no main-thread work per frame. It is added when the state becomes active and
// removed on idle, pause, Reduce Motion or when the item is hidden (StatusItemMotion below).

// MARK: 4A · Dart

/// The dart; active fills it and a dot orbits the tip (the cursor's thinking motion at menu-bar
/// scale); paused outlines it with pause bars.
struct Glyph4A: View {
    let state: MenuBarState
    var phase: Double = 0.2
    var size: CGFloat = 16
    var body: some View {
        ZStack(alignment: .topLeading) {
            let dart = PolygonShape(polygon: PointerArt.dart)
            Group {
                if state == .active {
                    dart.fill(.primary)
                } else {
                    dart.stroke(.primary, style: StrokeStyle(lineWidth: size * 0.085, lineJoin: .round))
                }
            }
            .frame(width: size * 0.62, height: size * 0.86)
            .offset(x: size * 0.22, y: size * 0.12)
            if state == .active {
                let angle = (phase * 2 - 0.75) * Double.pi
                Circle().fill(.primary)
                    .frame(width: size * 0.2, height: size * 0.2)
                    .offset(x: size * 0.22 + cos(angle) * size * 0.3 - size * 0.1, y: size * 0.14 + sin(angle) * size * 0.3 - size * 0.1)
            }
            if state == .paused {
                HStack(spacing: size * 0.07) {
                    Capsule().frame(width: size * 0.11, height: size * 0.36)
                    Capsule().frame(width: size * 0.11, height: size * 0.36)
                }
                .foregroundStyle(.primary)
                .offset(x: size * 0.70, y: size * 0.62)
            }
        }
        .frame(width: size * 1.05, height: size, alignment: .topLeading)
    }
}

// MARK: 4B · Disc

/// A disc with the dart knocked out; active pulses a ring outward; paused swaps in pause bars.
struct Glyph4B: View {
    let state: MenuBarState
    var phase: Double = 0.35
    var size: CGFloat = 16
    var body: some View {
        ZStack {
            if state == .active {
                Circle().stroke(.primary.opacity(0.5 * (1 - phase)), lineWidth: size * 0.07)
                    .frame(width: size * (0.82 + 0.36 * phase), height: size * (0.82 + 0.36 * phase))
                KnockoutDisc().fill(.primary, style: FillStyle(eoFill: true))
                    .frame(width: size * 0.82, height: size * 0.82)
            } else {
                Circle().stroke(.primary, lineWidth: size * 0.08).frame(width: size * 0.78, height: size * 0.78)
                if state == .paused {
                    HStack(spacing: size * 0.08) {
                        Capsule().frame(width: size * 0.1, height: size * 0.34)
                        Capsule().frame(width: size * 0.1, height: size * 0.34)
                    }
                    .foregroundStyle(.primary)
                } else {
                    PolygonShape(polygon: PointerArt.dart, centered: true).fill(.primary)
                        .frame(width: size * 0.32, height: size * 0.44).offset(x: size * 0.02)
                }
            }
        }
        .frame(width: size * 1.2, height: size)
    }
}

/// A disc with the dart cut out (even-odd), so the glyph stays a single template shape.
struct KnockoutDisc: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path(ellipseIn: rect)
        let dart = CGRect(x: rect.midX - rect.width * 0.20, y: rect.midY - rect.height * 0.29, width: rect.width * 0.44, height: rect.height * 0.58)
        path.addPath(Path(PointerArt.dart.path(in: dart, anchorTopLeft: false)))
        return path
    }
}

// MARK: 4C · Dart and count

/// The dart with the number of working agents beside it; nothing in the menu bar while idle
/// (Settings can keep it shown); paused outlines the dart and says so.
struct Glyph4C: View {
    let state: MenuBarState
    var count = 2
    var size: CGFloat = 16
    var body: some View {
        HStack(spacing: size * 0.18) {
            PolygonShape(polygon: PointerArt.dart)
                .fill(state == .active ? AnyShapeStyle(Color.primary) : AnyShapeStyle(Color.primary.opacity(0.0)))
                .overlay(PolygonShape(polygon: PointerArt.dart).stroke(.primary.opacity(state == .idle ? 0.35 : state == .paused ? 1 : 0), style: StrokeStyle(lineWidth: size * 0.08, lineJoin: .round, dash: state == .idle ? [size * 0.15, size * 0.1] : [])))
                .frame(width: size * 0.62, height: size * 0.86)
            if state == .active {
                Text("\(count)").font(.system(size: size * 0.82, weight: .semibold, design: .rounded)).monospacedDigit()
            }
            if state == .paused {
                Text("Paused").font(.system(size: size * 0.72, weight: .semibold))
            }
        }
        .foregroundStyle(.primary)
        .frame(height: size)
    }
}

// MARK: Product motion

/// The active motion as a render-server animation on the status-item button (4A's orbiting dot;
/// 4B's pulse uses the same pattern on a ring layer). No timer, no image redraw per frame.
@MainActor final class StatusItemMotion {
    private let dot = CALayer()

    func update(button: NSStatusBarButton, active: Bool, reduceMotion: Bool) {
        guard active, !reduceMotion, let host = button.layer else {
            dot.removeAllAnimations()
            dot.removeFromSuperlayer()
            return
        }
        guard dot.superlayer == nil else { return }
        dot.bounds = CGRect(x: 0, y: 0, width: 3.2, height: 3.2)
        dot.cornerRadius = 1.6
        dot.backgroundColor = NSColor.labelColor.cgColor
        let center = CGPoint(x: host.bounds.midX - 3, y: host.bounds.midY + 4)
        let orbit = CAKeyframeAnimation(keyPath: "position")
        orbit.path = CGPath(ellipseIn: CGRect(x: center.x - 4.8, y: center.y - 4.8, width: 9.6, height: 9.6), transform: nil)
        orbit.duration = 1.6
        orbit.repeatCount = .infinity
        orbit.calculationMode = .paced
        host.addSublayer(dot)
        dot.add(orbit, forKey: "orbit")
    }
}
