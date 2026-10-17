import AppKit
import SwiftUI

// 2C · Storyboard. A split window: the steps in a sidebar, and for each permission a small looping
// scene that shows what it enables (the agent cursor pressing a button in a background window,
// a capture frame closing on just one window, a tab being driven) above one sentence and the
// action. Reduce Motion: each scene holds its final frame; steps change with a cross-fade.
// Performance: a scene's TimelineView runs only while the setup window is visible and not
// occluded (NSWindow.occlusionState), and stops when the window closes.
//
// Window: titled + closable, full-size content, transparent titlebar, 780 × 520. Liquid Glass:
// the sidebar is a floating glass pane (NavigationSplitView sidebar); 14/15: the classic sidebar.

struct Setup2C: View {
    var state: SetupState
    /// Loop phase of the current step's scene.
    var phase: Double = 0.62
    var reduceMotion = false
    @Environment(\.designGeneration) private var generation

    var body: some View {
        HStack(spacing: 0) {
            Setup2CSidebar(state: state)
                .frame(width: 236)
                .frame(maxHeight: .infinity)
                .modifier(SidebarPane())
            Setup2CDetail(state: state, phase: reduceMotion ? 1 : phase)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(nsColor: .windowBackgroundColor))
        .ignoresSafeArea()
    }
}

/// Liquid Glass: an inset floating glass pane. 14/15: a full-height sidebar material with a hairline.
struct SidebarPane: ViewModifier {
    @Environment(\.designGeneration) private var generation
    @Environment(\.colorScheme) private var scheme
    func body(content: Content) -> some View {
        if generation == .liquidGlass {
            content
                .padding(.top, 44)
                .glassSurface(RoundedRectangle(cornerRadius: 18, style: .continuous), weight: .chrome, legacyMaterial: .bar)
                .padding(8)
        } else {
            content
                .padding(.top, 44)
                .background(Color(nsColor: scheme == .dark ? NSColor(white: 0.17, alpha: 1) : NSColor(white: 0.93, alpha: 1)))
                .overlay(alignment: .trailing) { Rectangle().fill(Color.primary.opacity(0.1)).frame(width: 0.5) }
        }
    }
}

private struct Setup2CSidebar: View {
    let state: SetupState
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 10) {
                Image(nsImage: ProductIcon.image).resizable().interpolation(.high).frame(width: 34, height: 34)
                VStack(alignment: .leading, spacing: 0) {
                    Text("macOS Computer Use").font(.system(size: 13, weight: .semibold))
                    Text("Setup").font(.system(size: 11.5)).foregroundStyle(.secondary)
                }
            }
            .padding(.horizontal, 10)
            .padding(.bottom, 14)
            ForEach(0..<4, id: \.self) { index in
                Setup2CStepRow(index: index, state: state)
            }
            Spacer()
            Button("Set Up Later") {}.buttonStyle(.borderless).font(.system(size: 12)).foregroundStyle(.secondary).padding(10)
        }
        .padding(.horizontal, 10)
    }
}

