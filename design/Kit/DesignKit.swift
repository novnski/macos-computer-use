import AppKit
import SwiftUI

// Shared design kit for the Phase 1 prototypes (design/README.md). Everything here is meant to move
// into native/ unchanged when a design is chosen, except the snapshot branches, which only the
// offscreen renderer in design/Render turns on.

// MARK: Design generation

/// Which macOS design language a surface follows. Liquid Glass on macOS 26 and later; the
/// Sonoma/Sequoia vocabulary (materials, vibrancy, bordered controls) on 14 and 15.
enum DesignGeneration: String, Sendable {
    case liquidGlass, legacy

    /// What the running system supports. The product always uses this value.
    static var current: DesignGeneration {
        if #available(macOS 26.0, *) { return .liquidGlass }
        return .legacy
    }
}

private struct DesignGenerationKey: EnvironmentKey {
    static let defaultValue = DesignGeneration.current
}

extension EnvironmentValues {
    var designGeneration: DesignGeneration {
        get { self[DesignGenerationKey.self] }
        set { self[DesignGenerationKey.self] = newValue }
    }
}

// MARK: Glass surfaces

/// How strong a glass or material surface is. `regular` is the default control/panel glass,
/// `clear` is the high-transparency variant used over rich content (HUDs over wallpaper),
/// `chrome` is a sidebar or toolbar pane.
enum GlassWeight: Sendable { case clear, regular, chrome }

/// The offscreen renderer cannot run the system's glass compositor (ImageRenderer and cacheDisplay
/// drop `glassEffect` and never blur materials). It renders twice instead: first with every glass
/// surface hidden to capture what lies behind, then with each surface sampling a blurred copy of
/// that capture. Live code never sets this.
enum GlassSnapshotPass {
    case live
    case backdrop
    case composite(GlassBackdrop)
}

struct GlassBackdrop {
    /// Blurred copies of the first pass at increasing radii, same size as the canvas.
    let light: CGImage
    let regular: CGImage
    let heavy: CGImage
    let scale: CGFloat
    let canvas: CGSize
}

private struct GlassSnapshotPassKey: EnvironmentKey {
    static let defaultValue = GlassSnapshotPass.live
}

extension EnvironmentValues {
    var glassSnapshotPass: GlassSnapshotPass {
        get { self[GlassSnapshotPassKey.self] }
        set { self[GlassSnapshotPassKey.self] = newValue }
    }
}

enum Snapshot {
    /// The coordinate space of the whole snapshot canvas (window frame or desktop).
    static let space = "design.snapshot.canvas"
}

extension View {
    /// A Liquid Glass surface on macOS 26+, the matching material on 14/15.
    func glassSurface<S: InsettableShape>(_ shape: S, weight: GlassWeight = .regular, tint: Color? = nil, interactive: Bool = false, legacyMaterial: Material = .regularMaterial) -> some View {
        modifier(GlassSurfaceModifier(shape: shape, weight: weight, tint: tint, interactive: interactive, legacyMaterial: legacyMaterial))
    }
}

struct GlassSurfaceModifier<S: InsettableShape>: ViewModifier {
    let shape: S
    let weight: GlassWeight
    let tint: Color?
    let interactive: Bool
    let legacyMaterial: Material
    @Environment(\.designGeneration) private var generation
    @Environment(\.glassSnapshotPass) private var pass
    @Environment(\.colorScheme) private var scheme

    func body(content: Content) -> some View {
        switch pass {
        case .backdrop:
            content.hidden()
        case .composite(let backdrop):
            content.background(SimulatedGlass(shape: shape, weight: weight, tint: tint, backdrop: backdrop, generation: generation))
        case .live:
            live(content)
        }
    }

    @ViewBuilder private func live(_ content: Content) -> some View {
        if #available(macOS 26.0, *), generation == .liquidGlass {
            content.glassEffect(glass, in: shape)
        } else {
            content
                .background(legacyMaterial, in: shape)
                .overlay(shape.strokeBorder(Color.primary.opacity(scheme == .dark ? 0.16 : 0.08), lineWidth: 0.5))
        }
    }

    @available(macOS 26.0, *)
    private var glass: Glass {
        var glass: Glass = weight == .clear ? .clear : .regular
        if let tint { glass = glass.tint(tint) }
        if interactive { glass = glass.interactive() }
        return glass
    }
}

