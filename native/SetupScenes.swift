import AppKit
import SwiftUI

// Design 2C for the setup window (docs/features/interface.md): a step sidebar and, above each page,
// a small looping scene that shows what the permission enables. Setup's logic, texts and buttons are
// unchanged (Permissions.swift). The scene's clock runs only while the window is visible and not
// occluded, and holds its last frame under Reduce Motion.

final class SetupSceneModel: ObservableObject {
    enum Kind { case accessibility, screen, browser, ready }
    enum StepState { case pending, current, done, skipped }
    @Published var kind: Kind = .accessibility
    @Published var running = false
    @Published var steps: [StepState] = [.current, .pending, .pending, .pending]

    /// AppKit hosts for Permissions.swift, which stays free of SwiftUI.
    func makeSidebar() -> NSView { NSHostingView(rootView: SetupSidebar(model: self)) }
    func makeScene() -> NSView { NSHostingView(rootView: SetupScene(model: self)) }
}

struct SetupSidebar: View {
    @ObservedObject var model: SetupSceneModel
    private let titles = ["Accessibility", "Screen Recording", "Browser", "Ready"]
    private let details = ["Required", "Required", "Optional", ""]
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 10) {
                Image(nsImage: NSWorkspace.shared.icon(forFile: Bundle.main.bundlePath)).resizable().interpolation(.high).frame(width: 34, height: 34)
                VStack(alignment: .leading, spacing: 0) {
                    Text("macOS Computer Use").font(.system(size: 13, weight: .semibold))
                    Text("Setup").font(.system(size: 11.5)).foregroundStyle(.secondary)
                }
            }
            .padding(.horizontal, 10).padding(.bottom, 14)
            ForEach(0..<4, id: \.self) { index in step(index) }
            Spacer()
        }
        .padding(.horizontal, 10)
        .padding(.top, 44)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .glassSurface(RoundedRectangle(cornerRadius: 18, style: .continuous), legacyMaterial: .regularMaterial)
        .padding(8)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Setup steps")
    }
    private func step(_ index: Int) -> some View {
        let state = model.steps[index]
        let tint: Color = state == .done ? .green : state == .current ? .accentColor : Color.primary.opacity(0.10)
        return HStack(spacing: 10) {
            ZStack {
                Circle().fill(tint).frame(width: 22, height: 22)
                if state == .done {
                    Image(systemName: "checkmark").font(.system(size: 10, weight: .bold)).foregroundStyle(.white)
                } else {
                    Text("\(index + 1)").font(.system(size: 11, weight: .bold, design: .rounded)).foregroundStyle(state == .current ? .white : .secondary)
                }
            }
            VStack(alignment: .leading, spacing: 0) {
                Text(titles[index]).font(.system(size: 13, weight: state == .current ? .semibold : .regular))
                let detail = state == .done ? "On" : state == .skipped ? "Skipped" : details[index]
                if !detail.isEmpty { Text(detail).font(.system(size: 11)).foregroundStyle(.secondary) }
            }
            Spacer()
        }
        .padding(.horizontal, 8).padding(.vertical, 6)
        .background(RoundedRectangle(cornerRadius: DesignGeneration.current == .liquidGlass ? 10 : 6, style: .continuous).fill(state == .current ? Color.primary.opacity(0.08) : .clear))
    }
}

struct SetupScene: View {
    @ObservedObject var model: SetupSceneModel
    var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 30, paused: !model.running)) { context in
            let t = model.running ? (context.date.timeIntervalSinceReferenceDate / 4).truncatingRemainder(dividingBy: 1) : 0.95
            Group {
                switch model.kind {
                case .accessibility: AccessibilityScene(t: t)
                case .screen: ScreenRecordingScene(t: t)
                case .browser: BrowserScene(t: t)
                case .ready: ReadyScene()
                }
            }
        }
        .frame(height: 176)
        .frame(maxWidth: .infinity)
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5))
        .accessibilityHidden(true)
    }
}

private enum SceneEase {
    static func window(_ t: Double, _ a: Double, _ b: Double) -> Double { min(1, max(0, (t - a) / (b - a))) }
    static func inOut(_ t: Double) -> Double { t < 0.5 ? 4 * t * t * t : 1 - pow(-2 * t + 2, 3) / 2 }
    /// The agent cursor's eased, slightly bowed path.
    static func path(_ a: CGPoint, _ b: CGPoint, _ t: Double) -> CGPoint {
        let e = inOut(t), dx = b.x - a.x, dy = b.y - a.y
        let bow = sin(.pi * e) * 0.16
        return CGPoint(x: a.x + dx * e - dy * bow, y: a.y + dy * e + dx * bow)
    }
}

private struct SceneBackdrop: View {
    let tint: Color
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        ZStack {
            LinearGradient(colors: [tint.opacity(scheme == .dark ? 0.35 : 0.22), tint.opacity(scheme == .dark ? 0.12 : 0.06)], startPoint: .topLeading, endPoint: .bottomTrailing)
            Glow(color: tint.opacity(0.35), diameter: 340).offset(x: 160, y: -50)
        }
    }
}

