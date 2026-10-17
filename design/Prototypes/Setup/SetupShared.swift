import AppKit
import SwiftUI

// Shared vocabulary for the three setup designs (2A guided, 2B checklist, 2C storyboard). The
// state mirrors what native/Permissions.swift already reads live; nothing here grants anything.

enum PermissionKind: String, CaseIterable, Identifiable {
    case accessibility, screenRecording, browser
    var id: String { rawValue }

    var title: String {
        switch self {
        case .accessibility: return "Accessibility"
        case .screenRecording: return "Screen Recording"
        case .browser: return "Browser Extension"
        }
    }
    var allowTitle: String {
        switch self {
        case .accessibility: return "Allow Accessibility"
        case .screenRecording: return "Allow Screen Recording"
        case .browser: return "Connect Your Browser"
        }
    }
    var symbol: String {
        switch self {
        case .accessibility: return "accessibility"
        case .screenRecording: return "rectangle.dashed.badge.record"
        case .browser: return "globe"
        }
    }
    var tint: Color {
        switch self {
        case .accessibility: return Color(red: 0.14, green: 0.48, blue: 1.0)
        case .screenRecording: return Color(red: 0.60, green: 0.36, blue: 0.96)
        case .browser: return Color(red: 0.13, green: 0.70, blue: 0.62)
        }
    }
    var explanation: String {
        switch self {
        case .accessibility: return "Agents read and press the controls in your apps, in the background, without moving your pointer."
        case .screenRecording: return "Agents see the one window they work in. Other windows and your desktop are never captured."
        case .browser: return "Agents use your browser's tabs directly, without taking over the window. You can skip this."
        }
    }
    var shortExplanation: String {
        switch self {
        case .accessibility: return "Read and operate app controls"
        case .screenRecording: return "See the window being worked in"
        case .browser: return "Control tabs in Google Chrome"
        }
    }
    var optional: Bool { self == .browser }
}

enum GrantState: Equatable {
    case notAllowed, waiting, allowed, reopen, checking

    var label: String {
        switch self {
        case .notAllowed: return "Not allowed"
        case .waiting: return "Waiting for System Settings…"
        case .allowed: return "Allowed"
        case .reopen: return "Reopen to finish"
        case .checking: return "Checking with macOS…"
        }
    }
    var symbol: String {
        switch self {
        case .notAllowed: return "circle.dashed"
        case .waiting, .checking: return "ellipsis.circle"
        case .allowed: return "checkmark.circle.fill"
        case .reopen: return "arrow.clockwise.circle.fill"
        }
    }
    var color: Color {
        switch self {
        case .notAllowed: return .secondary
        case .waiting, .checking: return .orange
        case .allowed: return .green
        case .reopen: return .orange
        }
    }
}

struct SetupState {
    var accessibility: GrantState = .notAllowed
    var screenRecording: GrantState = .notAllowed
    var browser: GrantState = .notAllowed
    /// 0 accessibility, 1 screen recording, 2 browser, 3 ready.
    var step = 0

    func grant(_ kind: PermissionKind) -> GrantState {
        switch kind {
        case .accessibility: return accessibility
        case .screenRecording: return screenRecording
        case .browser: return browser
        }
    }
    var requiredDone: Bool { accessibility == .allowed && screenRecording == .allowed }

    static let fresh = SetupState()
    static let halfway = SetupState(accessibility: .allowed, screenRecording: .waiting, step: 1)
    static let browserStep = SetupState(accessibility: .allowed, screenRecording: .allowed, step: 2)
    static let ready = SetupState(accessibility: .allowed, screenRecording: .allowed, browser: .allowed, step: 3)
}

// MARK: Shared views

/// A System Settings-style glyph tile. Liquid Glass: a lit gradient with a soft inner highlight;
/// 14/15: the flatter Sequoia gradient.
struct PermissionGlyph: View {
    let symbol: String
    let tint: Color
    var size: CGFloat = 28
    @Environment(\.designGeneration) private var generation

    var body: some View {
        let radius = size * (generation == .liquidGlass ? 0.30 : 0.24)
        ZStack {
            RoundedRectangle(cornerRadius: radius, style: .continuous)
                .fill(LinearGradient(colors: [tint.blend(with: .white, by: 0.18), tint.blend(with: .black, by: 0.12)], startPoint: .top, endPoint: .bottom))
            if generation == .liquidGlass {
                RoundedRectangle(cornerRadius: radius, style: .continuous)
                    .strokeBorder(LinearGradient(colors: [.white.opacity(0.55), .white.opacity(0.05), .white.opacity(0.25)], startPoint: .topLeading, endPoint: .bottomTrailing), lineWidth: max(0.5, size / 40))
            }
            Image(systemName: symbol)
                .font(.system(size: size * 0.52, weight: .semibold))
                .foregroundStyle(.white)
                .shadow(color: .black.opacity(0.15), radius: size / 40, y: size / 60)
        }
        .frame(width: size, height: size)
    }
}

