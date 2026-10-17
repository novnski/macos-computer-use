import AppKit
import SwiftUI

/// A plain document window for cursor and notice scenes.
struct DemoDocument: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Trip to Lisbon").font(.system(size: 22, weight: .bold))
            Text("Flights land Friday at 9:40. Check the hotel late check-in, then book a table near the river for Saturday evening.")
                .font(.system(size: 13)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 10) {
                Toggle("Window seat", isOn: .constant(true)).toggleStyle(.checkbox)
                Toggle("Carry-on only", isOn: .constant(false)).toggleStyle(.checkbox)
            }
            HStack {
                Button("Compare Fares") {}.controlSize(.large)
                Button("Book Flight") {}.controlSize(.large).buttonStyle(.borderedProminent)
            }
            VStack(alignment: .leading, spacing: 8) {
                ForEach(["Hotel: Rua das Flores, 3 nights", "Dinner: Saturday 20:30", "Museum tickets: not booked"], id: \.self) { line in
                    HStack(spacing: 8) { Image(systemName: "circle").foregroundStyle(.tertiary); Text(line).font(.system(size: 13)) }
                }
            }
            Spacer()
        }
        .padding(.horizontal, 26)
        .padding(.top, 50)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Color(nsColor: .textBackgroundColor))
        .ignoresSafeArea()
    }
}

extension Scenes {
    static func trail(from a: CGPoint, to b: CGPoint, t: Double, count: Int, step: Double) -> [CGPoint] {
        let now = CursorPath.point(from: a, to: b, t: t)
        return (1...count).map { i in
            let p = CursorPath.point(from: a, to: b, t: max(0, t - Double(i) * step))
            return CGPoint(x: p.x - now.x, y: p.y - now.y)
        }
    }

    static func cursorScenes(_ design: String) -> SceneEntry {
        SceneEntry(id: design) { ctx in
            let size = CGSize(width: 820, height: 500)
            for a in ctx.appearances() {
                let window = Render.window(.init(size: CGSize(width: 560, height: 380), title: "Trip to Lisbon", titleVisible: false, transparentTitlebar: true), appearance: a.name, content: AnyView(DemoDocument()))
                let desk = Render.desktop(size: size, dark: a.dark, windows: [.init(window: window, origin: CGPoint(x: 130, y: 60))])
                let s = Sample.sessions
                let moving = CursorModel(color: s[0].color, label: s[0].client, activity: .moving, phase: 0, trail: trail(from: CGPoint(x: 0, y: 160), to: CGPoint(x: 120, y: 40), t: 0.62, count: design == "5C" ? 9 : 3, step: design == "5C" ? 0.05 : 0.06))
                let pressed = CursorModel(color: s[1].color, label: s[1].client, activity: .pressed, phase: 0.45)
                let thinking = CursorModel(color: s[2].color, label: s[2].client, activity: .thinking, phase: 0.3)
                let overlay = ZStack(alignment: .topLeading) {
                    AnyAgentCursor(design: design, model: moving).offset(x: 560, y: 160)
                    AnyAgentCursor(design: design, model: pressed).offset(x: 342, y: 242)
                    AnyAgentCursor(design: design, model: thinking).offset(x: 300, y: 362)
                }
                let image = Render.overlay(desktop: desk, size: size, appearance: a.name, content: AnyView(overlay))
                Render.writePNG(image, ctx.url("\(design)-sessions", a.label))
                Render.writePNG(Render.crop(image, CGRect(x: 250, y: 110, width: 440, height: 300)), ctx.url("\(design)-closeup", a.label))
            }
            guard ctx.generation == .liquidGlass else { return }
            // Contrast over five backgrounds.
            let swatches = Render.view(size: CGSize(width: 900, height: 150), appearance: .aqua, content: AnyView(CursorSwatches(design: design)))
            Render.writePNG(swatches, ctx.url("\(design)-backgrounds", "light"))
            // Travel → click → think.
            for reduce in [false, true] {
                var frames: [CGImage] = []
                var labels: [String] = []
                let count = reduce ? 4 : 16
                for i in 0..<count {
                    let t = Double(i) / Double(count - 1)
                    frames.append(Render.view(size: CGSize(width: 420, height: 250), appearance: .aqua, content: AnyView(CursorMotionFrame(design: design, t: t, reduceMotion: reduce))))
                    labels.append(String(format: "t = %.2f", t))
                }
                let suffix = reduce ? "-reduced" : ""
                Render.writeAPNG(frames.map { downscale($0, 0.5) }, fps: 12, ctx.url("\(design)\(suffix)", "motion", ext: "apng.png"))
                Render.writePNG(Render.strip(frames.map { downscale($0, 0.6) }, labels: labels, columns: reduce ? 4 : 8, background: NSColor(white: 0.95, alpha: 1)), ctx.url("\(design)\(suffix)", "strip"))
            }
        }
    }
}

