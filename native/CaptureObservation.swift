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
    /// Screen point for a pixel of the image.
    func point(_ x: Double, _ y: Double) -> CGPoint {
        CGPoint(x: bounds.minX + x * bounds.width / Double(width), y: bounds.minY + y * bounds.height / Double(height))
    }
}

extension Worker {
    /// Registers a returned window screenshot as an observation under its captureId.
    func registerCapture(_ result: [String: Any], pid: pid_t, bundle: String, token: String) {
        guard let id = result["captureId"] as? String, let width = result["pixelWidth"] as? Int, let height = result["pixelHeight"] as? Int,
              width > 0, height > 0, let bounds = (result["bounds"] as? [String: Double]).flatMap({ row -> CGRect? in
                  guard let x = row["x"], let y = row["y"], let w = row["width"], let h = row["height"] else { return nil }
                  return CGRect(x: x, y: y, width: w, height: h)
              }) else { return }
        snapshots = snapshots.filter { Date().timeIntervalSince($0.value.created) < maxAge }
        snapshots[id] = Snapshot(id: id, pid: pid, bundle: bundle, created: Date(), targets: [:], windows: [bounds],
                                 interventionToken: token, image: CaptureSpace(bounds: bounds, width: width, height: height))
    }
    /// The act input with an image observation's pixel coordinates as screen points. Pixels outside
    /// the image are refused before anything else is checked.
    func screenCoordinates(_ input: [String: Any]) throws -> [String: Any] {
        guard let id = input["observationId"] as? String, let space = snapshots[id]?.image else { return input }
        var output = input
        func pixel(_ x: Double, _ y: Double) throws -> CGPoint {
            guard x.isFinite, y.isFinite, x >= 0, y >= 0, x <= Double(space.width), y <= Double(space.height) else {
                try fail("outside_app_window", "(\(x), \(y)) is outside screenshot \(id), which is \(space.width)x\(space.height) pixels; with a screenshot's captureId as observationId, x and y are pixels of that image. Nothing was sent.")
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
        return output
    }
}