/// The tile for the browser row uses the detected browser's real icon.
struct BrowserGlyph: View {
    var size: CGFloat = 28
    var body: some View { AppIconView(path: Sample.path("Google Chrome"), size: size * 1.12).frame(width: size, height: size) }
}

struct GlyphFor: View {
    let kind: PermissionKind
    var size: CGFloat = 28
    var body: some View {
        if kind == .browser { BrowserGlyph(size: size) } else { PermissionGlyph(symbol: kind.symbol, tint: kind.tint, size: size) }
    }
}

struct StatusLabel: View {
    let state: GrantState
    var body: some View {
        HStack(spacing: 5) {
            if state == .waiting || state == .checking {
                ProgressView().controlSize(.small).scaleEffect(0.7).frame(width: 14, height: 14)
            } else {
                Image(systemName: state.symbol).foregroundStyle(state.color)
            }
            Text(state.label).foregroundStyle(state == .allowed ? Color.primary : Color.secondary)
        }
        .font(.system(size: 12, weight: .medium))
    }
}

/// The app icon users drag into the Privacy list. The product keeps PermissionAppIcon (a real
/// NSDraggingSource that vends the installed bundle URL); this is its visual.
struct DragAppIcon: View {
    var size: CGFloat = 56
    var lift: Double = 0
    var body: some View {
        Image(nsImage: ProductIcon.image)
            .resizable().interpolation(.high)
            .frame(width: size, height: size)
            .shadow(color: .black.opacity(0.18 + 0.12 * lift), radius: 4 + 8 * lift, y: 2 + 6 * lift)
            .scaleEffect(1 + 0.06 * lift)
            .offset(y: -4 * lift)
    }
}

// MARK: Button styles per generation

extension View {
    /// The window's primary action: glass prominent on macOS 26+, bordered prominent before.
    @ViewBuilder func primaryAction(_ large: Bool = true) -> some View {
        modifier(PrimaryActionStyle(large: large))
    }
    @ViewBuilder func secondaryAction(_ large: Bool = true) -> some View {
        modifier(SecondaryActionStyle(large: large))
    }
}

struct PrimaryActionStyle: ViewModifier {
    let large: Bool
    @Environment(\.designGeneration) private var generation
    @Environment(\.glassSnapshotPass) private var pass
    func body(content: Content) -> some View {
        let sized = content.controlSize(large ? .large : .regular)
        if #available(macOS 26.0, *), generation == .liquidGlass, case .live = pass {
            sized.buttonStyle(.glassProminent)
        } else if generation == .liquidGlass {
            // Offscreen stand-in for .glassProminent: the same capsule, tinted.
            sized.buttonStyle(.borderedProminent).buttonBorderShape(.capsule)
        } else {
            sized.buttonStyle(.borderedProminent)
        }
    }
}

struct SecondaryActionStyle: ViewModifier {
    let large: Bool
    @Environment(\.designGeneration) private var generation
    @Environment(\.glassSnapshotPass) private var pass
    func body(content: Content) -> some View {
        let sized = content.controlSize(large ? .large : .regular)
        if #available(macOS 26.0, *), generation == .liquidGlass, case .live = pass {
            sized.buttonStyle(.glass)
        } else if generation == .liquidGlass {
            sized.buttonStyle(.bordered).buttonBorderShape(.capsule)
        } else {
            sized.buttonStyle(.bordered)
        }
    }
}

extension Color {
    /// Mixes toward another colour (like macOS 15 Color.mix, available on 14).
    func blend(with other: Color, by amount: Double) -> Color {
        let a = NSColor(self).usingColorSpace(.sRGB) ?? .gray
        let b = NSColor(other).usingColorSpace(.sRGB) ?? .gray
        return Color(.sRGB, red: Double(a.redComponent + (b.redComponent - a.redComponent) * amount),
                     green: Double(a.greenComponent + (b.greenComponent - a.greenComponent) * amount),
                     blue: Double(a.blueComponent + (b.blueComponent - a.blueComponent) * amount), opacity: Double(a.alphaComponent))
    }
}