private struct MiniWindow<Content: View>: View {
    var title = ""
    var dim = 0.0
    @ViewBuilder var content: Content
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 5) {
                ForEach([Color(red: 1, green: 0.37, blue: 0.34), Color(red: 1, green: 0.74, blue: 0.18), Color(red: 0.16, green: 0.78, blue: 0.25)], id: \.self) { c in
                    Circle().fill(c).frame(width: 7, height: 7)
                }
                Text(title).font(.system(size: 9, weight: .semibold)).foregroundStyle(.secondary).padding(.leading, 6)
            }
            .padding(.horizontal, 9).frame(height: 20)
            content
        }
        .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(scheme == .dark ? Color(white: 0.17) : .white))
        .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(Color.primary.opacity(0.10), lineWidth: 0.5))
        .shadow(color: .black.opacity(0.18), radius: 10, y: 5)
        .saturation(1 - dim)
        .opacity(1 - dim * 0.55)
    }
}

private struct Caption: View {
    let items: [String]
    var body: some View {
        HStack(spacing: 6) {
            ForEach(items, id: \.self) { item in
                Text(item).font(.system(size: 9.5, weight: .medium)).padding(.horizontal, 7).padding(.vertical, 3)
                    .glassSurface(Capsule(), weight: .clear, legacyMaterial: .thinMaterial)
            }
        }
    }
}

private let agentColor = Color(red: 0.96, green: 0.45, blue: 0.40)

private struct AccessibilityScene: View {
    let t: Double
    var body: some View {
        GeometryReader { geometry in
            let w = geometry.size.width
            let window = CGRect(x: (w - 330) / 2, y: 18, width: 330, height: 132)
            let bold = CGPoint(x: window.minX + 32, y: window.minY + 40)
            let field = CGPoint(x: window.minX + 120, y: window.minY + 82)
            let start = CGPoint(x: w - 30, y: 168)
            let position = t < 0.42 ? SceneEase.path(start, bold, SceneEase.window(t, 0, 0.3)) : SceneEase.path(bold, field, SceneEase.window(t, 0.42, 0.56))
            let typed = Int(Double("Quarterly notes".count) * SceneEase.window(t, 0.58, 0.88))
            ZStack(alignment: .topLeading) {
                SceneBackdrop(tint: .blue)
                MiniWindow(title: "TextEdit") {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(spacing: 6) {
                            ForEach(["B", "I", "U"], id: \.self) { key in
                                Text(key).font(.system(size: 11, weight: key == "B" ? .bold : .regular, design: .serif)).frame(width: 26, height: 20)
                                    .background(RoundedRectangle(cornerRadius: 5).fill(key == "B" && t > 0.30 ? Color.accentColor.opacity(0.25) : Color.primary.opacity(0.06)))
                            }
                            Spacer()
                        }
                        HStack(spacing: 0) {
                            Text(String("Quarterly notes".prefix(typed))).font(.system(size: 12, weight: t > 0.30 ? .bold : .regular))
                            Rectangle().fill(Color.accentColor).frame(width: 1.5, height: 14).opacity(t > 0.56 ? 1 : 0)
                            Spacer()
                        }
                        .padding(.horizontal, 8).frame(height: 28)
                        .background(RoundedRectangle(cornerRadius: 6).strokeBorder(t > 0.56 ? Color.accentColor : Color.primary.opacity(0.15), lineWidth: t > 0.56 ? 2 : 0.5))
                    }
                    .padding(12)
                }
                .frame(width: window.width, height: window.height)
                .offset(x: window.minX, y: window.minY)
                CursorPreview(color: agentColor, scale: 0.8, label: "Claude").offset(x: position.x, y: position.y)
                Caption(items: ["Reads controls", "Clicks in the background", "Your pointer stays yours"]).offset(x: 12, y: 150)
            }
        }
    }
}