private struct Setup2CStepRow: View {
    let index: Int
    let state: SetupState
    @Environment(\.designGeneration) private var generation
    var body: some View {
        let current = index == state.step
        let done = index < state.step
        let titles = ["Accessibility", "Screen Recording", "Browser", "Ready"]
        let details = ["Required", "Required", "Optional", ""]
        HStack(spacing: 10) {
            ZStack {
                Circle().fill(done ? Color.green : current ? Color.accentColor : Color.primary.opacity(0.10)).frame(width: 22, height: 22)
                if done {
                    Image(systemName: "checkmark").font(.system(size: 10, weight: .bold)).foregroundStyle(.white)
                } else {
                    Text("\(index + 1)").font(.system(size: 11, weight: .bold, design: .rounded)).foregroundStyle(current ? .white : .secondary)
                }
            }
            VStack(alignment: .leading, spacing: 0) {
                Text(titles[index]).font(.system(size: 13, weight: current ? .semibold : .regular))
                if !details[index].isEmpty {
                    Text(done ? "On" : details[index]).font(.system(size: 11)).foregroundStyle(.secondary)
                }
            }
            Spacer()
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .background(RoundedRectangle(cornerRadius: generation == .liquidGlass ? 10 : 6, style: .continuous).fill(current ? Color.primary.opacity(0.08) : .clear))
    }
}

private struct Setup2CDetail: View {
    let state: SetupState
    let phase: Double
    var body: some View {
        let kind: PermissionKind? = state.step < 3 ? PermissionKind.allCases[state.step] : nil
        VStack(alignment: .leading, spacing: 0) {
            Group {
                switch kind {
                case .accessibility: AccessibilityScene(t: phase)
                case .screenRecording: ScreenRecordingScene(t: phase)
                case .browser: BrowserScene(t: phase)
                case nil: ReadyScene()
                }
            }
            .frame(width: 492, height: 236)
            .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5))
            .padding(.top, 44)
            Text(kind?.allowTitle ?? "You're All Set").font(.system(size: 22, weight: .semibold)).padding(.top, 22)
            Text(kind?.explanation ?? "Agents can now work in your apps. You'll see their cursor and a short notice each time, and ⌃⌥⌘. stops everything.")
                .font(.system(size: 13.5)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true).padding(.top, 8)
            Spacer()
            HStack(spacing: 12) {
                if let kind {
                    if state.grant(kind) == .waiting { StatusLabel(state: .waiting) }
                    Spacer()
                    if kind == .browser { Button("Skip") {}.secondaryAction() }
                    Button(kind == .browser ? "Open Chrome Extensions…" : "Open System Settings…") {}.primaryAction()
                } else {
                    Spacer()
                    Button("Done") {}.primaryAction()
                }
            }
        }
        .padding(.horizontal, 28)
        .padding(.bottom, 22)
    }
}

// MARK: Scenes

private struct SceneBackdrop: View {
    let tint: Color
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        ZStack {
            LinearGradient(colors: [tint.opacity(scheme == .dark ? 0.35 : 0.22), tint.opacity(scheme == .dark ? 0.12 : 0.06)], startPoint: .topLeading, endPoint: .bottomTrailing)
            Glow(color: tint.opacity(0.35), diameter: 360).offset(x: 160, y: -60)
        }
    }
}

/// A small app window used inside scenes.
struct MiniWindow<Content: View>: View {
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

/// The agent cursor used in scenes and previews: dart, session colour, white rim.
struct SceneCursor: View {
    var color: Color = SessionPalette.wallpaperSample
    var label: String? = "Claude"
    var size: CGFloat = 20
    var pressed = false
    var body: some View {
        ZStack(alignment: .topLeading) {
            PolygonShape(polygon: PointerArt.dart)
                .fill(pressed ? color.blend(with: .black, by: 0.2) : color)
                .overlay(PolygonShape(polygon: PointerArt.dart).stroke(.white, style: StrokeStyle(lineWidth: 1.6, lineJoin: .round)))
                .frame(width: size * 0.72, height: size)
                .scaleEffect(pressed ? 0.88 : 1, anchor: .topLeading)
                .shadow(color: .black.opacity(0.3), radius: 2, y: 1)
            if let label {
                Text(label).font(.system(size: 9, weight: .semibold)).foregroundStyle(Color.readable(on: color))
                    .padding(.horizontal, 6).padding(.vertical, 2)
                    .background(Capsule().fill(color))
                    .overlay(Capsule().strokeBorder(.white.opacity(0.9), lineWidth: 0.8))
                    .offset(x: size * 0.62, y: size * 0.78)
                    .fixedSize()
            }
        }
        .frame(width: size, height: size, alignment: .topLeading)
    }
}

struct AccessibilityScene: View {
    let t: Double
    var body: some View {
        let window = CGRect(x: 56, y: 30, width: 330, height: 176)
        let bold = CGPoint(x: window.minX + 32, y: window.minY + 40)
        let field = CGPoint(x: window.minX + 120, y: window.minY + 84)
        let start = CGPoint(x: 460, y: 220)
        let toBold = Ease.window(t, 0.0, 0.30)
        let toField = Ease.window(t, 0.42, 0.56)
        let typed = Ease.window(t, 0.58, 0.88)
        let position = t < 0.42 ? CursorPath.point(from: start, to: bold, t: toBold) : CursorPath.point(from: bold, to: field, t: toField, bow: -0.15)
        let pressed = t > 0.30 && t < 0.38
        let ripple = Ease.window(t, 0.30, 0.48)
        let text = "Quarterly notes"
        let count = Int((Double(text.count) * typed).rounded(.down))
        ZStack(alignment: .topLeading) {
            SceneBackdrop(tint: PermissionKind.accessibility.tint)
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
                        Text(String(text.prefix(count))).font(.system(size: 12, weight: t > 0.30 ? .bold : .regular))
                        Rectangle().fill(Color.accentColor).frame(width: 1.5, height: 14).opacity(t > 0.56 ? 1 : 0)
                        Spacer()
                    }
                    .padding(.horizontal, 8).frame(height: 28)
                    .background(RoundedRectangle(cornerRadius: 6).strokeBorder(t > 0.56 ? Color.accentColor : Color.primary.opacity(0.15), lineWidth: t > 0.56 ? 2 : 0.5))
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach([0.9, 0.7, 0.8], id: \.self) { w in RoundedRectangle(cornerRadius: 3).fill(Color.primary.opacity(0.07)).frame(width: 280 * w, height: 8) }
                    }
                }
                .padding(12)
            }
            .frame(width: window.width, height: window.height)
            .offset(x: window.minX, y: window.minY)
            Circle().strokeBorder(SessionPalette.wallpaperSample.opacity(1 - ripple), lineWidth: 2)
                .frame(width: 10 + 40 * ripple, height: 10 + 40 * ripple)
                .offset(x: bold.x - (5 + 20 * ripple), y: bold.y - (5 + 20 * ripple))
                .opacity(t > 0.30 && t < 0.5 ? 1 : 0)
            SceneCursor(pressed: pressed).offset(x: position.x, y: position.y)
            SceneCaption(items: ["Reads controls", "Clicks in the background", "Your pointer stays yours"]).offset(x: 14, y: 206)
        }
        .frame(width: 492, height: 236, alignment: .topLeading)
    }
}

