import AppKit
import ApplicationServices
import Darwin
import Foundation

/// How coordinate pointer events reach a target process. See docs/features/chromium-input.md for
/// the measured matrix behind the per-app-type defaults.
enum PointerRoute: String, CaseIterable {
    /// Public `CGEvent.postToPid`.
    case pid
    /// SkyLight `SLEventPostToPid` (SkyLightEvents.swift).
    case skylight
    /// An off-screen down/up primer before the first press, then SkyLight delivery.
    case skylightPrimer = "skylight_primer"
}

enum PointerAppKind: String {
    /// Chrome, Chromium-based browsers, Electron and CEF apps (detected from the bundle).
    case chromium
    /// Everything else (AppKit, Catalyst, SwiftUI).
    case appkit
}

/// Apps whose mouse handling reads the real pointer instead of the event's position. LibreOffice's
/// VCL takes every click's position from `[NSEvent mouseLocation]` (vcl/osx/salframeview.mm,
/// sendMouseEventToFrame), so a click posted to the process lands wherever the hardware pointer
/// is. Found from VCL's macOS backend in the bundle (libvclplug_osxlo.dylib in LibreOffice 25.2,
/// whose other libraries are merged; libvcllo.dylib in unmerged builds).
enum GlobalPointerApps {
    private static var known: [String: Bool] = [:]
    static func uses(_ app: NSRunningApplication?) -> Bool {
        guard let url = app?.bundleURL else { return false }
        if let found = known[url.path] { return found }
        let frameworks = url.appendingPathComponent("Contents/Frameworks")
        let found = ["libvclplug_osxlo.dylib", "libvcllo.dylib"].contains { FileManager.default.fileExists(atPath: frameworks.appendingPathComponent($0).path) }
        known[url.path] = found
        return found
    }
}

/// GTK apps (GIMP): GDK's macOS backend takes a press outside the event window's view in the
/// toplevel under the point, so a click meant for a covered window goes to the window above it.
enum GtkApps {
    private static var known: [String: Bool] = [:]
    static func uses(_ app: NSRunningApplication?) -> Bool {
        guard let url = app?.bundleURL else { return false }
        if let found = known[url.path] { return found }
        // GTK 3 and 4, and GTK 2's Quartz backend (GIMP 2.10; review of 90cee1b).
        let found = ["Contents/Resources/lib/libgtk-3.0.dylib", "Contents/Frameworks/libgtk-3.0.dylib", "Contents/Resources/lib/libgtk-4.1.dylib",
                     "Contents/Resources/lib/libgtk-quartz-2.0.0.dylib", "Contents/Frameworks/libgtk-quartz-2.0.0.dylib"]
            .contains { FileManager.default.fileExists(atPath: url.appendingPathComponent($0).path) }
        known[url.path] = found
        return found
    }
}

struct PointerPlan {
    var route: PointerRoute = .pid
    /// Add ⌘ to pointer events sent to an app that is not frontmost.
    var backgroundCommand = true
    var kind: PointerAppKind = .appkit
    var requestedRoute = "auto"
    var requestedModifier = "auto"
    var primed = false
    var used = false
    var commandApplied = false
    /// The hardware pointer was moved to the events' points (a global-pointer app under a lease).
    var movedPointer = false
    var fallback: String?
    var json: [String: Any] {
        var result: [String: Any] = ["route": route.rawValue, "appKind": kind.rawValue, "requestedRoute": requestedRoute,
            "requestedModifier": requestedModifier, "backgroundCommand": backgroundCommand,
            "commandApplied": commandApplied, "primerSent": primed]
        if let fallback = fallback { result["fallback"] = fallback }
        if movedPointer { result["movedPointer"] = true }
        return result
    }
}

enum PointerPolicy {
    /// Defaults per app type, adopted from the e2e/chromium-input.ts matrix (docs/features/chromium-input.md):
    /// - ⌘ is never added. Without it, background clicks reached both Chrome for Testing and the
    ///   AppKit fixture with their plain meaning and neither app activated or rose; with it, links
    ///   opened new tabs (Chrome then took the foreground) and list clicks toggled selection.
    /// - Chromium uses SkyLight delivery (the route Cua reports Chromium accepts; on macOS 27.0.1 it
    ///   is the same function as CGEventPostToPid, and both delivered every action). AppKit keeps the
    ///   public function. The off-screen primer is never sent by default: user activation was
    ///   already granted without it, and AppKit windows receive the primer as a real mouse event.
    static func defaultRoute(_ kind: PointerAppKind) -> PointerRoute { kind == .chromium ? .skylight : .pid }
    static func defaultCommand(_ kind: PointerAppKind) -> Bool { false }

