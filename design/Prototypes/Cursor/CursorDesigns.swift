import AppKit
import SwiftUI

// 5A/5B/5C agent cursors. Each session's cursor lives in its own click-through panel above only
// its target window (native/AgentCursors.swift); these views replace CursorDrawing. Every state
// is a pure function of a phase so motion can be rendered frame by frame and driven live by a
// TimelineView. Reduce Motion: the cursor jumps, there is no trail, ripple or orbit, and thinking
// is a still ring.
//
// Performance: in the product every looping state (comet, sweep, typing dots, ripple) becomes a
// Core Animation layer animation, as AgentCursors already does for its thinking motion, so the
// render server animates it with no main-thread work per frame. Animations are added when a state
// starts and removed when the cursor hides, is covered or idles (30 s); travel is one keyframe
// animation per move, set after the action's reply, never before it.

enum CursorActivity: Equatable { case idle, moving, pressed, thinking }

struct CursorModel {
    var color: Color
    var label: String?
    var activity: CursorActivity = .idle
    /// Loop phase for thinking and ripples (0…1).
    var phase: Double = 0
    var scale: CGFloat = 1
    /// Recent positions relative to the hotspot, newest first, for trails and ghosts.
    var trail: [CGPoint] = []
    var reduceMotion = false
}

// MARK: 5A · Classic arrow with a flag

/// The Mac's own arrow proportions in the session colour with a white rim, and a flag-shaped
/// name label tucked under the tail. Thinking: a comet orbiting the tip. Click: the arrow dips and
/// a ring ripples out.
struct Cursor5A: View {
    let model: CursorModel
    var body: some View {
        let s = 22 * model.scale
        ZStack(alignment: .topLeading) {
            if model.activity == .thinking {
                if model.reduceMotion {
                    Circle().strokeBorder(model.color.opacity(0.55), lineWidth: 2).frame(width: s * 1.1, height: s * 1.1).offset(x: -s * 0.55, y: -s * 0.55)
                } else {
                    Comet(color: model.color, phase: model.phase, radius: s * 0.5).offset(x: -s * 0.5, y: -s * 0.5)
                }
            }
            if model.activity == .pressed && !model.reduceMotion {
                Ripple(color: model.color, phase: model.phase, size: s * 1.8).offset(x: -s * 0.9, y: -s * 0.9)
            }
            ForEach(Array(model.trail.prefix(3).enumerated()), id: \.offset) { index, point in
                arrow(s).opacity(0.18 - Double(index) * 0.05).offset(x: point.x, y: point.y)
            }
            arrow(s).scaleEffect(model.activity == .pressed ? 0.88 : 1, anchor: .topLeading)
            if let label = model.label {
                Text(label)
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(Color.readable(on: model.color))
                    .padding(.horizontal, 7).frame(height: 19)
                    .background(UnevenRoundedRectangle(topLeadingRadius: 2, bottomLeadingRadius: 9.5, bottomTrailingRadius: 9.5, topTrailingRadius: 9.5).fill(model.color))
                    .overlay(UnevenRoundedRectangle(topLeadingRadius: 2, bottomLeadingRadius: 9.5, bottomTrailingRadius: 9.5, topTrailingRadius: 9.5).strokeBorder(.white, lineWidth: 1.2))
                    .shadow(color: .black.opacity(0.22), radius: 2, y: 1)
                    .fixedSize()
                    .offset(x: s * 0.5, y: s * 0.86)
            }
        }
        .frame(width: s, height: s, alignment: .topLeading)
    }

    func arrow(_ s: CGFloat) -> some View {
        PolygonShape(polygon: PointerArt.classic)
            .fill(model.color)
            .overlay(PolygonShape(polygon: PointerArt.classic).stroke(.white, style: StrokeStyle(lineWidth: 2, lineJoin: .round)))
            .overlay(PolygonShape(polygon: PointerArt.classic).stroke(.black.opacity(0.35), style: StrokeStyle(lineWidth: 0.6, lineJoin: .round)).padding(-1.1))
            .frame(width: s * 0.64, height: s)
            .shadow(color: .black.opacity(0.3), radius: 3, y: 2)
    }
}

