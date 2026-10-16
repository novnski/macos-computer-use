import AppKit
import SwiftUI

// 2A · Guided. One permission per page: a large lit glyph on a soft halo, one sentence of why, a
// single primary action. Granting morphs the glyph into a green check, fills the progress capsule
// and slides to the next page with a spring. Reduce Motion: cross-fades only, no travel or bounce.
//
// Window: titled + closable, full-size content, transparent titlebar, hidden title, 520 × 580,
// not resizable. Opened by the app, the menu's "Permissions and Setup…" and request_permissions.

struct Setup2A: View {
    var state: SetupState
    /// A page transition in flight: the page `state.step` grants (0…0.35) and slides away to
    /// `state.step + 1` (0.35…1). nil when settled.
    var transition: Double? = nil
    var reduceMotion = false

    var body: some View {
        ZStack {
            Setup2ABackground(kind: kind(for: state.step), next: transition.map { _ in kind(for: state.step + 1) }, progress: pageProgress)
            VStack(spacing: 0) {
                Setup2AProgress(step: state.step, fill: pageProgress).padding(.top, 54)
                // Pages travel the full width like Setup Assistant (spring); Reduce Motion fades the
                // old page out, then the new one in, with no travel.
                ZStack {
                    page(step: state.step, morph: grantProgress)
                        .offset(x: reduceMotion ? 0 : -520 * slide)
                        .opacity(reduceMotion ? 1 - Ease.window(pageProgress, 0, 0.45) : 1)
                    if transition != nil {
                        page(step: state.step + 1, morph: 0)
                            .offset(x: reduceMotion ? 0 : 520 * (1 - slide))
                            .opacity(reduceMotion ? Ease.window(pageProgress, 0.55, 1) : 1)
                    }
                }
                .frame(maxHeight: .infinity)
                .clipped()
                Setup2AFooter(step: transition == nil ? state.step : (pageProgress > 0.5 ? state.step + 1 : state.step))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .ignoresSafeArea()
    }

    private var grantProgress: Double { transition.map { Ease.window($0, 0, 0.35) } ?? 0 }
    private var pageProgress: Double { transition.map { Ease.window($0, 0.35, 1) } ?? 0 }
    private var slide: Double { Ease.spring(pageProgress * 0.5, bounce: 0.12) }
    private func kind(for step: Int) -> PermissionKind? { step < 3 ? PermissionKind.allCases[step] : nil }

    @ViewBuilder private func page(step: Int, morph: Double) -> some View {
        if let kind = kind(for: step) {
            let grant: GrantState = step == state.step && transition == nil ? state.grant(kind) : .notAllowed
            Setup2APage(kind: kind, grant: grant, morph: morph, reduceMotion: reduceMotion)
        } else {
            Setup2AReady(state: state)
        }
    }
}

private struct Setup2ABackground: View {
    let kind: PermissionKind?
    let next: PermissionKind??
    let progress: Double
    var body: some View {
        ZStack {
            Color(nsColor: .windowBackgroundColor)
            glow(kind).opacity(1 - progress)
            if let next { glow(next).opacity(progress) }
        }
    }
    func glow(_ kind: PermissionKind?) -> some View {
        RadialGradient(colors: [(kind?.tint ?? .green).opacity(0.16), .clear], center: UnitPoint(x: 0.5, y: 0.22), startRadius: 10, endRadius: 320)
    }
}

/// Three capsules; the current one fills as its permission is granted.
private struct Setup2AProgress: View {
    let step: Int
    let fill: Double
    var body: some View {
        HStack(spacing: 6) {
            ForEach(0..<3, id: \.self) { index in
                let amount = index < step ? 1 : index == step ? fill : 0
                Capsule().fill(Color.primary.opacity(0.12))
                    .overlay(alignment: .leading) {
                        GeometryReader { geometry in
                            Capsule().fill(Color.accentColor).frame(width: geometry.size.width * amount)
                        }
                    }
                    .frame(width: index == step ? 44 : 22, height: 6)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Step \(min(step + 1, 3)) of 3")
    }
}

struct Setup2APage: View {
    let kind: PermissionKind
    let grant: GrantState
    /// 0 → 1 morphs the page into its granted look.
    var morph: Double = 0
    var reduceMotion = false

    private var granted: Double { grant == .allowed ? 1 : morph }

    var body: some View {
        VStack(spacing: 0) {
            Setup2AHero(kind: kind, granted: granted, reduceMotion: reduceMotion).padding(.top, 34)
            ZStack {
                Text(kind.allowTitle).opacity(1 - granted)
                Text(kind == .browser ? "Connected to Google Chrome" : "\(kind.title) is on").opacity(granted)
            }
            .font(.system(size: 24, weight: .semibold))
            .padding(.top, 26)
            Text(kind.explanation)
                .font(.system(size: 14))
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(width: 380)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, 10)
            Setup2AHint(kind: kind).padding(.top, 22).opacity(1 - granted)
            Spacer(minLength: 16)
            Setup2AAction(kind: kind, grant: grant, granted: granted)
                .padding(.bottom, 18)
        }
    }
}

private struct Setup2AHero: View {
    let kind: PermissionKind
    let granted: Double
    let reduceMotion: Bool
    var body: some View {
        let pop = reduceMotion ? 1 : 1 + 0.10 * sin(.pi * min(1, granted * 1.15))
        ZStack {
            Glow(color: kind.tint.opacity(0.34), diameter: 210)
            GlyphFor(kind: kind, size: 92).opacity(1 - granted)
            ZStack {
                PermissionGlyph(symbol: "", tint: .green, size: 92)
                CheckmarkShape().trim(from: 0, to: granted)
                    .stroke(.white, style: StrokeStyle(lineWidth: 9, lineCap: .round, lineJoin: .round))
                    .frame(width: 40, height: 30)
            }
            .opacity(min(1, granted * 2))
        }
        .scaleEffect(pop)
        .frame(height: 120)
    }
}

/// A drawn checkmark so the grant can be animated stroke by stroke.
struct CheckmarkShape: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        path.move(to: CGPoint(x: rect.minX, y: rect.midY + rect.height * 0.05))
        path.addLine(to: CGPoint(x: rect.minX + rect.width * 0.36, y: rect.maxY))
        path.addLine(to: CGPoint(x: rect.maxX, y: rect.minY))
        return path
    }
}

private struct Setup2AHint: View {
    let kind: PermissionKind
    var body: some View {
        HStack(spacing: 10) {
            if kind == .browser {
                Image(systemName: "puzzlepiece.extension.fill").font(.system(size: 18)).foregroundStyle(kind.tint).frame(width: 26)
                Text("Choose **Load unpacked** and pick the folder that opens.")
            } else {
                Image(nsImage: ProductIcon.image).resizable().frame(width: 26, height: 26)
                Text("Turn on **macOS Computer Use** in the list that opens.")
            }
        }
        .font(.system(size: 12.5))
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .glassSurface(Capsule(), weight: .regular, legacyMaterial: .thinMaterial)
    }
}

private struct Setup2AAction: View {
    let kind: PermissionKind
    let grant: GrantState
    let granted: Double
    var body: some View {
        ZStack {
            if grant == .waiting {
                VStack(spacing: 10) {
                    StatusLabel(state: .waiting)
                    Button("Open System Settings Again") {}.buttonStyle(.link).font(.system(size: 12))
                }
            } else {
                Button { } label: { Text(kind == .browser ? "Open Chrome Extensions…" : "Open System Settings…").frame(width: 236) }
                    .primaryAction()
                    .opacity(1 - granted)
                Button { } label: { Text("Continue").frame(width: 236) }
                    .primaryAction()
                    .opacity(granted)
            }
        }
        .frame(height: 52)
    }
}

private struct Setup2AFooter: View {
    let step: Int
    var body: some View {
        HStack {
            if step < 3 {
                Button(step == 2 ? "Skip Browser" : "Set Up Later") {}.buttonStyle(.borderless).foregroundStyle(.secondary)
                Spacer()
                Text(step == 2 ? "Optional" : "Required").font(.system(size: 11, weight: .medium)).foregroundStyle(.tertiary)
            } else {
                Spacer()
            }
        }
        .font(.system(size: 12.5))
        .padding(.horizontal, 22)
        .padding(.bottom, 18)
        .frame(height: 44)
    }
}

struct Setup2AReady: View {
    let state: SetupState
    var body: some View {
        VStack(spacing: 0) {
            ZStack(alignment: .bottomTrailing) {
                Image(nsImage: ProductIcon.image).resizable().interpolation(.high).frame(width: 104, height: 104)
                    .shadow(color: .black.opacity(0.18), radius: 10, y: 6)
                Image(systemName: "checkmark.circle.fill")
                    .font(.system(size: 30, weight: .semibold))
                    .symbolRenderingMode(.palette)
                    .foregroundStyle(.white, .green)
                    .background(Circle().fill(Color(nsColor: .windowBackgroundColor)).padding(2))
                    .offset(x: 6, y: 6)
            }
            .padding(.top, 30)
            Text("You're All Set").font(.system(size: 24, weight: .semibold)).padding(.top, 22)
            Text("Agents can now work in your apps. Their cursor and a short notice show whenever they do.")
                .font(.system(size: 14)).foregroundStyle(.secondary).multilineTextAlignment(.center).frame(width: 380).padding(.top, 10)
            VStack(spacing: 0) {
                ForEach(PermissionKind.allCases) { kind in
                    HStack(spacing: 10) {
                        GlyphFor(kind: kind, size: 22)
                        Text(kind == .browser ? "Google Chrome" : kind.title).font(.system(size: 13))
                        Spacer()
                        StatusLabel(state: state.grant(kind))
                    }
                    .padding(.vertical, 8)
                    if kind != .browser { Divider() }
                }
            }
            .padding(.horizontal, 16).padding(.vertical, 4)
            .glassSurface(RoundedRectangle(cornerRadius: 14, style: .continuous), weight: .regular, legacyMaterial: .thinMaterial)
            .frame(width: 360)
            .padding(.top, 20)
            HStack(spacing: 6) {
                Text("Stop everything anytime with").foregroundStyle(.secondary)
                KeyCaps(keys: ["⌃", "⌥", "⌘", "."])
            }
            .font(.system(size: 12))
            .padding(.top, 14)
            Spacer(minLength: 12)
            Button { } label: { Text("Done").frame(width: 236) }.primaryAction().padding(.bottom, 18)
        }
    }
}

/// The helper beside System Settings while it is open: drag source plus the way back.
struct SetupHelper2A: View {
    let kind: PermissionKind
    var lift: Double = 0
    var body: some View {
        HStack(alignment: .center, spacing: 14) {
            DragAppIcon(size: 58, lift: lift)
            VStack(alignment: .leading, spacing: 4) {
                Text("Turn on macOS Computer Use").font(.system(size: 13, weight: .semibold))
                Text("In \(kind.title). If it isn't listed, drag this icon into the list.")
                    .font(.system(size: 11.5)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small).scaleEffect(0.7).frame(width: 14, height: 14)
                    Text("Waiting…").font(.system(size: 12, weight: .medium)).foregroundStyle(.secondary)
                    Spacer()
                    Button("Back to Setup") {}.controlSize(.small).secondaryAction(false)
                }
                .padding(.top, 6)
            }
        }
        .padding(16)
        .frame(width: 360)
        .glassSurface(RoundedRectangle(cornerRadius: 22, style: .continuous), weight: .regular, legacyMaterial: .regularMaterial)
    }
}