    private static var kinds: [String: PointerAppKind] = [:]
    static func kind(_ app: NSRunningApplication?) -> PointerAppKind {
        guard let url = app?.bundleURL else { return .appkit }
        if let known = kinds[url.path] { return known }
        let found: PointerAppKind = isChromium(url) ? .chromium : .appkit
        kinds[url.path] = found
        return found
    }
    /// Chromium content runs in "… Helper (Renderer)" processes. Electron ships them in
    /// Contents/Frameworks, Chrome-family browsers inside their framework's Versions/*/Helpers, and
    /// CEF apps ship "Chromium Embedded Framework.framework".
    static func isChromium(_ url: URL) -> Bool {
        let manager = FileManager.default
        let frameworks = url.appendingPathComponent("Contents/Frameworks")
        guard let names = try? manager.contentsOfDirectory(atPath: frameworks.path) else { return false }
        let renderer = { (name: String) in name.hasSuffix(".app") && name.contains("Helper (Renderer)") }
        if names.contains(where: { $0 == "Electron Framework.framework" || $0 == "Chromium Embedded Framework.framework" || renderer($0) }) { return true }
        for name in names where name.hasSuffix(".framework") {
            let versions = frameworks.appendingPathComponent(name).appendingPathComponent("Versions")
            for version in (try? manager.contentsOfDirectory(atPath: versions.path)) ?? [] where version != "Current" {
                let helpers = versions.appendingPathComponent(version).appendingPathComponent("Helpers")
                if ((try? manager.contentsOfDirectory(atPath: helpers.path)) ?? []).contains(where: renderer) { return true }
            }
        }
        return false
    }
    /// A point outside every display. (-1,-1) is a visible point when a display is arranged above
    /// or left of the main display (as on the verification Mac).
    static func offscreenPoint() -> CGPoint {
        var ids = [CGDirectDisplayID](repeating: 0, count: 16)
        var count: UInt32 = 0
        var union = CGRect(x: 0, y: 0, width: 1, height: 1)
        if CGGetActiveDisplayList(16, &ids, &count) == .success {
            for id in ids.prefix(Int(count)) { union = union.union(CGDisplayBounds(id)) }
        }
        return CGPoint(x: union.minX - 32, y: union.minY - 32)
    }
    static var capability: [String: Any] {
        ["routes": PointerRoute.allCases.map(\.rawValue), "skylight": SkyLightEvents.capability,
         "defaults": ["chromium": ["route": defaultRoute(.chromium).rawValue, "backgroundCommand": defaultCommand(.chromium)],
                      "appkit": ["route": defaultRoute(.appkit).rawValue, "backgroundCommand": defaultCommand(.appkit)]]]
    }
}

