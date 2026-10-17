import AppKit
import SwiftUI

// SwiftUI building blocks for the worker's windows (Settings, Timeline overview, setup scenes):
// Liquid Glass on macOS 26+, the Sonoma/Sequoia materials on 14/15, chosen at run time.

enum DesignGeneration {
    case liquidGlass, legacy
    static var current: DesignGeneration {
        #if compiler(>=6.2)
        if #available(macOS 26.0, *) { return .liquidGlass }
        #endif
        return .legacy
    }
}

enum GlassWeight { case clear, regular }

extension View {
    /// A Liquid Glass surface on macOS 26+, the matching material on 14/15.
    func glassSurface<S: InsettableShape>(_ shape: S, weight: GlassWeight = .regular, legacyMaterial: Material = .regularMaterial) -> some View {
        modifier(GlassSurfaceModifier(shape: shape, weight: weight, legacyMaterial: legacyMaterial))
    }
}

struct GlassSurfaceModifier<S: InsettableShape>: ViewModifier {
    let shape: S
    let weight: GlassWeight
    let legacyMaterial: Material
    @Environment(\.colorScheme) private var scheme
    @ViewBuilder func body(content: Content) -> some View {
        #if compiler(>=6.2)
        if #available(macOS 26.0, *) {
            content.glassEffect(weight == .clear ? .clear : .regular, in: shape)
        } else {
            legacy(content)
        }
        #else
        legacy(content)
        #endif
    }
    private func legacy(_ content: Content) -> some View {
        content
            .background(legacyMaterial, in: shape)
            .overlay(shape.strokeBorder(Color.primary.opacity(scheme == .dark ? 0.16 : 0.08), lineWidth: 0.5))
    }
}

/// A rounded group of controls, the cards of the Settings and Timeline windows.
struct InterfaceCard<Content: View>: View {
    let title: String
    var symbol: String? = nil
    @ViewBuilder var content: Content
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        let glass = DesignGeneration.current == .liquidGlass
        VStack(alignment: .leading, spacing: 12) {
            if !title.isEmpty {
                HStack(spacing: 6) {
                    if let symbol { Image(systemName: symbol).foregroundStyle(.secondary) }
                    Text(title).font(.system(size: 13, weight: .semibold))
                }
            }
            content
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .background(RoundedRectangle(cornerRadius: glass ? 18 : 10, style: .continuous)
            .fill(glass ? Color.primary.opacity(scheme == .dark ? 0.06 : 0.035) : Color(nsColor: .controlBackgroundColor).opacity(scheme == .dark ? 0.55 : 1)))
        .overlay(RoundedRectangle(cornerRadius: glass ? 18 : 10, style: .continuous).strokeBorder(Color.primary.opacity(glass ? 0.04 : 0.1), lineWidth: 0.5))
    }
}

struct InterfaceRow<Trailing: View>: View {
    let title: String
    @ViewBuilder var trailing: Trailing
    var body: some View {
        HStack { Text(title).font(.system(size: 12.5)); Spacer(); trailing }
    }
}

/// A coloured symbol tile like System Settings' row icons.
struct SymbolTile: View {
    let symbol: String
    let tint: Color
    var size: CGFloat = 22
    var body: some View {
        let glass = DesignGeneration.current == .liquidGlass
        ZStack {
            RoundedRectangle(cornerRadius: size * (glass ? 0.30 : 0.24), style: .continuous)
                .fill(LinearGradient(colors: [tint.opacity(0.85), tint], startPoint: .top, endPoint: .bottom))
            Image(systemName: symbol).font(.system(size: size * 0.52, weight: .semibold)).foregroundStyle(.white)
        }
        .frame(width: size, height: size)
    }
}

struct KeyCaps: View {
    let keys: [String]
    var size: CGFloat = 11
    var body: some View {
        HStack(spacing: 2) {
            ForEach(Array(keys.enumerated()), id: \.offset) { _, key in
                Text(key)
                    .font(.system(size: size, weight: .semibold, design: .rounded))
                    .frame(minWidth: size + 6, minHeight: size + 6)
                    .background(RoundedRectangle(cornerRadius: 4, style: .continuous).fill(Color.primary.opacity(0.08)))
                    .overlay(RoundedRectangle(cornerRadius: 4, style: .continuous).strokeBorder(Color.primary.opacity(0.12), lineWidth: 0.5))
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Control Option Command Period")
    }
}

/// The agent dart as a SwiftUI shape.
struct DartShape: Shape {
    var centered = false
    func path(in rect: CGRect) -> Path { Path(PointerArt.dart.path(in: rect, anchorTopLeft: !centered)) }
}

/// A session's avatar: a disc in its cursor colour carrying the dart.
struct SessionAvatar: View {
    let color: Color
    var size: CGFloat = 22
    var body: some View {
        ZStack {
            Circle().fill(color)
            DartShape(centered: true).fill(.white).frame(width: size * 0.36, height: size * 0.5).offset(x: size * 0.03)
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// The 5B cursor as Settings previews it: a tinted dart with a white rim and the name capsule.
struct CursorPreview: View {
    let color: Color
    var scale: CGFloat = 1
    var label: String?
    var thinking = false
    var body: some View {
        let s = 24 * scale
        ZStack(alignment: .topLeading) {
            if thinking {
                Circle().strokeBorder(color.opacity(0.55), lineWidth: 2).frame(width: s * 1.1, height: s * 1.1).offset(x: -s * 0.55, y: -s * 0.55)
            }
            DartShape()
                .fill(LinearGradient(colors: [color.opacity(0.75), color], startPoint: .topLeading, endPoint: .bottomTrailing))
                .overlay(DartShape().stroke(.white, style: StrokeStyle(lineWidth: 2, lineJoin: .round)))
                .frame(width: s * 0.72, height: s)
                .shadow(color: color.opacity(0.45), radius: 5, y: 2)
                .shadow(color: .black.opacity(0.25), radius: 2, y: 1)
            if let label {
                HStack(spacing: 5) {
                    Circle().fill(color).frame(width: 7, height: 7)
                    Text(label).font(.system(size: 11, weight: .semibold))
                }
                .padding(.horizontal, 8).frame(height: 21)
                .glassSurface(Capsule(), weight: .regular, legacyMaterial: .regularMaterial)
                .fixedSize()
                .offset(x: s * 0.62, y: s * 0.8)
            }
        }
        .frame(width: s, height: s, alignment: .topLeading)
        .accessibilityHidden(true)
    }
}

/// Chips that wrap onto lines.
struct FlowLayout: Layout {
    var spacing: CGFloat = 6
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? 400
        var x: CGFloat = 0, y: CGFloat = 0, line: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(.unspecified)
            if x + size.width > width, x > 0 { x = 0; y += line + spacing; line = 0 }
            x += size.width + spacing
            line = max(line, size.height)
        }
        return CGSize(width: width, height: y + line)
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX, y = bounds.minY, line: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(.unspecified)
            if x + size.width > bounds.maxX, x > bounds.minX { x = bounds.minX; y += line + spacing; line = 0 }
            view.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + spacing
            line = max(line, size.height)
        }
    }
}

/// A soft round glow (no blur filter: a radial gradient).
struct Glow: View {
    let color: Color
    var diameter: CGFloat = 160
    var body: some View {
        Circle()
            .fill(RadialGradient(colors: [color, color.opacity(0)], center: .center, startRadius: 0, endRadius: diameter / 2))
            .frame(width: diameter, height: diameter)
    }
}
