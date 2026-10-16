import AppKit
import SwiftUI

// Custom controls shared by the Settings designs: they draw what a setting does instead of
// describing it (cursor styles, colours, notice position).

/// One agent cursor as Settings previews it.
struct CursorSample: View {
    let style: CursorStyle
    var color: Color = SessionPalette.colors[0]
    var size: CGFloat = 26
    var label: String? = nil
    var thinking = false
    var body: some View {
        ZStack(alignment: .topLeading) {
            if thinking {
                Circle().strokeBorder(color.opacity(0.5), lineWidth: 2).frame(width: size * 1.05, height: size * 1.05).offset(x: -size * 0.32, y: -size * 0.32)
            }
            PolygonShape(polygon: style.polygon)
                .fill(style == .classic ? Color.black : color)
                .overlay(PolygonShape(polygon: style.polygon).stroke(.white, style: StrokeStyle(lineWidth: max(1.4, size / 13), lineJoin: .round)))
                .frame(width: style == .classic ? size * 0.64 : size * 0.72, height: size)
                .shadow(color: .black.opacity(0.28), radius: size / 14, y: size / 22)
            if let label {
                Text(label)
                    .font(.system(size: max(9, size * 0.42), weight: .semibold))
                    .foregroundStyle(Color.readable(on: color))
                    .padding(.horizontal, size * 0.28).padding(.vertical, size * 0.09)
                    .background(style == .pin ? AnyShapeStyle(color) : AnyShapeStyle(color))
                    .clipShape(style == .pin ? AnyShape(UnevenRoundedRectangle(topLeadingRadius: 2, bottomLeadingRadius: size * 0.4, bottomTrailingRadius: size * 0.4, topTrailingRadius: size * 0.4)) : AnyShape(Capsule()))
                    .overlay((style == .pin ? AnyShape(UnevenRoundedRectangle(topLeadingRadius: 2, bottomLeadingRadius: size * 0.4, bottomTrailingRadius: size * 0.4, topTrailingRadius: size * 0.4)) : AnyShape(Capsule())).stroke(.white.opacity(0.9), lineWidth: 1))
                    .fixedSize()
                    .offset(x: style == .pin ? size * 0.55 : size * 0.62, y: style == .pin ? size * 0.70 : size * 0.86)
            }
        }
        .frame(width: size, height: size, alignment: .topLeading)
    }
}

/// Three cards: Dart, Arrow, Name tag.
struct CursorStylePicker: View {
    @Binding var selection: CursorStyle
    var color: Color = SessionPalette.colors[0]
    @Environment(\.designGeneration) private var generation
    var body: some View {
        HStack(spacing: 10) {
            ForEach(CursorStyle.allCases) { style in
                let selected = style == selection
                VStack(spacing: 8) {
                    ZStack {
                        RoundedRectangle(cornerRadius: generation == .liquidGlass ? 12 : 7, style: .continuous)
                            .fill(LinearGradient(colors: [Color(red: 0.86, green: 0.91, blue: 0.99), Color(red: 0.97, green: 0.88, blue: 0.90)], startPoint: .topLeading, endPoint: .bottomTrailing))
                        CursorSample(style: style, color: color, size: 26, label: "Claude").offset(x: -14, y: -8)
                    }
                    .frame(width: 112, height: 70)
                    .overlay(RoundedRectangle(cornerRadius: generation == .liquidGlass ? 12 : 7, style: .continuous).strokeBorder(selected ? Color.accentColor : Color.primary.opacity(0.12), lineWidth: selected ? 3 : 0.5))
                    Text(style.title).font(.system(size: 12, weight: selected ? .semibold : .regular))
                }
            }
        }
        .padding(.vertical, 4)
    }
}

/// The session colours, with the wallpaper sample first.
struct ColorSwatches: View {
    let mode: CursorColorMode
    var body: some View {
        HStack(spacing: 7) {
            ForEach(Array(swatches.enumerated()), id: \.offset) { index, color in
                ZStack {
                    Circle().fill(color).frame(width: 18, height: 18)
                    Circle().strokeBorder(.white, lineWidth: 1.5).frame(width: 18, height: 18)
                    if index == 0 { Circle().strokeBorder(Color.accentColor, lineWidth: 2).frame(width: 24, height: 24) }
                }
                .frame(width: 24, height: 24)
            }
        }
    }
    var swatches: [Color] {
        switch mode {
        case .wallpaper: return [SessionPalette.wallpaperSample] + Array(SessionPalette.colors.prefix(4))
        case .accent: return [Color.accentColor] + Array(SessionPalette.colors.dropFirst().prefix(4))
        case .palette: return Array(SessionPalette.colors.prefix(5))
        }
    }
}