struct CursorSwatches: View {
    let design: String
    var body: some View {
        HStack(spacing: 0) {
            ForEach(Array(backgrounds.enumerated()), id: \.offset) { index, background in
                ZStack(alignment: .topLeading) {
                    background
                    AnyAgentCursor(design: design, model: CursorModel(color: Sample.sessions[index % 3].color, label: Sample.sessions[index % 3].client, activity: index == 4 ? .thinking : .idle, phase: 0.3))
                        .offset(x: 50, y: 45)
                }
                .frame(width: 180, height: 150)
                .clipped()
                .environment(\.colorScheme, index == 3 ? .dark : .light)
            }
        }
    }
    var backgrounds: [AnyView] {
        [
            AnyView(Color.white),
            AnyView(Color(white: 0.85)),
            AnyView(LinearGradient(colors: [Color(red: 0.6, green: 0.75, blue: 1), Color(red: 1, green: 0.78, blue: 0.75)], startPoint: .top, endPoint: .bottom)),
            AnyView(Color(white: 0.11)),
            AnyView(LinearGradient(colors: [Color(red: 0.95, green: 0.35, blue: 0.2), Color(red: 1, green: 0.8, blue: 0.2), Color(red: 0.2, green: 0.6, blue: 0.3)], startPoint: .topLeading, endPoint: .bottomTrailing)),
        ]
    }
}

/// One frame of the motion study: the path (faint), the cursor travelling, pressing, then thinking.
struct CursorMotionFrame: View {
    let design: String
    let t: Double
    let reduceMotion: Bool
    var body: some View {
        let a = CGPoint(x: 70, y: 190), b = CGPoint(x: 300, y: 70)
        let travel = Ease.window(t, 0, 0.45)
        let position = reduceMotion ? (travel < 0.5 ? a : b) : CursorPath.point(from: a, to: b, t: travel)
        let activity: CursorActivity = t < 0.45 ? (t == 0 ? .idle : .moving) : t < 0.62 ? .pressed : .thinking
        let phase = activity == .pressed ? Ease.window(t, 0.45, 0.7) : Ease.window(t, 0.62, 1) * 2 - floor(Ease.window(t, 0.62, 1) * 2)
        let trail = (activity == .moving && !reduceMotion) ? Scenes.trail(from: a, to: b, t: travel, count: design == "5C" ? 9 : 3, step: design == "5C" ? 0.05 : 0.07) : []
        ZStack(alignment: .topLeading) {
            LinearGradient(colors: [Color(red: 0.93, green: 0.95, blue: 1.0), Color(red: 1.0, green: 0.95, blue: 0.94)], startPoint: .topLeading, endPoint: .bottomTrailing)
            Text("Book Flight").font(.system(size: 13, weight: .semibold)).foregroundStyle(.white)
                .padding(.horizontal, 14).padding(.vertical, 7)
                .background(Capsule().fill(Color.accentColor.opacity(activity == .pressed ? 0.75 : 1)))
                .position(x: b.x + 4, y: b.y + 2)
            Path { p in
                p.move(to: a)
                for i in 1...24 { p.addLine(to: CursorPath.point(from: a, to: b, t: Double(i) / 24)) }
            }
            .stroke(Color.secondary.opacity(0.25), style: StrokeStyle(lineWidth: 1, dash: [3, 3]))
            AnyAgentCursor(design: design, model: CursorModel(color: Sample.sessions[0].color, label: Sample.sessions[0].client, activity: activity, phase: phase, trail: trail, reduceMotion: reduceMotion))
                .offset(x: position.x, y: position.y)
        }
        .frame(width: 420, height: 250)
    }
}
