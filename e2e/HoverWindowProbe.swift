// VM E2E only. Independently sample popup IDs for one fixture process; no input is sent.
import AppKit
import ApplicationServices
import Darwin
import Foundation

let args = CommandLine.arguments
guard args.count == 6, let pid = Int(args[1]) else { exit(2) }
let readyPath = args[2], stopPath = args[3], resultPath = args[4], pixelTool = args[5]
let outputDir = URL(fileURLWithPath: resultPath).deletingLastPathComponent()
let pixelReceiptPath = outputDir.appendingPathComponent("hover-popup-ocr.json").path
let pixelImagePath = outputDir.appendingPathComponent("hover-popup-ocr.png").path
var pixelChild: Process?
var pixelStatus = "not_started"
func snapshot() -> [[String: Any]]? {
    guard let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
    return rows.filter { ($0[kCGWindowOwnerPID as String] as? Int) == pid && ($0[kCGWindowLayer as String] as? Int ?? 0) > 0 }.compactMap { row in
        guard let id = row[kCGWindowNumber as String] as? Int,
              let layer = row[kCGWindowLayer as String] as? Int,
              let bounds = row[kCGWindowBounds as String] as? [String: Any] else { return nil }
        return ["windowId": id, "layer": layer, "bounds": bounds]
    }
}
func attribute(_ element: AXUIElement, _ name: String) -> (AXError, CFTypeRef?) {
    var value: CFTypeRef?
    let error = AXUIElementCopyAttributeValue(element, name as CFString, &value)
    return (error, value)
}
func frame(_ element: AXUIElement) -> [String: Double]? {
    let (pCode, pValue) = attribute(element, kAXPositionAttribute)
    let (sCode, sValue) = attribute(element, kAXSizeAttribute)
    guard pCode == .success, sCode == .success, let pValue, let sValue,
          CFGetTypeID(pValue) == AXValueGetTypeID(), CFGetTypeID(sValue) == AXValueGetTypeID() else { return nil }
    var point = CGPoint.zero, size = CGSize.zero
    guard AXValueGetValue(pValue as! AXValue, .cgPoint, &point), AXValueGetValue(sValue as! AXValue, .cgSize, &size) else { return nil }
    return ["x": Double(point.x), "y": Double(point.y), "width": Double(size.width), "height": Double(size.height)]
}
func axWindowID(_ element: AXUIElement) -> UInt32? {
    typealias GetWindow = @convention(c) (AXUIElement, UnsafeMutablePointer<UInt32>) -> AXError
    // Same read-only, optional topology symbol already isolated in native/TopologyPrivate.swift.
    guard let handle = dlopen(nil, RTLD_LAZY), let symbol = dlsym(handle, "_AXUIElementGetWindow") else { return nil }
    defer { dlclose(handle) }
    let getWindow = unsafeBitCast(symbol, to: GetWindow.self)
    var id: UInt32 = 0
    return getWindow(element, &id) == .success && id != 0 ? id : nil
}
func describeHit(_ root: AXUIElement, label: String, point: CGPoint) -> [String: Any] {
    // System-wide timeout affects only this disposable diagnostic process, not the worker.
    AXUIElementSetMessagingTimeout(root, 0.1)
    defer { AXUIElementSetMessagingTimeout(root, 0) }
    var hit: AXUIElement?
    let code = AXUIElementCopyElementAtPosition(root, Float(point.x), Float(point.y), &hit)
    guard code == .success, let element = hit else { return ["root": label, "hitError": code.rawValue] }
    var owner: pid_t = 0
    let ownerCode = AXUIElementGetPid(element, &owner)
    var row: [String: Any] = ["root": label, "hitError": code.rawValue, "ownerError": ownerCode.rawValue, "ownerPid": Int(owner)]
    guard ownerCode == .success, Int(owner) == pid else { return row }
    AXUIElementSetMessagingTimeout(element, 0.1)
    defer { AXUIElementSetMessagingTimeout(element, 0) }
    let (roleError, role) = attribute(element, kAXRoleAttribute)
    let (subroleError, subrole) = attribute(element, kAXSubroleAttribute)
    row["roleError"] = roleError.rawValue
    row["role"] = role as? String
    row["subroleError"] = subroleError.rawValue
    row["subrole"] = subrole as? String
    row["frame"] = frame(element)
    row["axWindowId"] = axWindowID(element)
    let safeSubrole: Bool
    if subroleError == .success, let name = subrole as? String {
        safeSubrole = name != (kAXSecureTextFieldSubrole as String)
    } else {
        safeSubrole = [.noValue, .attributeUnsupported].contains(subroleError)
    }
    guard safeSubrole else { row["content"] = "redacted_or_unreadable"; return row }
    var texts: [[String: Any]] = []
    for key in [kAXValueAttribute, kAXTitleAttribute, kAXDescriptionAttribute] {
        let (error, value) = attribute(element, key)
        var item: [String: Any] = ["attribute": key, "error": error.rawValue]
        if let text = value as? String { item["text"] = String(text.prefix(500)) }
        texts.append(item)
    }
    row["attributes"] = texts
    return row
}
// Inspect content only from the independently identified popup owned by the fixture. A missing,
// unreadable, or secure subrole suppresses values; no other app's text is read.
func describePopup(_ element: AXUIElement, depth: Int, remaining: inout Int, deadline: Date) -> [String: Any] {
    guard remaining > 0, depth < 6, Date() < deadline else { return ["truncated": true] }
    remaining -= 1
    var owner: pid_t = 0
    let ownerCode = AXUIElementGetPid(element, &owner)
    var row: [String: Any] = ["ownerError": ownerCode.rawValue, "ownerPid": Int(owner)]
    guard ownerCode == .success, Int(owner) == pid else { return row }
    AXUIElementSetMessagingTimeout(element, 0.05)
    defer { AXUIElementSetMessagingTimeout(element, 0) }
    let (roleCode, role) = attribute(element, kAXRoleAttribute)
    let (subroleCode, subrole) = attribute(element, kAXSubroleAttribute)
    row["roleError"] = roleCode.rawValue
    row["role"] = role as? String
    row["subroleError"] = subroleCode.rawValue
    row["subrole"] = subrole as? String
    row["axWindowId"] = axWindowID(element)
    row["frame"] = frame(element)
    let safeSubrole: Bool
    if subroleCode == .success, let name = subrole as? String {
        safeSubrole = name != (kAXSecureTextFieldSubrole as String)
    } else {
        safeSubrole = [.noValue, .attributeUnsupported].contains(subroleCode)
    }
    guard safeSubrole else { row["content"] = "redacted_or_unreadable"; return row }
    var values: [[String: Any]] = []
    for key in [kAXValueAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute] {
        guard Date() < deadline else { row["truncated"] = true; break }
        let (code, value) = attribute(element, key)
        var item: [String: Any] = ["attribute": key, "error": code.rawValue]
        if let value {
            item["typeId"] = Int(CFGetTypeID(value))
            if let text = value as? String { item["text"] = String(text.prefix(500)) }
        }
        values.append(item)
    }
    row["attributes"] = values
    if Date() < deadline {
        let (code, value) = attribute(element, kAXChildrenAttribute)
        row["childrenError"] = code.rawValue
        if let children = value as? [AXUIElement] {
            row["childCount"] = children.count
            var rows: [[String: Any]] = []
            for child in children.prefix(20) {
                guard remaining > 0, Date() < deadline else { break }
                rows.append(describePopup(child, depth: depth + 1, remaining: &remaining, deadline: deadline))
            }
            row["children"] = rows
            if rows.count < children.count { row["truncated"] = true }
        }
    }
    return row
}
func applicationChildren(popupWindowID: Int) -> [String: Any] {
    let root = AXUIElementCreateApplication(pid_t(pid))
    AXUIElementSetMessagingTimeout(root, 0.1)
    defer { AXUIElementSetMessagingTimeout(root, 0) }
    let started = Date()
    let deadline = started.addingTimeInterval(1.0)
    // Reproduce the engine's count/slice/count shape independently before the unpaged read.
    var before: CFIndex = 0
    let beforeCode = AXUIElementGetAttributeValueCount(root, kAXChildrenAttribute as CFString, &before)
    var paging: [String: Any] = ["beforeError": beforeCode.rawValue, "beforeCount": before]
    if beforeCode == .success, before > 0, before <= 64, Date() < deadline {
        var page: CFArray?
        let sliceCode = AXUIElementCopyAttributeValues(root, kAXChildrenAttribute as CFString, 0, before, &page)
        paging["sliceError"] = sliceCode.rawValue
        if let page { paging["sliceRawCount"] = CFArrayGetCount(page) }
        if let values = page as? [AXUIElement] {
            paging["sliceCount"] = values.count
            var ids: [UInt32] = []
            for value in values.prefix(64) {
                guard Date() < deadline else { break }
                var owner: pid_t = 0
                if AXUIElementGetPid(value, &owner) == .success, Int(owner) == pid, let id = axWindowID(value) { ids.append(id) }
            }
            paging["sameOwnerWindowIds"] = ids
        }
        var after: CFIndex = 0
        let afterCode = AXUIElementGetAttributeValueCount(root, kAXChildrenAttribute as CFString, &after)
        paging["afterError"] = afterCode.rawValue
        paging["afterCount"] = after
    }
    let (error, value) = attribute(root, kAXChildrenAttribute)
    guard error == .success, let children = value as? [AXUIElement] else {
        return ["error": error.rawValue, "paging": paging, "children": []]
    }
    var rows: [[String: Any]] = []
    for child in children.prefix(32) {
        if Date() >= deadline { break }
        var owner: pid_t = 0
        guard AXUIElementGetPid(child, &owner) == .success, Int(owner) == pid else { continue }
        AXUIElementSetMessagingTimeout(child, 0.05)
        let (roleError, role) = attribute(child, kAXRoleAttribute)
        let windowID = axWindowID(child)
        var row: [String: Any] = ["roleError": roleError.rawValue]
        row["role"] = role as? String
        row["frame"] = frame(child)
        row["axWindowId"] = windowID
        if let windowID, Int(windowID) == popupWindowID {
            var remaining = 20
            row["popup"] = describePopup(child, depth: 0, remaining: &remaining, deadline: deadline)
        }
        rows.append(row)
        AXUIElementSetMessagingTimeout(child, 0)
    }
    return ["error": error.rawValue, "total": children.count, "truncated": rows.count < children.count,
            "elapsedMs": Date().timeIntervalSince(started) * 1000, "paging": paging, "children": rows]
}
func probe(_ window: [String: Any]) -> [String: Any] {
    guard let bounds = window["bounds"] as? [String: Any], let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { return ["error": "window_bounds_unavailable"] }
    let point = CGPoint(x: rect.midX, y: rect.midY)
    let popupWindowID = window["windowId"] as? Int ?? 0
    let children = applicationChildren(popupWindowID: popupWindowID)
    return ["windowId": popupWindowID, "point": ["x": point.x, "y": point.y], "hits": [
        describeHit(AXUIElementCreateApplication(pid_t(pid)), label: "application", point: point),
        describeHit(AXUIElementCreateSystemWide(), label: "system_wide", point: point),
    ], "applicationChildren": children]
}
guard let first = snapshot() else { exit(3) }
let baseline = Set(first.compactMap { $0["windowId"] as? Int })
let axTrusted = AXIsProcessTrusted() // passive readback; never prompt
try Data("ready".utf8).write(to: URL(fileURLWithPath: readyPath), options: .atomic)
let started = Date()
let deadline = started.addingTimeInterval(30)
var samples: [[String: Any]] = []
var axDiagnostics: [[String: Any]] = []
var firstProbe: [Int: Date] = [:]
var lateProbed = Set<Int>()
var failures = 0
while !FileManager.default.fileExists(atPath: stopPath) && Date() < deadline {
    if let windows = snapshot() {
        for window in windows {
            guard let id = window["windowId"] as? Int, !baseline.contains(id) else { continue }
            samples.append(["windowId": id, "layer": window["layer"] ?? 0, "elapsedMs": Date().timeIntervalSince(started) * 1000])
            if axTrusted && axDiagnostics.count < 16 {
                let now = Date()
                let phase: String?
                if let first = firstProbe[id] {
                    phase = now.timeIntervalSince(first) >= 0.6 && lateProbed.insert(id).inserted ? "late" : nil
                } else {
                    firstProbe[id] = now
                    phase = "initial"
                }
                if let phase {
                    var diagnostic = probe(window)
                    diagnostic["phase"] = phase
                    diagnostic["startedMs"] = now.timeIntervalSince(started) * 1000
                    diagnostic["finishedMs"] = Date().timeIntervalSince(started) * 1000
                    axDiagnostics.append(diagnostic)
                    // One bounded attempt, only after the independent AX child proves this exact
                    // same-PID popup is an AXHelpTag. No display or other window is captured.
                    if pixelStatus == "not_started",
                       let listing = diagnostic["applicationChildren"] as? [String: Any],
                       let children = listing["children"] as? [[String: Any]],
                       children.filter({ child in
                           let childID = (child["axWindowId"] as? UInt32).map(Int.init) ?? (child["axWindowId"] as? Int)
                           return (child["role"] as? String) == "AXHelpTag" && childID == id
                       }).count == 1,
                       let bounds = window["bounds"] as? [String: Any],
                       let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary),
                       let layer = window["layer"] as? Int {
                        let child = Process()
                        child.executableURL = URL(fileURLWithPath: pixelTool)
                        child.arguments = [String(pid), String(id), String(layer), String(Double(rect.minX)), String(Double(rect.minY)),
                                           String(Double(rect.width)), String(Double(rect.height)), pixelReceiptPath, pixelImagePath]
                        child.standardOutput = FileHandle.nullDevice
                        child.standardError = FileHandle.nullDevice
                        do { try child.run(); pixelChild = child; pixelStatus = "started" }
                        catch { pixelStatus = "launch_failed" }
                    }
                }
            }
        }
    } else { failures += 1 }
    Thread.sleep(forTimeInterval: 0.05)
}
var pixelProbe: [String: Any] = ["outcome": pixelStatus]
if let child = pixelChild {
    let waitUntil = Date().addingTimeInterval(3)
    while child.isRunning && Date() < waitUntil { Thread.sleep(forTimeInterval: 0.05) }
    if child.isRunning {
        child.terminate()
        let terminateUntil = Date().addingTimeInterval(1)
        while child.isRunning && Date() < terminateUntil { Thread.sleep(forTimeInterval: 0.05) }
        if child.isRunning { kill(child.processIdentifier, SIGKILL) }
        pixelProbe = ["outcome": "probe_timeout"]
    } else if let data = try? Data(contentsOf: URL(fileURLWithPath: pixelReceiptPath)),
              let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
        pixelProbe = object
    } else {
        pixelProbe = ["outcome": "receipt_missing", "exitCode": child.terminationStatus]
    }
}
if (pixelProbe["outcome"] as? String) != "captured" {
    try? FileManager.default.removeItem(atPath: pixelImagePath)
}
let report: [String: Any] = ["baseline": first, "samples": samples, "queryFailures": failures, "timedOut": Date() >= deadline, "axTrusted": axTrusted, "axDiagnostics": axDiagnostics, "pixelProbe": pixelProbe]
let data = try JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys])
try data.write(to: URL(fileURLWithPath: resultPath), options: .atomic)