/// A miniature screen with the four notice positions; the selected one shows the notice.
struct NoticePositionPicker: View {
    @Binding var selection: NoticePosition
    var width: CGFloat = 260
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        let height = width * 0.62
        ZStack(alignment: .topLeading) {
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(LinearGradient(colors: scheme == .dark ? [Color(red: 0.12, green: 0.14, blue: 0.32), Color(red: 0.30, green: 0.14, blue: 0.36)] : [Color(red: 0.62, green: 0.76, blue: 0.98), Color(red: 0.95, green: 0.80, blue: 0.84)], startPoint: .topLeading, endPoint: .bottomTrailing))
            Rectangle().fill(.white.opacity(scheme == .dark ? 0.08 : 0.35)).frame(height: 7)
            // A target window.
            RoundedRectangle(cornerRadius: 5, style: .continuous).fill(scheme == .dark ? Color(white: 0.22) : .white)
                .frame(width: width * 0.46, height: height * 0.46)
                .shadow(color: .black.opacity(0.2), radius: 4, y: 2)
                .offset(x: width * 0.12, y: height * 0.34)
            ForEach(NoticePosition.allCases) { position in
                let spot = frame(position, width: width, height: height)
                let selected = position == selection
                Capsule()
                    .fill(selected ? Color.black.opacity(0.78) : Color.white.opacity(0.0001))
                    .overlay(Capsule().strokeBorder(selected ? Color.white.opacity(0.4) : Color.white.opacity(0.85), style: StrokeStyle(lineWidth: 1.2, dash: selected ? [] : [3, 2])))
                    .overlay(alignment: .leading) {
                        if selected { Circle().fill(SessionPalette.wallpaperSample).frame(width: 5, height: 5).padding(.leading, 5) }
                    }
                    .frame(width: spot.width, height: spot.height)
                    .offset(x: spot.minX, y: spot.minY)
            }
        }
        .frame(width: width, height: height)
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Color.primary.opacity(0.15), lineWidth: 0.5))
    }

    func frame(_ position: NoticePosition, width: CGFloat, height: CGFloat) -> CGRect {
        let w = width * 0.30, h: CGFloat = 11
        switch position {
        case .topCenter: return CGRect(x: (width - w) / 2, y: 12, width: w, height: h)
        case .topRight: return CGRect(x: width - w - 8, y: 12, width: w, height: h)
        case .bottomCenter: return CGRect(x: (width - w) / 2, y: height - h - 10, width: w, height: h)
        case .nearWindow: return CGRect(x: width * 0.12 + (width * 0.46 - w * 0.8) / 2, y: height * 0.34 + 6, width: w * 0.8, height: h)
        }
    }
}

/// The section symbol tile used by the sidebar and headers.
struct PaneGlyph: View {
    let pane: SettingsPane
    var size: CGFloat = 22
    var body: some View { PermissionGlyph(symbol: pane.symbol, tint: pane.tint, size: size) }
}

/// A large System Settings-style header at the top of a pane.
struct PaneHeader: View {
    let pane: SettingsPane
    let text: String
    var body: some View {
        VStack(spacing: 8) {
            PaneGlyph(pane: pane, size: 50)
            Text(pane.title).font(.system(size: 17, weight: .bold))
            Text(text).font(.system(size: 12)).foregroundStyle(.secondary).multilineTextAlignment(.center).frame(maxWidth: 380)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 6)
    }
}

/// The +/− control under a list, in each generation's style.
struct AddRemoveBar: View {
    var addTitle = "Add"
    @Environment(\.designGeneration) private var generation
    var body: some View {
        HStack(spacing: 8) {
            if generation == .liquidGlass {
                Button { } label: { Image(systemName: "plus").frame(width: 14) }.secondaryAction(false)
                Button { } label: { Image(systemName: "minus").frame(width: 14) }.secondaryAction(false)
            } else {
                ControlGroup {
                    Button { } label: { Image(systemName: "plus") }
                    Button { } label: { Image(systemName: "minus") }
                }
                .frame(width: 56)
            }
            Spacer()
        }
    }
}
