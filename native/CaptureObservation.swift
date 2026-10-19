import AppKit

// A window screenshot's captureId as an observation (docs/features/tool-loop.md, section 10).
// The model clicked points it saw in a screenshot with `observationId: "x"` (7 times in the
// MacArena run), or observed with `limit: 2…5` only to get an ID, and converted pixels to screen
// points by hand. macos_screenshot now registers its capture as an observation of that one window:
// it authorizes one action, whose x/y (and to_x/to_y, points) are pixels of that image. Its
// result carries no next observation, since a next action's coordinates would be screen points.

/// The pixel space of the screenshot an observation came from.
struct CaptureSpace {
    let bounds: CGRect
    let width: Int
    let height: Int
    /// The captured window: a click at a point of its image goes to it.
    var windowId: Int? = nil
    /// Screen point for a pixel of the image.
    func point(_ x: Double, _ y: Double) -> CGPoint {
        CGPoint(x: bounds.minX + x * bounds.width / Double(width), y: bounds.minY + y * bounds.height / Double(height))
    }
    var pixelsPerPoint: Double { bounds.width > 0 ? Double(width) / bounds.width : 1 }
    /// For a refused point that lies in the window in screen points (the model passed points, as
    /// in 57d79cb5 and 7bcb0652): the pixel it names in this image.
    func pixelHint(_ x: Double, _ y: Double) -> String {
        guard bounds.contains(CGPoint(x: x, y: y)), bounds.width > 0, bounds.height > 0 else { return "" }
        let px = ((x - bounds.minX) * Double(width) / bounds.width).rounded(), py = ((y - bounds.minY) * Double(height) / bounds.height).rounded()
        return " If (\(Worker.number(x)), \(Worker.number(y))) is a screen point, it is pixel (\(Int(px)), \(Int(py))) of this image."
    }
}

extension Worker {
    /// A coordinate for messages: whole numbers without a fraction, else up to 3 decimals.
    static func number(_ value: Double) -> String {
        value.rounded() == value && abs(value) < 1e9 ? String(Int(value)) : String((value * 1000).rounded() / 1000)
    }
    /// Registers a returned window screenshot as an observation under its captureId.
    func registerCapture(_ result: [String: Any], pid: pid_t, bundle: String, token: String) {
        guard let id = result["captureId"] as? String, let width = result["pixelWidth"] as? Int, let height = result["pixelHeight"] as? Int,
              width > 0, height > 0, let bounds = (result["bounds"] as? [String: Double]).flatMap({ row -> CGRect? in
                  guard let x = row["x"], let y = row["y"], let w = row["width"], let h = row["height"] else { return nil }
                  return CGRect(x: x, y: y, width: w, height: h)
              }) else { return }
        // Expired ones go, remembered as expired; the app's other observations stay.
        for (old, state) in snapshots where Date().timeIntervalSince(state.created) >= maxAge { retire(old, .expired) }
        snapshots = snapshots.filter { Date().timeIntervalSince($0.value.created) < maxAge }
        needsObservation.remove(pid)
        snapshots[id] = Snapshot(id: id, pid: pid, bundle: bundle, created: Date(), targets: [:], windows: [bounds],
                                 interventionToken: token, image: CaptureSpace(bounds: bounds, width: width, height: height, windowId: result["windowId"] as? Int))
    }
    /// The act input with an image observation's pixel coordinates as screen points. Pixels outside
    /// the image are refused before anything else is checked.
    func screenCoordinates(_ input: [String: Any]) throws -> [String: Any] {
        guard let id = input["observationId"] as? String, let space = snapshots[id]?.image else { return input }
        var output = input
        func pixel(_ x: Double, _ y: Double) throws -> CGPoint {
            guard x.isFinite, y.isFinite, x >= 0, y >= 0, x <= Double(space.width), y <= Double(space.height) else {
                try fail("outside_app_window", "(\(Self.number(x)), \(Self.number(y))) is outside screenshot \(id), which is \(space.width)x\(space.height) pixels (\(Self.number(space.pixelsPerPoint)) pixels per point, window at \(Self.number(space.bounds.minX)),\(Self.number(space.bounds.minY)) \(Self.number(space.bounds.width))x\(Self.number(space.bounds.height)) in screen points). With a captureId as observationId, x and y are pixels of that image.\(space.pixelHint(x, y)) Nothing was sent.")
            }
            return space.point(x, y)
        }
        for prefix in ["", "to_"] {
            guard let x = input[prefix + "x"] as? Double, let y = input[prefix + "y"] as? Double else { continue }
            let point = try pixel(x, y)
            output[prefix + "x"] = Double(point.x); output[prefix + "y"] = Double(point.y)
        }
        if input["points"] is [Any] {
            output["points"] = try rawDragPoints(input).map { try pixel(Double($0.x), Double($0.y)) }.map { [Double($0.x), Double($0.y)] }
        }
        output["coordinateSpace"] = "screenshot"
        // The point is one the model saw in that window's image: it goes to that window, also when
        // another window of the app covers it there (GIMP's Preferences under its main window
        // took a click meant for its sidebar; OSWorld fbb548ca).
        if let window = space.windowId { output["captureWindowId"] = window }
        return output
    }
}
