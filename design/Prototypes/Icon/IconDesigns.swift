import AppKit
import SwiftUI

// 1A/1B/1C app icons. One geometry per design feeds both outputs:
//  - an Icon Composer document (design/Icons/<id>.icon: SVG layers + icon.json) that actool
//    compiles into the macOS 26+ Liquid Glass icon with Default, Dark, Tinted and Clear looks;
//  - a hand-drawn Big Sur-style fallback for macOS 14/15 (squircle, depth, drop shadow), which
//    replaces scripts/icon.swift's AppIcon.icns.
// Canvas: 1024 × 1024 points; the macOS icon shape fills the canvas.

struct IconLayer {
    let name: String
    let svg: String
    var glass = true
    var opacity: Double? = nil
    /// Layers hidden in the tinted and clear looks (decorative colour the tint would flatten).
    var hiddenWhenTinted = false
    var darkSVG: String? = nil
}

struct IconGroup {
    let name: String
    let layers: [IconLayer]
    var shadow = "neutral"
    var shadowOpacity = 0.5
    var translucency: Double? = nil
    var specular = true
}

struct IconDocument {
    let id: String
    let title: String
    let rationale: String
    let fillLight: String
    let fillDark: String
    let groups: [IconGroup]  // top-most first

    func write(to directory: URL) throws {
        let bundle = directory.appendingPathComponent("\(id).icon")
        let assets = bundle.appendingPathComponent("Assets")
        try? FileManager.default.removeItem(at: bundle)
        try FileManager.default.createDirectory(at: assets, withIntermediateDirectories: true)
        var groupsJSON: [[String: Any]] = []
        for group in groups {
            var layersJSON: [[String: Any]] = []
            for layer in group.layers {
                let file = "\(layer.name).svg"
                try layer.svg.write(to: assets.appendingPathComponent(file), atomically: true, encoding: .utf8)
                var entry: [String: Any] = ["name": layer.name, "glass": layer.glass]
                if let dark = layer.darkSVG {
                    let darkFile = "\(layer.name)-dark.svg"
                    try dark.write(to: assets.appendingPathComponent(darkFile), atomically: true, encoding: .utf8)
                    entry["image-name-specializations"] = [["value": file], ["appearance": "dark", "value": darkFile]]
                } else {
                    entry["image-name"] = file
                }
                if let opacity = layer.opacity { entry["opacity"] = opacity }
                if layer.hiddenWhenTinted {
                    entry["hidden-specializations"] = [["value": false], ["appearance": "tinted", "value": true]]
                }
                layersJSON.append(entry)
            }
            var groupJSON: [String: Any] = [
                "name": group.name, "layers": layersJSON,
                "shadow": ["kind": group.shadow, "opacity": group.shadowOpacity],
                "specular": group.specular,
            ]
            if let translucency = group.translucency { groupJSON["translucency"] = ["enabled": true, "value": translucency] }
            groupsJSON.append(groupJSON)
        }
        let json: [String: Any] = [
            "fill-specializations": [
                ["value": ["automatic-gradient": fillLight]],
                ["appearance": "dark", "value": ["automatic-gradient": fillDark]],
            ],
            "groups": groupsJSON,
            "supported-platforms": ["squares": ["macOS"]],
        ]
        let data = try JSONSerialization.data(withJSONObject: json, options: [.prettyPrinted, .sortedKeys])
        try data.write(to: bundle.appendingPathComponent("icon.json"))
    }
}

enum IconArt {
    static func svg(_ body: String, defs: String = "") -> String {
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"1024\" height=\"1024\" viewBox=\"0 0 1024 1024\">" + (defs.isEmpty ? "" : "<defs>\(defs)</defs>") + body + "</svg>"
    }
    static func pathData(_ polygon: RoundedPolygon, _ rect: CGRect) -> String { polygon.path(in: rect).svgPathData }
    static func q(_ v: CGFloat) -> String { String(format: "%.1f", v) }