struct SceneCaption: View {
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

struct ScreenRecordingScene: View {
    let t: Double
    var body: some View {
        let close = Ease.out(Ease.window(t, 0.05, 0.45))
        let inset = 26 * (1 - close)
        let target = CGRect(x: 196, y: 44, width: 236, height: 150)
        ZStack(alignment: .topLeading) {
            SceneBackdrop(tint: PermissionKind.screenRecording.tint)
            MiniWindow(title: "Mail", dim: close) { linesBlock(4) }.frame(width: 200, height: 130).offset(x: 34, y: 26)
            MiniWindow(title: "Messages", dim: close) { linesBlock(3) }.frame(width: 170, height: 110).offset(x: 70, y: 104)
            MiniWindow(title: "Numbers") {
                VStack(spacing: 4) {
                    ForEach(0..<4, id: \.self) { row in
                        HStack(spacing: 4) { ForEach(0..<4, id: \.self) { col in RoundedRectangle(cornerRadius: 2).fill(Color.primary.opacity(row == 0 ? 0.14 : 0.06)).frame(height: 14) } }
                    }
                }
                .padding(10)
            }
            .frame(width: target.width, height: target.height)
            .offset(x: target.minX, y: target.minY)
            CaptureBrackets(color: PermissionKind.screenRecording.tint)
                .frame(width: target.width + 16 + inset * 2, height: target.height + 16 + inset * 2)
                .offset(x: target.minX - 8 - inset, y: target.minY - 8 - inset)
                .opacity(close)
            HStack(spacing: 4) {
                Circle().fill(PermissionKind.screenRecording.tint).frame(width: 6, height: 6)
                Text("Only this window").font(.system(size: 9.5, weight: .semibold))
            }
            .padding(.horizontal, 8).padding(.vertical, 3)
            .glassSurface(Capsule(), weight: .clear, legacyMaterial: .thinMaterial)
            .offset(x: target.minX + 64, y: target.maxY + 14)
            .opacity(Ease.window(t, 0.4, 0.6))
            SceneCaption(items: ["Other windows: never captured"]).offset(x: 14, y: 206).opacity(Ease.window(t, 0.5, 0.7))
        }
        .frame(width: 492, height: 236, alignment: .topLeading)
    }

    func linesBlock(_ n: Int) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(0..<n, id: \.self) { i in RoundedRectangle(cornerRadius: 3).fill(Color.primary.opacity(0.08)).frame(width: CGFloat(140 - i * 18), height: 7) }
        }
        .padding(10)
    }
}