/// The offscreen stand-in for glass: blurred backdrop, a luminosity tint, a specular rim on
/// macOS 26+, a hairline and a heavier frost on 14/15.
struct SimulatedGlass<S: InsettableShape>: View {
    let shape: S
    let weight: GlassWeight
    let tint: Color?
    let backdrop: GlassBackdrop
    let generation: DesignGeneration
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        GeometryReader { geometry in
            let frame = geometry.frame(in: .named(Snapshot.space))
            ZStack {
                Image(decorative: image, scale: backdrop.scale)
                    .resizable()
                    .frame(width: backdrop.canvas.width, height: backdrop.canvas.height)
                    .offset(x: -frame.minX, y: -frame.minY)
                    .frame(width: frame.width, height: frame.height, alignment: .topLeading)
                Rectangle().fill(wash)
                if let tint { Rectangle().fill(tint.opacity(generation == .liquidGlass ? 0.30 : 0.22)) }
                if generation == .liquidGlass {
                    // Edge lensing: a brighter, slightly milky band just inside the rim.
                    shape.inset(by: 1.5).strokeBorder(Color.white.opacity(scheme == .dark ? 0.04 : 0.14), lineWidth: 3)
                }
            }
            .clipShape(shape)
            .overlay(rim)
            .compositingGroup()
            .shadow(color: .black.opacity(scheme == .dark ? 0.32 : (generation == .liquidGlass ? 0.10 : 0.12)), radius: weight == .chrome ? 3 : 7, y: weight == .chrome ? 1 : 3)
        }
    }

    private var image: CGImage {
        switch (generation, weight) {
        case (.legacy, _): return backdrop.heavy
        case (_, .clear): return backdrop.light
        case (_, .regular): return backdrop.regular
        case (_, .chrome): return backdrop.heavy
        }
    }

    private var wash: Color {
        let dark = scheme == .dark
        switch (generation, weight) {
        case (.legacy, _): return dark ? Color(white: 0.12).opacity(0.72) : Color(white: 0.97).opacity(0.72)
        case (_, .clear): return dark ? Color.black.opacity(0.18) : Color.white.opacity(0.10)
        case (_, .regular): return dark ? Color(white: 0.10).opacity(0.42) : Color.white.opacity(0.42)
        case (_, .chrome): return dark ? Color(white: 0.17).opacity(0.72) : Color(white: 0.955).opacity(0.86)
        }
    }

    @ViewBuilder private var rim: some View {
        if generation == .liquidGlass {
            shape.strokeBorder(
                LinearGradient(stops: [
                    .init(color: .white.opacity(scheme == .dark ? 0.42 : 0.95), location: 0),
                    .init(color: .white.opacity(scheme == .dark ? 0.08 : 0.25), location: 0.45),
                    .init(color: .white.opacity(scheme == .dark ? 0.22 : 0.55), location: 1),
                ], startPoint: .topLeading, endPoint: .bottomTrailing),
                lineWidth: 1)
        } else {
            shape.strokeBorder(Color.primary.opacity(scheme == .dark ? 0.2 : 0.1), lineWidth: 0.5)
        }
    }
}

// MARK: Session colors

/// Session colors for cursors, notices and timeline rows. The first live session may use the
/// wallpaper-derived color; later sessions take the next palette entry not in use. Every entry is
/// readable with a white rim on light and dark content.
enum SessionPalette {
    static let colors: [Color] = [
        Color(red: 0.16, green: 0.47, blue: 1.00),  // blue
        Color(red: 0.69, green: 0.32, blue: 0.95),  // purple
        Color(red: 1.00, green: 0.42, blue: 0.24),  // orange
        Color(red: 0.10, green: 0.72, blue: 0.55),  // green
        Color(red: 0.98, green: 0.27, blue: 0.53),  // pink
        Color(red: 0.05, green: 0.68, blue: 0.85),  // teal
    ]
    /// A wallpaper-derived sample used in renders (a warm coral from the generated wallpaper).
    static let wallpaperSample = Color(red: 0.96, green: 0.45, blue: 0.40)
}

// MARK: Sample content for prototypes

struct SampleSession: Identifiable {
    let id: String
    let client: String
    let color: Color
    let app: String
    let appPath: String
    let activity: String
}