    // MARK: 1A · Agent Cursor
    // The product's own agent cursor as a glass object over a vivid blue field, with the mint
    // "thinking" ring it shows between actions. Bold, readable at 16 px, unmistakably a pointer.
    static let cursorRectA = CGRect(x: 392, y: 300, width: 400, height: 566)
    static var ringCenterA: CGPoint { PointerArt.dart.point(PointerArt.dart.points[0], in: cursorRectA) }
    static let ringRadiusA: CGFloat = 150
    static var a: IconDocument {
        let center = ringCenterA
        let ring = svg("<circle cx='\(q(center.x))' cy='\(q(center.y))' r='\(q(ringRadiusA))' fill='none' stroke='#4DF0C0' stroke-width='42'/>")
        let cursor = svg("<path d='\(pathData(PointerArt.dart, cursorRectA))' fill='#FFFFFF'/>")
        return IconDocument(
            id: "1A", title: "Agent Cursor",
            rationale: "The agent cursor itself as a Liquid Glass object, with the mint thinking ring it wears between actions. Vivid and simple; reads at 16 px.",
            fillLight: "extended-srgb:0.17000,0.42000,1.00000,1.00000",
            fillDark: "extended-srgb:0.05000,0.09000,0.30000,1.00000",
            groups: [
                IconGroup(name: "Cursor", layers: [IconLayer(name: "Cursor", svg: cursor)], shadowOpacity: 0.55),
                IconGroup(name: "Thinking ring", layers: [IconLayer(name: "Ring", svg: ring)], shadow: "layer-color", shadowOpacity: 0.45, translucency: 0.15),
            ])
    }

    // MARK: 1B · Window & Click
    // A light utility icon in the family of Screenshot and Automator: a frosted window, a classic
    // arrow pressing its button, and the blue click ripple. Says "operates your apps" literally.
    static let windowRectB = CGRect(x: 150, y: 176, width: 650, height: 484)
    static let buttonRectB = CGRect(x: 480, y: 514, width: 236, height: 78)
    static let tipB = CGPoint(x: 646, y: 556)
    static let arrowRectB = CGRect(x: 646, y: 556, width: 210, height: 304)
    static let rippleB: [(radius: CGFloat, width: CGFloat, opacity: CGFloat)] = [(96, 14, 0.9), (160, 9, 0.45)]
    static var b: IconDocument {
        let w = windowRectB, b = buttonRectB
        func rect(_ r: CGRect, _ radius: CGFloat, _ fill: String) -> String {
            "<rect x='\(q(r.minX))' y='\(q(r.minY))' width='\(q(r.width))' height='\(q(r.height))' rx='\(q(radius))' fill='\(fill)'/>"
        }
        func dot(_ x: CGFloat, _ fill: String) -> String { "<circle cx='\(q(w.minX + x))' cy='\(q(w.minY + 66))' r='20' fill='\(fill)'/>" }
        let window = svg(rect(w, 76, "#FFFFFF"))
        let windowDark = svg(rect(w, 76, "#3A3D45"))
        let details = svg(dot(72, "#FF5F57") + dot(130, "#FEBC2E") + dot(188, "#28C840")
            + rect(CGRect(x: w.minX + 60, y: w.minY + 152, width: 380, height: 36), 18, "#B9BFCB")
            + rect(CGRect(x: w.minX + 60, y: w.minY + 220, width: 280, height: 36), 18, "#CDD2DB")
            + rect(b, b.height / 2, "#2F7BFF"))
        let ripple = svg(rippleB.map { "<circle cx='\(q(tipB.x))' cy='\(q(tipB.y))' r='\(q($0.radius))' fill='none' stroke='#2F7BFF' stroke-width='\(q($0.width))' stroke-opacity='\($0.opacity)'/>" }.joined())
        let arrowPath = pathData(PointerArt.classic, arrowRectB)
        let arrow = svg("<path d='\(arrowPath)' fill='#1D1D1F' stroke='#FFFFFF' stroke-width='22' stroke-linejoin='round'/>")
        let arrowDark = svg("<path d='\(arrowPath)' fill='#FFFFFF' stroke='#1D1D1F' stroke-width='22' stroke-linejoin='round'/>")
        return IconDocument(
            id: "1B", title: "Window & Click",
            rationale: "A light utility icon in the family of Screenshot and Automator: a frosted window, a classic arrow pressing its button, and a blue click ripple. Literal: it operates your apps.",
            fillLight: "extended-srgb:0.93000,0.95000,0.98000,1.00000",
            fillDark: "extended-srgb:0.16000,0.17000,0.20000,1.00000",
            groups: [
                IconGroup(name: "Arrow", layers: [IconLayer(name: "Arrow", svg: arrow, darkSVG: arrowDark)], shadowOpacity: 0.5),
                IconGroup(name: "Ripple", layers: [IconLayer(name: "Ripple", svg: ripple)], shadow: "none", shadowOpacity: 0, specular: false),
                IconGroup(name: "Window", layers: [
                    IconLayer(name: "Details", svg: details, glass: false),
                    IconLayer(name: "Window", svg: window, darkSVG: windowDark),
                ], shadowOpacity: 0.35, translucency: 0.2),
            ])
    }