/// A dot running around the tip with a fading tail.
struct Comet: View {
    let color: Color
    let phase: Double
    let radius: CGFloat
    var body: some View {
        ZStack {
            Circle().trim(from: 0.04, to: 0.16).stroke(color.opacity(0.25), style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
            Circle().trim(from: 0.12, to: 0.24).stroke(color.opacity(0.55), style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
            Circle().fill(color).frame(width: 6, height: 6).overlay(Circle().strokeBorder(.white, lineWidth: 1)).offset(x: radius).rotationEffect(.degrees(95))
        }
        .frame(width: radius * 2, height: radius * 2)
        .rotationEffect(.degrees(phase * 360 - 120))
    }
}

struct Ripple: View {
    let color: Color
    let phase: Double
    let size: CGFloat
    var body: some View {
        let p = Ease.out(phase)
        Circle().strokeBorder(color.opacity(0.8 * (1 - p)), lineWidth: 2.2)
            .frame(width: size * (0.3 + 0.7 * p), height: size * (0.3 + 0.7 * p))
            .frame(width: size, height: size)
    }
}

// MARK: 5B · Glass dart

/// A Liquid Glass dart tinted with the session colour and a glass capsule name label. Thinking:
/// a highlight sweeps across the glass and the label breathes three dots. Moving: two ghosts.
/// macOS 14/15: the same dart filled with a solid gradient and a material label.
struct Cursor5B: View {
    let model: CursorModel
    @Environment(\.designGeneration) private var generation
    var body: some View {
        let s = 24 * model.scale
        ZStack(alignment: .topLeading) {
            if model.activity == .pressed && !model.reduceMotion {
                Ripple(color: .white, phase: model.phase, size: s * 2).offset(x: -s, y: -s)
                Ripple(color: model.color, phase: max(0, model.phase - 0.15), size: s * 1.6).offset(x: -s * 0.8, y: -s * 0.8)
            }
            ForEach(Array(model.trail.prefix(2).enumerated()), id: \.offset) { index, point in
                dart(s).opacity(index == 0 ? 0.3 : 0.14).offset(x: point.x, y: point.y)
            }
            dart(s).scaleEffect(model.activity == .pressed ? 0.86 : 1, anchor: .topLeading)
            if let label = model.label {
                HStack(spacing: 5) {
                    Circle().fill(model.color).frame(width: 7, height: 7)
                    Text(label).font(.system(size: 11, weight: .semibold))
                    if model.activity == .thinking { TypingDots(phase: model.reduceMotion ? 0.5 : model.phase, color: .primary) }
                }
                .padding(.horizontal, 8).frame(height: 21)
                .glassSurface(Capsule(), weight: .regular, legacyMaterial: .regularMaterial)
                .fixedSize()
                .offset(x: s * 0.62, y: s * 0.8)
            }
        }
        .frame(width: s, height: s, alignment: .topLeading)
    }

    @ViewBuilder func dart(_ s: CGFloat) -> some View {
        let shape = PolygonShape(polygon: PointerArt.dart)
        ZStack {
            if generation == .liquidGlass {
                shape.fill(LinearGradient(colors: [model.color.blend(with: .white, by: 0.35).opacity(0.92), model.color.opacity(0.88)], startPoint: .topLeading, endPoint: .bottomTrailing))
                if model.activity == .thinking && !model.reduceMotion {
                    // The specular sweep.
                    shape.fill(LinearGradient(stops: [.init(color: .clear, location: max(0, model.phase - 0.25)), .init(color: .white.opacity(0.75), location: model.phase), .init(color: .clear, location: min(1, model.phase + 0.25))], startPoint: .topLeading, endPoint: .bottomTrailing))
                }
                shape.stroke(LinearGradient(colors: [.white, .white.opacity(0.5), .white.opacity(0.9)], startPoint: .topLeading, endPoint: .bottomTrailing), style: StrokeStyle(lineWidth: 2.2, lineJoin: .round))
                shape.inset(2.5).stroke(.white.opacity(0.45), style: StrokeStyle(lineWidth: 1, lineJoin: .round))
            } else {
                shape.fill(LinearGradient(colors: [model.color.blend(with: .white, by: 0.15), model.color.blend(with: .black, by: 0.12)], startPoint: .top, endPoint: .bottom))
                shape.stroke(.white, style: StrokeStyle(lineWidth: 2, lineJoin: .round))
            }
        }
        .frame(width: s * 0.72, height: s)
        .shadow(color: model.color.opacity(0.45), radius: 5, y: 2)
        .shadow(color: .black.opacity(0.25), radius: 2, y: 1)
    }
}

extension PolygonShape {
    func inset(_ amount: CGFloat) -> some Shape { InsetPolygon(polygon: polygon, amount: amount) }
}

struct InsetPolygon: Shape {
    let polygon: RoundedPolygon
    let amount: CGFloat
    func path(in rect: CGRect) -> Path {
        let inner = rect.insetBy(dx: amount, dy: amount * 1.3).offsetBy(dx: amount * 0.35, dy: amount * 0.2)
        return Path(polygon.path(in: inner))
    }
}

struct TypingDots: View {
    let phase: Double
    let color: Color
    var body: some View {
        HStack(spacing: 2.5) {
            ForEach(0..<3, id: \.self) { index in
                let wave = (sin((phase - Double(index) * 0.18) * 2 * .pi) + 1) / 2
                Circle().fill(color.opacity(0.35 + 0.55 * wave)).frame(width: 4, height: 4).offset(y: -1.5 * wave)
            }
        }
    }
}

// MARK: 5C · Name tag

/// A compact, wide dart with the name tag hanging from its tail (multiplayer style): the most
/// legible when several sessions share a screen. Thinking: three dots in the tag. Moving: the path
/// drawn as fading dots behind it.
struct Cursor5C: View {
    let model: CursorModel
    var body: some View {
        let s = 18 * model.scale
        ZStack(alignment: .topLeading) {
            ForEach(Array(model.trail.enumerated()), id: \.offset) { index, point in
                Circle().fill(model.color.opacity(max(0, 0.7 - Double(index) * 0.07))).frame(width: 4.5, height: 4.5).offset(x: point.x - 2, y: point.y - 2)
            }
            if model.activity == .pressed && !model.reduceMotion {
                Ripple(color: model.color, phase: model.phase, size: s * 2.2).offset(x: -s * 1.1, y: -s * 1.1)
            }
            if model.activity == .thinking && model.reduceMotion {
                Circle().strokeBorder(model.color.opacity(0.5), lineWidth: 2).frame(width: s * 1.2, height: s * 1.2).offset(x: -s * 0.6, y: -s * 0.6)
            }
            PolygonShape(polygon: PointerArt.pin)
                .fill(model.color)
                .overlay(PolygonShape(polygon: PointerArt.pin).stroke(.white, style: StrokeStyle(lineWidth: 1.8, lineJoin: .round)))
                .frame(width: s * 0.86, height: s)
                .shadow(color: .black.opacity(0.28), radius: 2, y: 1)
                .scaleEffect(model.activity == .pressed ? 0.86 : 1, anchor: .topLeading)
            if let label = model.label {
                HStack(spacing: 5) {
                    Text(label).font(.system(size: 11.5, weight: .semibold))
                    if model.activity == .thinking { TypingDots(phase: model.reduceMotion ? 0.5 : model.phase, color: Color.readable(on: model.color)) }
                }
                .foregroundStyle(Color.readable(on: model.color))
                .padding(.horizontal, 8).frame(height: 22)
                .background(UnevenRoundedRectangle(topLeadingRadius: 3, bottomLeadingRadius: 7, bottomTrailingRadius: 7, topTrailingRadius: 7).fill(model.color))
                .shadow(color: .black.opacity(0.22), radius: 3, y: 1.5)
                .fixedSize()
                .offset(x: s * 0.7, y: s * 0.86)
            }
        }
        .frame(width: s, height: s, alignment: .topLeading)
    }
}

/// One of the three designs by id, for previews.
struct AnyAgentCursor: View {
    let design: String
    let model: CursorModel
    var body: some View {
        switch design {
        case "5A": Cursor5A(model: model)
        case "5B": Cursor5B(model: model)
        default: Cursor5C(model: model)
        }
    }
}