enum Sample {
    static let sessions: [SampleSession] = [
        .init(id: "s1", client: "Claude", color: SessionPalette.wallpaperSample, app: "Safari", appPath: "/Applications/Safari.app", activity: "Typing…"),
        .init(id: "s2", client: "Codex", color: SessionPalette.colors[1], app: "TextEdit", appPath: "/System/Applications/TextEdit.app", activity: "Clicking “Format”"),
        .init(id: "s3", client: "Cursor", color: SessionPalette.colors[3], app: "Notes", appPath: "/System/Applications/Notes.app", activity: "Scrolling"),
    ]

    @MainActor static func icon(_ path: String) -> NSImage { NSWorkspace.shared.icon(forFile: path) }
    static let apps: [(name: String, path: String)] = [
        ("Safari", "/Applications/Safari.app"), ("TextEdit", "/System/Applications/TextEdit.app"),
        ("Notes", "/System/Applications/Notes.app"), ("Mail", "/System/Applications/Mail.app"),
        ("Calendar", "/System/Applications/Calendar.app"), ("Finder", "/System/Library/CoreServices/Finder.app"),
        ("Passwords", "/System/Applications/Passwords.app"), ("Terminal", "/System/Applications/Utilities/Terminal.app"),
        ("Google Chrome", "/Applications/Google Chrome.app"), ("System Settings", "/System/Applications/System Settings.app"),
        ("Messages", "/System/Applications/Messages.app"), ("Preview", "/System/Applications/Preview.app"),
    ]
    static func path(_ app: String) -> String { apps.first { $0.name == app }?.path ?? "/System/Applications/TextEdit.app" }
}

/// The app's own icon, loaded from the rendered icon of the chosen design (1A in prototypes).
enum ProductIcon {
    nonisolated(unsafe) static var image: NSImage = NSImage(systemSymbolName: "cursorarrow", accessibilityDescription: nil) ?? NSImage()
}

// MARK: Small shared views

/// A soft round glow. (Offscreen rendering drops SwiftUI's blur, so glows are radial gradients.)
struct Glow: View {
    let color: Color
    var diameter: CGFloat = 160
    var body: some View {
        Circle()
            .fill(RadialGradient(colors: [color, color.opacity(0)], center: .center, startRadius: 0, endRadius: diameter / 2))
            .frame(width: diameter, height: diameter)
    }
}

struct AppIconView: View {
    let path: String
    var size: CGFloat = 20
    var body: some View {
        Image(nsImage: Sample.icon(path)).resizable().interpolation(.high).frame(width: size, height: size)
    }
}

/// A small disc in the session colour carrying the dart: the session's avatar in notices.
struct SessionAvatar: View {
    let color: Color
    var size: CGFloat = 22
    var finished = false
    var body: some View {
        ZStack {
            Circle().fill(finished ? Color.green : color)
            if finished {
                Image(systemName: "checkmark").font(.system(size: size * 0.48, weight: .bold)).foregroundStyle(.white)
            } else {
                PolygonShape(polygon: PointerArt.dart, centered: true).fill(.white).frame(width: size * 0.36, height: size * 0.5).offset(x: size * 0.03)
            }
        }
        .frame(width: size, height: size)
    }
}

/// A keycap row such as ⌃⌥⌘. used for the Stop shortcut.
struct KeyCaps: View {
    let keys: [String]
    var size: CGFloat = 11
    var dark = false
    var body: some View {
        HStack(spacing: 2) {
            ForEach(Array(keys.enumerated()), id: \.offset) { _, key in
                Text(key)
                    .font(.system(size: size, weight: .semibold, design: .rounded))
                    .frame(minWidth: size + 6, minHeight: size + 6)
                    .background(RoundedRectangle(cornerRadius: 4, style: .continuous).fill(dark ? Color.white.opacity(0.16) : Color.primary.opacity(0.08)))
                    .overlay(RoundedRectangle(cornerRadius: 4, style: .continuous).strokeBorder(dark ? Color.white.opacity(0.18) : Color.primary.opacity(0.12), lineWidth: 0.5))
            }
        }
    }
}

extension Color {
    /// Text that stays readable on top of a session color.
    static func readable(on color: Color) -> Color {
        guard let rgb = NSColor(color).usingColorSpace(.sRGB) else { return .white }
        let luminance = 0.2126 * rgb.redComponent + 0.7152 * rgb.greenComponent + 0.0722 * rgb.blueComponent
        return luminance > 0.62 ? .black : .white
    }
}