    // MARK: 1C · Path
    // A pro-tool icon: graphite field, the agent cursor at the top left, and the eased path it just
    // travelled leaving from its tail as a glowing glass tube, with three action beats on it.
    static let cursorRectC = CGRect(x: 214, y: 172, width: 340, height: 486)
    /// The trail leaves from the cursor's notch (its tail) and sweeps to the lower right.
    static var trailC: (CGPoint, CGPoint, CGPoint, CGPoint) {
        let notch = PointerArt.dart.point(PointerArt.dart.points[2], in: cursorRectC)
        return (notch, CGPoint(x: notch.x + 30, y: notch.y + 210), CGPoint(x: 590, y: 800), CGPoint(x: 812, y: 806))
    }
    static func trailPoint(_ t: CGFloat) -> CGPoint {
        let (a, b, c, d) = trailC
        let m = 1 - t
        return CGPoint(x: m * m * m * a.x + 3 * m * m * t * b.x + 3 * m * t * t * c.x + t * t * t * d.x,
                       y: m * m * m * a.y + 3 * m * m * t * b.y + 3 * m * t * t * c.y + t * t * t * d.y)
    }
    static let beatsC: [CGFloat] = [0.42, 0.66, 0.9]
    static var c: IconDocument {
        let (a, b, c2, d) = trailC
        let path = "M \(q(a.x)) \(q(a.y)) C \(q(b.x)) \(q(b.y)), \(q(c2.x)) \(q(c2.y)), \(q(d.x)) \(q(d.y))"
        let gradient = "<linearGradient id='g' x1='\(q(a.x))' y1='\(q(a.y))' x2='\(q(d.x))' y2='\(q(d.y))' gradientUnits='userSpaceOnUse'><stop offset='0' stop-color='#8C5CFF'/><stop offset='0.5' stop-color='#2FB4FF'/><stop offset='1' stop-color='#36E3A8'/></linearGradient>"
        let tube = svg("<path d='\(path)' fill='none' stroke='url(#g)' stroke-width='66' stroke-linecap='round'/>", defs: gradient)
        let beats = svg(beatsC.map { let p = trailPoint($0); return "<circle cx='\(q(p.x))' cy='\(q(p.y))' r='22' fill='#FFFFFF'/>" }.joined())
        let cursor = svg("<path d='\(pathData(PointerArt.dart, cursorRectC))' fill='#FFFFFF'/>")
        return IconDocument(
            id: "1C", title: "Path",
            rationale: "A pro-tool icon: graphite field, the agent cursor, and the curved path it just travelled as a glowing glass tube with three action beats (the timeline).",
            fillLight: "extended-srgb:0.13000,0.14000,0.18000,1.00000",
            fillDark: "extended-srgb:0.05000,0.05000,0.07000,1.00000",
            groups: [
                IconGroup(name: "Cursor", layers: [IconLayer(name: "Cursor", svg: cursor)], shadowOpacity: 0.6),
                IconGroup(name: "Beats", layers: [IconLayer(name: "Beats", svg: beats, opacity: 0.9)], shadowOpacity: 0.3),
                IconGroup(name: "Path", layers: [IconLayer(name: "Path", svg: tube)], shadow: "layer-color", shadowOpacity: 0.6, translucency: 0.1),
            ])
    }