/// Four corner brackets of a capture frame.
struct CaptureBrackets: View {
    let color: Color
    var body: some View {
        GeometryReader { geometry in
            let w = geometry.size.width, h = geometry.size.height, l: CGFloat = 18
            Path { p in
                p.move(to: CGPoint(x: 0, y: l)); p.addLine(to: .zero); p.addLine(to: CGPoint(x: l, y: 0))
                p.move(to: CGPoint(x: w - l, y: 0)); p.addLine(to: CGPoint(x: w, y: 0)); p.addLine(to: CGPoint(x: w, y: l))
                p.move(to: CGPoint(x: w, y: h - l)); p.addLine(to: CGPoint(x: w, y: h)); p.addLine(to: CGPoint(x: w - l, y: h))
                p.move(to: CGPoint(x: l, y: h)); p.addLine(to: CGPoint(x: 0, y: h)); p.addLine(to: CGPoint(x: 0, y: h - l))
            }
            .stroke(color, style: StrokeStyle(lineWidth: 3, lineCap: .round, lineJoin: .round))
        }
    }
}

struct BrowserScene: View {
    let t: Double
    var body: some View {
        let tab = CGPoint(x: 230, y: 50)
        let position = CursorPath.point(from: CGPoint(x: 460, y: 210), to: tab, t: Ease.window(t, 0, 0.35))
        let selected = t > 0.38
        ZStack(alignment: .topLeading) {
            SceneBackdrop(tint: PermissionKind.browser.tint)
            MiniWindow(title: "") {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 4) {
                        ForEach(0..<3, id: \.self) { index in
                            let active = selected ? index == 1 : index == 0
                            HStack(spacing: 4) {
                                if index == 1 && selected { Circle().fill(SessionPalette.wallpaperSample).frame(width: 6, height: 6) }
                                RoundedRectangle(cornerRadius: 2).fill(Color.primary.opacity(0.25)).frame(width: 50, height: 5)
                            }
                            .padding(.horizontal, 8).frame(height: 20)
                            .background(RoundedRectangle(cornerRadius: 6).fill(active ? Color.primary.opacity(0.10) : .clear))
                        }
                        Spacer()
                    }
                    RoundedRectangle(cornerRadius: 6).fill(Color.primary.opacity(0.06)).frame(height: 18)
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(0..<4, id: \.self) { i in
                            RoundedRectangle(cornerRadius: 3).fill(Color.primary.opacity(0.08)).frame(width: CGFloat(300 - i * 40), height: 8)
                        }
                    }
                    .opacity(selected ? 1 : 0.4)
                }
                .padding(.horizontal, 10).padding(.bottom, 10)
            }
            .frame(width: 380, height: 170)
            .offset(x: 56, y: 26)
            SceneCursor(pressed: t > 0.35 && t < 0.42).offset(x: position.x, y: position.y)
            SceneCaption(items: ["Uses your tabs directly", "The window stays where it is"]).offset(x: 14, y: 206)
        }
        .frame(width: 492, height: 236, alignment: .topLeading)
    }
}

struct ReadyScene: View {
    var body: some View {
        ZStack {
            SceneBackdrop(tint: .green)
            HStack(spacing: 26) {
                ForEach(PermissionKind.allCases) { kind in
                    ZStack(alignment: .bottomTrailing) {
                        GlyphFor(kind: kind, size: 54)
                        Image(systemName: "checkmark.circle.fill").font(.system(size: 18)).symbolRenderingMode(.palette).foregroundStyle(.white, .green).offset(x: 5, y: 5)
                    }
                }
                Image(systemName: "arrow.right").font(.system(size: 18, weight: .semibold)).foregroundStyle(.secondary)
                Image(nsImage: ProductIcon.image).resizable().interpolation(.high).frame(width: 84, height: 84).shadow(color: .black.opacity(0.2), radius: 8, y: 4)
            }
        }
        .frame(width: 492, height: 236)
    }
}

/// 2C's helper: the scene's caption style, pointing at the list.
struct SetupHelper2C: View {
    let kind: PermissionKind
    var body: some View {
        VStack(spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "arrow.left").font(.system(size: 12, weight: .bold)).foregroundStyle(kind.tint)
                Text("Turn on **macOS Computer Use**").font(.system(size: 13))
            }
            DragAppIcon(size: 64)
            Text("Missing from the list? Drag this icon into it.").font(.system(size: 11.5)).foregroundStyle(.secondary)
            Button("Back to Setup") {}.controlSize(.small).secondaryAction(false)
        }
        .padding(16)
        .frame(width: 260)
        .glassSurface(RoundedRectangle(cornerRadius: 22, style: .continuous), weight: .regular, legacyMaterial: .regularMaterial)
    }
}
