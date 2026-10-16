import AppKit
import SwiftUI

// 2B · Checklist. The current single-window flow, refined: everything on one page as System
// Settings-style rows. The row being set up expands in place with the drag-in guidance; when its
// grant lands the status morphs to a green check, the row collapses with a spring and Done lights
// up. Reduce Motion: the status cross-fades and the row resizes without the spring.
//
// Window: titled + closable, full-size content, transparent titlebar, hidden title, 600 × 560.

struct GroupCard<Content: View>: View {
    @ViewBuilder var content: Content
    @Environment(\.designGeneration) private var generation
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        let radius: CGFloat = generation == .liquidGlass ? 14 : 8
        VStack(spacing: 0) { content }
            .background(RoundedRectangle(cornerRadius: radius, style: .continuous).fill(generation == .liquidGlass ? Color.primary.opacity(scheme == .dark ? 0.06 : 0.04) : Color(nsColor: .controlBackgroundColor).opacity(scheme == .dark ? 0.5 : 1)))
            .overlay(RoundedRectangle(cornerRadius: radius, style: .continuous).strokeBorder(Color.primary.opacity(generation == .liquidGlass ? 0 : 0.1), lineWidth: 0.5))
    }
}

struct Setup2B: View {
    var state: SetupState
    /// Screen Recording granted in flight: 0…0.4 status morph, 0.3…0.8 collapse, 0.7…1 Done.
    var transition: Double? = nil
    var reduceMotion = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Setup2BHeader(ready: state.requiredDone || (transition ?? 0) > 0.75).padding(.top, 46)
            Text("REQUIRED").font(.system(size: 11, weight: .semibold)).foregroundStyle(.secondary).padding(.top, 22).padding(.leading, 6)
            GroupCard {
                Setup2BRow(kind: .accessibility, grant: state.accessibility, expanded: expansion(.accessibility), morph: 0, reduceMotion: reduceMotion)
                Divider().padding(.leading, 58)
                Setup2BRow(kind: .screenRecording, grant: state.screenRecording, expanded: expansion(.screenRecording), morph: grantMorph, reduceMotion: reduceMotion)
            }
            .padding(.top, 6)
            Text("OPTIONAL").font(.system(size: 11, weight: .semibold)).foregroundStyle(.secondary).padding(.top, 18).padding(.leading, 6)
            GroupCard {
                Setup2BRow(kind: .browser, grant: state.browser, expanded: 0, morph: 0, reduceMotion: reduceMotion)
            }
            .padding(.top, 6)
            Spacer(minLength: 0)
            Setup2BFooter(state: state, enable: transition.map { Ease.window($0, 0.7, 1) } ?? (state.requiredDone ? 1 : 0))
        }
        .padding(.horizontal, 26)
        .padding(.bottom, 20)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(nsColor: .windowBackgroundColor))
        .ignoresSafeArea()
    }

    private var grantMorph: Double { transition.map { Ease.window($0, 0, 0.4) } ?? 0 }

    private func expansion(_ kind: PermissionKind) -> Double {
        let active = state.grant(kind) == .waiting || (state.grant(kind) == .notAllowed && firstPending == kind)
        guard active else { return 0 }
        if let transition, kind == .screenRecording {
            let p = Ease.window(transition, 0.3, 0.8)
            return 1 - (reduceMotion ? Ease.inOut(p) : Ease.spring(p, bounce: 0.1))
        }
        return 1
    }
    private var firstPending: PermissionKind? {
        [PermissionKind.accessibility, .screenRecording].first { state.grant($0) != .allowed }
    }
}