    static var all: [IconDocument] { [a, b, c] }
}

// MARK: macOS 14/15 fallback

/// Big Sur-era icon drawing: an 824 pt continuous squircle inside the 1024 canvas, a gentle top
/// light, a soft drop shadow and real depth on the foreground; no glass.
enum LegacyIcon {
    /// Device pixels per art point; shadows are specified in device space.
    nonisolated(unsafe) static var unit: CGFloat = 1

    static func draw(_ id: String, in context: CGContext, size: CGFloat) {
        let s = size / 1024
        unit = s
        context.saveGState()
        // CoreGraphics is y-up; the art is authored y-down.
        context.translateBy(x: 0, y: size)
        context.scaleBy(x: s, y: -s)
        let tile = CGRect(x: 100, y: 100, width: 824, height: 824)
        let squircle = Path(roundedRect: tile, cornerRadius: 185, style: .continuous).cgPath
        // Drop shadow.
        context.saveGState()
        context.setShadow(offset: CGSize(width: 0, height: -10 * s), blur: 24 * s, color: NSColor.black.withAlphaComponent(0.32).cgColor)
        context.addPath(squircle)
        context.setFillColor(NSColor.black.cgColor)
        context.fillPath()
        context.restoreGState()
        context.saveGState()
        context.addPath(squircle)
        context.clip()
        let (top, bottom) = colors(id)
        let gradient = CGGradient(colorsSpace: CGColorSpace(name: CGColorSpace.sRGB), colors: [top.cgColor, bottom.cgColor] as CFArray, locations: [0, 1])!
        context.drawLinearGradient(gradient, start: CGPoint(x: 512, y: 100), end: CGPoint(x: 512, y: 924), options: [])
        // Map the full-bleed 1024 art into the 824 tile.
        context.translateBy(x: 100, y: 100)
        context.scaleBy(x: 824 / 1024, y: 824 / 1024)
        switch id {
        case "1A": drawA(context)
        case "1B": drawB(context)
        default: drawC(context)
        }
        context.restoreGState()
        // Top sheen and a hairline edge.
        context.saveGState()
        context.addPath(squircle)
        context.clip()
        let sheen = CGGradient(colorsSpace: CGColorSpace(name: CGColorSpace.sRGB), colors: [NSColor.white.withAlphaComponent(0.22).cgColor, NSColor.white.withAlphaComponent(0).cgColor] as CFArray, locations: [0, 1])!
        context.drawLinearGradient(sheen, start: CGPoint(x: 512, y: 100), end: CGPoint(x: 512, y: 420), options: [])
        context.restoreGState()
        context.addPath(squircle)
        context.setStrokeColor(NSColor.black.withAlphaComponent(0.12).cgColor)
        context.setLineWidth(2)
        context.strokePath()
        context.restoreGState()
    }