extension Worker {
    func pointerPlan(_ input: [String: Any], pid: pid_t) throws -> PointerPlan {
        var plan = PointerPlan()
        plan.kind = PointerPolicy.kind(runningApplication(pid))
        plan.requestedRoute = input["pointerRoute"] as? String ?? "auto"
        plan.requestedModifier = input["backgroundModifier"] as? String ?? "auto"
        if plan.requestedRoute == "auto" { plan.route = PointerPolicy.defaultRoute(plan.kind) }
        else if let route = PointerRoute(rawValue: plan.requestedRoute) { plan.route = route }
        else { try fail("invalid_pointer_route", "pointerRoute must be auto, pid, skylight or skylight_primer") }
        switch plan.requestedModifier {
        case "auto": plan.backgroundCommand = PointerPolicy.defaultCommand(plan.kind)
        case "command": plan.backgroundCommand = true
        case "none": plan.backgroundCommand = false
        default: try fail("invalid_background_modifier", "backgroundModifier must be auto, command or none")
        }
        if plan.route != .pid, !SkyLightEvents.available {
            // An explicit request is refused before any input. The automatic choice uses the public
            // function, which delivered every Chromium action on the verification Mac, and says so.
            guard plan.requestedRoute == "auto" else {
                try refuse("skylight_unavailable", "SLEventPostToPid is unavailable on this macOS release, so the \(plan.route.rawValue) route cannot be used; nothing was sent. Use an Accessibility action or pass pointerRoute \"pid\".")
            }
            plan.route = .pid
            plan.fallback = "skylight_unavailable"
        }
        return plan
    }
    func postPointer(_ event: CGEvent, pid: pid_t) throws {
        pointer.used = true
        if event.flags.contains(.maskCommand) { pointer.commandApplied = true }
        switch pointer.route {
        case .pid: event.postToPid(pid)
        case .skylight, .skylightPrimer: try SkyLightEvents.post(event, to: pid)
        }
    }
    /// Sends one off-screen left down/up to the target window before the first press of an action.
    func primePointerIfNeeded(_ type: CGEventType, pid: pid_t, window: [String: Any]?) throws {
        guard pointer.route == .skylightPrimer, !pointer.primed, [CGEventType.leftMouseDown, .rightMouseDown, .otherMouseDown].contains(type) else { return }
        pointer.primed = true
        let point = PointerPolicy.offscreenPoint()
        let windowId = window?["windowId"] as? Int ?? 0
        let bounds = (window?["bounds"] as? [String: Any]).flatMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) }
        for kind in [CGEventType.leftMouseDown, .leftMouseUp] {
            if kind == .leftMouseDown { try checkAction() }
            guard let cocoaType = NSEvent.EventType(rawValue: UInt(kind.rawValue)),
                  let event = NSEvent.mouseEvent(with: cocoaType, location: point, modifierFlags: [],
                      timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: windowId,
                      context: nil, eventNumber: eventNumber, clickCount: 1, pressure: 1)?.cgEvent else { try fail("event_creation_failed", "Could not construct the primer mouse event") }
            eventNumber += 1
            event.flags = []
            event.location = point
            event.setIntegerValueField(.mouseEventButtonNumber, value: 0)
            event.setIntegerValueField(.mouseEventSubtype, value: 3)
            event.setIntegerValueField(.mouseEventClickState, value: 1)
            if pointer.backgroundCommand, NSWorkspace.shared.frontmostApplication?.processIdentifier != pid { event.flags.insert(.maskCommand) }
            if windowId != 0 {
                event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(windowId))
                event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(windowId))
                if let rect = bounds { try setWindowLocation(event, windowLocal(point, bounds: rect, pid: pid)) }
            }
            try postPointer(event, pid: pid)
        }
        usleep(8_000)
    }
    /// Chromium kept delivering clicks to a window on another Space (renderer hidden) but did not
    /// apply wheel scrolling there (artifacts/chromium-input-2026-10-16T12-48-32-668Z). The event is
    /// still dispatched; the caller is told the outcome is unlikely so it can observe or use AX.
    func pointerAdvisory(_ operation: String, pid: pid_t) -> String? {
        guard operation == "scroll", PointerPolicy.kind(runningApplication(pid)) == .chromium else { return nil }
        let windows = windowInfo(pid, cached: true)
        guard !windows.isEmpty, !windows.contains(where: { $0["onScreen"] as? Bool == true }) else { return nil }
        return "chromium_window_hidden: the window is not on the current Space, and Chromium did not apply wheel scrolling to a hidden renderer in testing. Observe the result; prefer an Accessibility action or keyboard scrolling."
    }
    func setWindowLocation(_ event: CGEvent, _ point: CGPoint) throws {
        typealias SetWindowLocation = @convention(c) (CGEvent, CGPoint) -> Void
        guard let handle = dlopen(nil, RTLD_LAZY) else { try fail("window_routing_unavailable", "Cannot load macOS event routing") }
        defer { dlclose(handle) }
        guard let symbol = dlsym(handle, "CGEventSetWindowLocation") else { try fail("window_routing_unavailable", "macOS does not expose CGEventSetWindowLocation; precise background input is unavailable") }
        unsafeBitCast(symbol, to: SetWindowLocation.self)(event, point)
    }
}
