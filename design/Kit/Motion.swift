import AppKit
import SwiftUI

// Phase-driven motion. Every animated prototype view takes an explicit progress value so the
// renderer can draw exact frames; live code drives the same value from a TimelineView or a
// spring, and Reduce Motion replaces travel and bounce with short cross-fades.

enum Ease {
    static func clamp(_ t: Double) -> Double { min(1, max(0, t)) }
    /// 0→1 within [start, end] of a longer timeline.
    static func window(_ t: Double, _ start: Double, _ end: Double) -> Double { clamp((t - start) / max(0.0001, end - start)) }
    static func inOut(_ t: Double) -> Double { let t = clamp(t); return t < 0.5 ? 4 * t * t * t : 1 - pow(-2 * t + 2, 3) / 2 }
    static func out(_ t: Double) -> Double { 1 - pow(1 - clamp(t), 3) }
    static func `in`(_ t: Double) -> Double { pow(clamp(t), 3) }
    /// A critically-damped-ish spring with a small overshoot, like `.spring(duration: 0.5, bounce: 0.2)`.
    static func spring(_ t: Double, bounce: Double = 0.2) -> Double {
        let t = clamp(t)
        guard t < 1 else { return 1 }
        let omega = 10.0
        let zeta = 1 - bounce
        let decay = exp(-zeta * omega * t * 1.2)
        let osc = cos(omega * sqrt(max(0.01, 1 - zeta * zeta)) * t * 1.2)
        return 1 - decay * osc
    }
    static func mix(_ a: Double, _ b: Double, _ t: Double) -> Double { a + (b - a) * t }
    static func mix(_ a: CGPoint, _ b: CGPoint, _ t: Double) -> CGPoint { CGPoint(x: mix(a.x, b.x, t), y: mix(a.y, b.y, t)) }
}

private struct PrototypeReduceMotionKey: EnvironmentKey {
    static let defaultValue: Bool? = nil
}

extension EnvironmentValues {
    /// The renderer forces Reduce Motion on or off; live code leaves this nil and reads the system
    /// value (`accessibilityReduceMotion`).
    var prototypeReduceMotion: Bool? {
        get { self[PrototypeReduceMotionKey.self] }
        set { self[PrototypeReduceMotionKey.self] = newValue }
    }
}

/// Reads Reduce Motion from the renderer override or the system.
struct ReduceMotionReader<Content: View>: View {
    @Environment(\.accessibilityReduceMotion) private var system
    @Environment(\.prototypeReduceMotion) private var override
    let content: (Bool) -> Content
    var body: some View { content(override ?? system) }
}

/// Drives a phase-driven view live: a looping or one-shot 0→1 progress from the display clock.
struct LivePhase<Content: View>: View {
    let duration: Double
    var loops = true
    let content: (Double) -> Content
    @State private var start = Date()
    var body: some View {
        TimelineView(.animation) { context in
            let elapsed = context.date.timeIntervalSince(start) / duration
            content(loops ? elapsed.truncatingRemainder(dividingBy: 1) : min(1, elapsed))
        }
    }
}

/// A point along the agent cursor's travel: an eased cubic Bézier that bows to one side, like a
/// hand moving a mouse, with a little overshoot settling at the target.
enum CursorPath {
    static func point(from a: CGPoint, to b: CGPoint, t: Double, bow: Double = 0.18, overshoot: Double = 0.04) -> CGPoint {
        let dx = b.x - a.x, dy = b.y - a.y
        let normal = CGPoint(x: -dy * bow, y: dx * bow)
        let c1 = CGPoint(x: a.x + dx * 0.3 + normal.x, y: a.y + dy * 0.3 + normal.y)
        let c2 = CGPoint(x: a.x + dx * 0.8 + normal.x * 0.5, y: a.y + dy * 0.8 + normal.y * 0.5)
        let e = Ease.inOut(t)
        // Overshoot: run slightly past the target, then settle back (bounded by `overshoot`).
        let over = e + overshoot * sin(Double.pi * Ease.window(t, 0.7, 1.0)) * (t > 0.7 ? 1 : 0)
        let u = min(1 + overshoot, over)
        let mt = 1 - u
        let x = mt * mt * mt * a.x + 3 * mt * mt * u * c1.x + 3 * mt * u * u * c2.x + u * u * u * b.x
        let y = mt * mt * mt * a.y + 3 * mt * mt * u * c1.y + 3 * mt * u * u * c2.y + u * u * u * b.y
        return CGPoint(x: x, y: y)
    }
}