    static func colors(_ id: String) -> (NSColor, NSColor) {
        switch id {
        case "1A": return (NSColor(srgbRed: 0.33, green: 0.58, blue: 1.0, alpha: 1), NSColor(srgbRed: 0.10, green: 0.24, blue: 0.86, alpha: 1))
        case "1B": return (NSColor(srgbRed: 0.98, green: 0.98, blue: 0.99, alpha: 1), NSColor(srgbRed: 0.84, green: 0.87, blue: 0.92, alpha: 1))
        default: return (NSColor(srgbRed: 0.22, green: 0.23, blue: 0.28, alpha: 1), NSColor(srgbRed: 0.08, green: 0.08, blue: 0.11, alpha: 1))
        }
    }

    static func shadowed(_ context: CGContext, blur: CGFloat = 18, y: CGFloat = 12, alpha: CGFloat = 0.3, _ body: () -> Void) {
        context.saveGState()
        context.setShadow(offset: CGSize(width: 0, height: -y * unit), blur: blur * unit, color: NSColor.black.withAlphaComponent(alpha).cgColor)
        context.beginTransparencyLayer(auxiliaryInfo: nil)
        body()
        context.endTransparencyLayer()
        context.restoreGState()
    }

    static func fillGradient(_ context: CGContext, _ path: CGPath, _ top: NSColor, _ bottom: NSColor) {
        context.saveGState()
        context.addPath(path)
        context.clip()
        let box = path.boundingBox
        let g = CGGradient(colorsSpace: CGColorSpace(name: CGColorSpace.sRGB), colors: [top.cgColor, bottom.cgColor] as CFArray, locations: [0, 1])!
        context.drawLinearGradient(g, start: CGPoint(x: box.midX, y: box.minY), end: CGPoint(x: box.midX, y: box.maxY), options: [])
        context.restoreGState()
    }

    static func drawA(_ c: CGContext) {
        c.setStrokeColor(NSColor(srgbRed: 0.30, green: 0.94, blue: 0.75, alpha: 1).cgColor)
        c.setLineWidth(42)
        shadowed(c, blur: 12, y: 6, alpha: 0.25) {
            let r = IconArt.ringRadiusA, center = IconArt.ringCenterA
            c.addEllipse(in: CGRect(x: center.x - r, y: center.y - r, width: r * 2, height: r * 2))
            c.strokePath()
        }
        let cursor = PointerArt.dart.path(in: IconArt.cursorRectA)
        shadowed(c, blur: 26, y: 16, alpha: 0.4) { fillGradient(c, cursor, .white, NSColor(srgbRed: 0.88, green: 0.91, blue: 0.98, alpha: 1)) }
    }

    static func drawB(_ c: CGContext) {
        let w = IconArt.windowRectB
        let window = Path(roundedRect: w, cornerRadius: 76, style: .continuous).cgPath
        shadowed(c, blur: 30, y: 14, alpha: 0.18) { fillGradient(c, window, .white, NSColor(srgbRed: 0.96, green: 0.97, blue: 0.99, alpha: 1)) }
        let lights = [NSColor(srgbRed: 1, green: 0.37, blue: 0.34, alpha: 1), NSColor(srgbRed: 1, green: 0.74, blue: 0.18, alpha: 1), NSColor(srgbRed: 0.16, green: 0.78, blue: 0.25, alpha: 1)]
        for (i, color) in lights.enumerated() {
            c.setFillColor(color.cgColor)
            c.fillEllipse(in: CGRect(x: w.minX + 52 + CGFloat(i) * 58, y: w.minY + 46, width: 40, height: 40))
        }
        c.setFillColor(NSColor(srgbRed: 0.73, green: 0.75, blue: 0.80, alpha: 1).cgColor)
        c.addPath(Path(roundedRect: CGRect(x: w.minX + 60, y: w.minY + 152, width: 380, height: 36), cornerRadius: 18).cgPath); c.fillPath()
        c.setFillColor(NSColor(srgbRed: 0.80, green: 0.82, blue: 0.86, alpha: 1).cgColor)
        c.addPath(Path(roundedRect: CGRect(x: w.minX + 60, y: w.minY + 220, width: 280, height: 36), cornerRadius: 18).cgPath); c.fillPath()
        let b = IconArt.buttonRectB
        fillGradient(c, Path(roundedRect: b, cornerRadius: b.height / 2).cgPath, NSColor(srgbRed: 0.30, green: 0.56, blue: 1, alpha: 1), NSColor(srgbRed: 0.15, green: 0.42, blue: 0.96, alpha: 1))
        for ring in IconArt.rippleB {
            c.setStrokeColor(NSColor(srgbRed: 0.18, green: 0.48, blue: 1, alpha: ring.opacity).cgColor)
            c.setLineWidth(ring.width)
            c.strokeEllipse(in: CGRect(x: IconArt.tipB.x - ring.radius, y: IconArt.tipB.y - ring.radius, width: ring.radius * 2, height: ring.radius * 2))
        }
        let arrow = PointerArt.classic.path(in: IconArt.arrowRectB)
        shadowed(c, blur: 20, y: 12, alpha: 0.35) {
            c.addPath(arrow); c.setLineWidth(22); c.setLineJoin(.round); c.setStrokeColor(NSColor.white.cgColor); c.strokePath()
            fillGradient(c, arrow, NSColor(srgbRed: 0.24, green: 0.24, blue: 0.26, alpha: 1), NSColor(srgbRed: 0.07, green: 0.07, blue: 0.08, alpha: 1))
        }
    }