private struct Setup2BHeader: View {
    let ready: Bool
    var body: some View {
        HStack(spacing: 16) {
            ZStack(alignment: .bottomTrailing) {
                Image(nsImage: ProductIcon.image).resizable().interpolation(.high).frame(width: 68, height: 68)
                    .shadow(color: .black.opacity(0.15), radius: 6, y: 3)
                Image(systemName: "checkmark.circle.fill")
                    .font(.system(size: 22, weight: .semibold))
                    .symbolRenderingMode(.palette).foregroundStyle(.white, .green)
                    .background(Circle().fill(Color(nsColor: .windowBackgroundColor)).padding(1.5))
                    .offset(x: 4, y: 4)
                    .opacity(ready ? 1 : 0)
                    .scaleEffect(ready ? 1 : 0.4)
            }
            VStack(alignment: .leading, spacing: 4) {
                Text(ready ? "macOS Computer Use Is Ready" : "Set Up macOS Computer Use").font(.system(size: 20, weight: .semibold))
                Text(ready ? "Agents can work in your apps. You'll see their cursor and a notice each time." : "Two permissions let agents work in your apps. Connecting your browser is optional.")
                    .font(.system(size: 13)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

struct Setup2BRow: View {
    let kind: PermissionKind
    let grant: GrantState
    /// 0 collapsed … 1 showing the in-place guidance.
    let expanded: Double
    /// 0 → 1 morphs the status into Allowed.
    let morph: Double
    let reduceMotion: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 12) {
                GlyphFor(kind: kind, size: 32)
                VStack(alignment: .leading, spacing: 2) {
                    Text(kind == .browser ? "Google Chrome" : kind.title).font(.system(size: 13.5, weight: .semibold))
                    Text(kind.shortExplanation).font(.system(size: 12)).foregroundStyle(.secondary)
                }
                Spacer()
                trailing
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            Setup2BGuidance(kind: kind)
                .frame(height: 92 * expanded, alignment: .top)
                .clipped()
                .opacity(reduceMotion ? (expanded > 0.5 ? 1 : 0) : expanded)
        }
    }

    @ViewBuilder private var trailing: some View {
        let shown: GrantState = morph > 0 ? .allowed : grant
        ZStack(alignment: .trailing) {
            switch grant {
            case .notAllowed:
                Button(kind == .browser ? "Connect…" : "Allow…") {}.secondaryAction(false)
            case .waiting, .checking, .reopen:
                StatusLabel(state: grant).opacity(1 - Ease.clamp(morph * 2))
            case .allowed:
                EmptyView()
            }
            if shown == .allowed {
                let bounce = reduceMotion ? 1 : 1 + 0.25 * sin(.pi * Ease.window(morph, 0.3, 1))
                HStack(spacing: 5) {
                    Image(systemName: "checkmark.circle.fill").foregroundStyle(.green).scaleEffect(grant == .allowed ? 1 : bounce)
                    Text("Allowed")
                }
                .font(.system(size: 12, weight: .medium))
                .opacity(grant == .allowed ? 1 : Ease.window(morph, 0.3, 0.8))
            }
        }
    }
}

private struct Setup2BGuidance: View {
    let kind: PermissionKind
    var body: some View {
        HStack(alignment: .top, spacing: 14) {
            DragAppIcon(size: 46)
            VStack(alignment: .leading, spacing: 6) {
                Text("In System Settings, turn on **macOS Computer Use** under \(kind.title). If it's missing, drag this icon into the list.")
                    .font(.system(size: 12)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 8) {
                    Button("Open System Settings") {}.controlSize(.small).secondaryAction(false)
                    Button("Show in Finder") {}.controlSize(.small).buttonStyle(.borderless)
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.leading, 44)
        .padding(.bottom, 12)
    }
}

private struct Setup2BFooter: View {
    let state: SetupState
    let enable: Double
    var body: some View {
        HStack(spacing: 12) {
            Button("Set Up Later") {}.secondaryAction()
            Spacer()
            Text(enable > 0.5 ? "Both permissions are on" : "\(state.accessibility == .allowed ? 1 : 0) of 2 required permissions on")
                .font(.system(size: 12)).foregroundStyle(.secondary)
            ZStack {
                Button { } label: { Text("Done").frame(width: 70) }.primaryAction().disabled(true).opacity(1 - enable)
                Button { } label: { Text("Done").frame(width: 70) }.primaryAction().opacity(enable)
            }
        }
    }
}

/// 2B's helper: a compact row docked to the side of System Settings.
struct SetupHelper2B: View {
    let kind: PermissionKind
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                GlyphFor(kind: kind, size: 26)
                Text(kind.title).font(.system(size: 13, weight: .semibold))
                Spacer()
                StatusLabel(state: .waiting)
            }
            Divider()
            HStack(spacing: 12) {
                DragAppIcon(size: 44)
                Text("Drag into the list if **macOS Computer Use** isn't there.").font(.system(size: 12)).foregroundStyle(.secondary)
            }
            HStack {
                Button("Show in Finder") {}.buttonStyle(.borderless).font(.system(size: 12))
                Spacer()
                Button("Back to Setup") {}.controlSize(.small).secondaryAction(false)
            }
        }
        .padding(14)
        .frame(width: 320)
        .glassSurface(RoundedRectangle(cornerRadius: 18, style: .continuous), weight: .regular, legacyMaterial: .regularMaterial)
    }
}