private struct ScreenRecordingScene: View {
    let t: Double
    var body: some View {
        GeometryReader { geometry in
            let w = geometry.size.width
            let close = 1 - pow(1 - SceneEase.window(t, 0.05, 0.45), 3)
            let target = CGRect(x: w / 2 - 40, y: 24, width: 220, height: 118)
            let inset = 22 * (1 - close)
            ZStack(alignment: .topLeading) {
                SceneBackdrop(tint: .purple)
                MiniWindow(title: "Mail", dim: close) { lines(4) }.frame(width: 190, height: 110).offset(x: w / 2 - 210, y: 20)
                MiniWindow(title: "Messages", dim: close) { lines(3) }.frame(width: 160, height: 92).offset(x: w / 2 - 170, y: 74)
                MiniWindow(title: "Numbers") {
                    VStack(spacing: 4) {
                        ForEach(0..<3, id: \.self) { row in
                            HStack(spacing: 4) { ForEach(0..<4, id: \.self) { _ in RoundedRectangle(cornerRadius: 2).fill(Color.primary.opacity(row == 0 ? 0.14 : 0.06)).frame(height: 14) } }
                        }
                    }
                    .padding(10)
                }
                .frame(width: target.width, height: target.height)
                .offset(x: target.minX, y: target.minY)
                Brackets().stroke(Color.purple, style: StrokeStyle(lineWidth: 3, lineCap: .round, lineJoin: .round))
                    .frame(width: target.width + 16 + inset * 2, height: target.height + 16 + inset * 2)
                    .offset(x: target.minX - 8 - inset, y: target.minY - 8 - inset)
                    .opacity(close)
                Caption(items: ["Only this window", "Other windows: never captured"]).offset(x: 12, y: 150).opacity(SceneEase.window(t, 0.4, 0.6))
            }
        }
    }
    func lines(_ n: Int) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(0..<n, id: \.self) { i in RoundedRectangle(cornerRadius: 3).fill(Color.primary.opacity(0.08)).frame(width: CGFloat(130 - i * 18), height: 7) }
        }
        .padding(10)
    }
}

private struct Brackets: Shape {
    func path(in rect: CGRect) -> Path {
        let w = rect.width, h = rect.height, l: CGFloat = 18
        var p = Path()
        p.move(to: CGPoint(x: 0, y: l)); p.addLine(to: .zero); p.addLine(to: CGPoint(x: l, y: 0))
        p.move(to: CGPoint(x: w - l, y: 0)); p.addLine(to: CGPoint(x: w, y: 0)); p.addLine(to: CGPoint(x: w, y: l))
        p.move(to: CGPoint(x: w, y: h - l)); p.addLine(to: CGPoint(x: w, y: h)); p.addLine(to: CGPoint(x: w - l, y: h))
        p.move(to: CGPoint(x: l, y: h)); p.addLine(to: CGPoint(x: 0, y: h)); p.addLine(to: CGPoint(x: 0, y: h - l))
        return p
    }
}

private struct BrowserScene: View {
    let t: Double
    var body: some View {
        GeometryReader { geometry in
            let w = geometry.size.width
            let origin = CGPoint(x: (w - 360) / 2, y: 18)
            let tab = CGPoint(x: origin.x + 150, y: origin.y + 30)
            let position = SceneEase.path(CGPoint(x: w - 30, y: 168), tab, SceneEase.window(t, 0, 0.35))
            let selected = t > 0.38
            ZStack(alignment: .topLeading) {
                SceneBackdrop(tint: .teal)
                MiniWindow {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 4) {
                            ForEach(0..<3, id: \.self) { index in
                                HStack(spacing: 4) {
                                    if index == 1 && selected { Circle().fill(agentColor).frame(width: 6, height: 6) }
                                    RoundedRectangle(cornerRadius: 2).fill(Color.primary.opacity(0.25)).frame(width: 48, height: 5)
                                }
                                .padding(.horizontal, 8).frame(height: 20)
                                .background(RoundedRectangle(cornerRadius: 6).fill((selected ? index == 1 : index == 0) ? Color.primary.opacity(0.10) : .clear))
                            }
                            Spacer()
                        }
                        RoundedRectangle(cornerRadius: 6).fill(Color.primary.opacity(0.06)).frame(height: 16)
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(0..<3, id: \.self) { i in RoundedRectangle(cornerRadius: 3).fill(Color.primary.opacity(0.08)).frame(width: CGFloat(280 - i * 40), height: 8) }
                        }
                        .opacity(selected ? 1 : 0.4)
                    }
                    .padding(.horizontal, 10).padding(.bottom, 10)
                }
                .frame(width: 360, height: 128)
                .offset(x: origin.x, y: origin.y)
                CursorPreview(color: agentColor, scale: 0.8, label: "Claude").offset(x: position.x, y: position.y)
                Caption(items: ["Uses your tabs directly", "The window stays where it is"]).offset(x: 12, y: 150)
            }
        }
    }
}

private struct ReadyScene: View {
    var body: some View {
        ZStack {
            SceneBackdrop(tint: .green)
            HStack(spacing: 24) {
                ForEach([("accessibility", Color.blue), ("rectangle.dashed.badge.record", .purple), ("globe", .teal)], id: \.0) { symbol, tint in
                    ZStack(alignment: .bottomTrailing) {
                        SymbolTile(symbol: symbol, tint: tint, size: 50)
                        Image(systemName: "checkmark.circle.fill").font(.system(size: 17)).symbolRenderingMode(.palette).foregroundStyle(.white, .green).offset(x: 5, y: 5)
                    }
                }
                Image(systemName: "arrow.right").font(.system(size: 17, weight: .semibold)).foregroundStyle(.secondary)
                Image(nsImage: NSWorkspace.shared.icon(forFile: Bundle.main.bundlePath)).resizable().interpolation(.high).frame(width: 76, height: 76)
            }
        }
    }
}