    static func drawC(_ c: CGContext) {
        let (a, b, c2, d) = IconArt.trailC
        let path = CGMutablePath()
        path.move(to: a)
        path.addCurve(to: d, control1: b, control2: c2)
        let stroked = path.copy(strokingWithWidth: 66, lineCap: .round, lineJoin: .round, miterLimit: 10)
        shadowed(c, blur: 30, y: 0, alpha: 0.6) {
            c.saveGState()
            c.addPath(stroked); c.clip()
            let colors = [NSColor(srgbRed: 0.55, green: 0.36, blue: 1, alpha: 1).cgColor, NSColor(srgbRed: 0.18, green: 0.71, blue: 1, alpha: 1).cgColor, NSColor(srgbRed: 0.21, green: 0.89, blue: 0.66, alpha: 1).cgColor]
            let g = CGGradient(colorsSpace: CGColorSpace(name: CGColorSpace.sRGB), colors: colors as CFArray, locations: [0, 0.5, 1])!
            c.drawLinearGradient(g, start: a, end: d, options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
            c.restoreGState()
        }
        c.setFillColor(NSColor.white.withAlphaComponent(0.92).cgColor)
        for t in IconArt.beatsC { let p = IconArt.trailPoint(t); c.fillEllipse(in: CGRect(x: p.x - 22, y: p.y - 22, width: 44, height: 44)) }
        let cursor = PointerArt.dart.path(in: IconArt.cursorRectC)
        shadowed(c, blur: 24, y: 14, alpha: 0.5) { fillGradient(c, cursor, .white, NSColor(srgbRed: 0.86, green: 0.88, blue: 0.93, alpha: 1)) }
    }

    /// The 10-entry iconset for iconutil.
    static func writeIconset(_ id: String, to directory: URL) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        for (pixels, name) in [(16, "icon_16x16"), (32, "icon_16x16@2x"), (32, "icon_32x32"), (64, "icon_32x32@2x"), (128, "icon_128x128"), (256, "icon_128x128@2x"), (256, "icon_256x256"), (512, "icon_256x256@2x"), (512, "icon_512x512"), (1024, "icon_512x512@2x")] {
            let image = render(id, pixels: pixels)
            Render.writePNG(image, directory.appendingPathComponent("\(name).png"))
        }
    }

    static func render(_ id: String, pixels: Int) -> CGImage {
        let context = CGContext(data: nil, width: pixels, height: pixels, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        context.interpolationQuality = .high
        draw(id, in: context, size: CGFloat(pixels))
        return context.makeImage()!
    }
}
