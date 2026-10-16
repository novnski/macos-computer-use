import AppKit

// PREVIEW harness for the setup window and the status menu. It compiles the shipped
// native/Permissions.swift and native/Feedback.swift, replaces only the state readers with fixed
// values, and suppresses every system side effect. Its images and readback show how the real UI
// renders each state; they do not prove that macOS permission switches changed.

struct Failure: Error {
    let code: String
    let message: String
}

final class Runner {
    let out: URL
    var ax = false
    var sr = false
    var chrome: ChromeStatus = .notConnected
    var results: [String: Any] = [:]
    var checks: [[String: Any]] = []
    init(out: URL) { self.out = out }
    let setup = PermissionSetup.shared

    func pump(_ seconds: TimeInterval) { RunLoop.current.run(until: Date().addingTimeInterval(seconds)) }
    func capture(_ arguments: [String], _ name: String) {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
        process.arguments = ["-x"] + arguments + [out.appendingPathComponent("\(name).png").path]
        try? process.run(); process.waitUntilExit()
    }
    func check(_ name: String, _ passed: Bool, _ detail: Any = "") {
        checks.append(["check": name, "passed": passed, "detail": "\(detail)"])
        if !passed { FileHandle.standardError.write(Data("FAILED \(name): \(detail)\n".utf8)) }
    }
    func shot(_ name: String) {
        pump(0.45)
        results[name] = setup.readback()
        if let window = setup.window { capture(["-o", "-l", String(window.windowNumber)], name) }
    }
    func items(_ name: String) -> [[String: Any]] { (results[name] as? [String: Any])?["items"] as? [[String: Any]] ?? [] }
    func button(_ name: String, _ title: String) -> [String: Any]? { items(name).first { $0["button"] as? String == title } }
    func text(_ name: String, contains value: String) -> Bool { items(name).contains { ($0["text"] as? String)?.contains(value) == true } }
    func press(_ title: String) {
        guard let root = setup.window?.contentView else { return }
        func find(_ view: NSView) -> NSButton? {
            if let button = view as? NSButton, button.title == title, !button.isHiddenOrHasHiddenAncestor { return button }
            for child in view.subviews { if let found = find(child) { return found } }
            return nil
        }
        find(root)?.performClick(nil)
        pump(0.35)
    }
    func set(ax: Bool, sr: Bool) { self.ax = ax; self.sr = sr; setup.refresh(); pump(0.2) }

    func runSetup(appearance: NSAppearance.Name, suffix: String) {
        NSApp.appearance = NSAppearance(named: appearance)
        setup.environment = SetupEnvironment(accessibility: { [unowned self] in self.ax }, screenRecording: { [unowned self] in self.sr }, chrome: { [unowned self] in self.chrome }, previewLabel: "not live")
        UserDefaults.standard.removeObject(forKey: "setupChromeSkipped")
        // Nothing granted yet.
        ax = false; sr = false; chrome = .notConnected
        setup.show(); pump(0.5)
        shot("01-permissions-missing\(suffix)")
        check("missing: Continue disabled\(suffix)", button("01-permissions-missing\(suffix)", "Continue")?["enabled"] as? Bool == false)
        check("missing: footer says both\(suffix)", text("01-permissions-missing\(suffix)", contains: "Turn on both to continue"))
        // Clicking Turn On never counts as a grant.
        setup.request(0, source: nil)
        shot("02-accessibility-waiting\(suffix)")
        check("request is not a grant\(suffix)", (results["02-accessibility-waiting\(suffix)"] as? [String: Any])?["accessibility"] as? Bool == false && text("02-accessibility-waiting\(suffix)", contains: "Waiting for System Settings"))
        // Accessibility granted elsewhere while the window is open.
        set(ax: true, sr: false)
        shot("03-accessibility-allowed\(suffix)")
        check("external grant appears\(suffix)", text("03-accessibility-allowed\(suffix)", contains: "Accessibility is now allowed") && button("03-accessibility-allowed\(suffix)", "Continue")?["enabled"] as? Bool == false)
        // Screen Recording was turned on but the running process still reads false.
        setup.request(1, source: nil); setup.previewMarkReturned(1)
        shot("04-screen-recording-needs-reopen\(suffix)")
        check("reopen guidance\(suffix)", text("04-screen-recording-needs-reopen\(suffix)", contains: "reopen Desktop Use Worker") && button("04-screen-recording-needs-reopen\(suffix)", "Reopen App") != nil)
        set(ax: true, sr: true)
        shot("05-permissions-allowed\(suffix)")
        check("both allowed: Continue default\(suffix)", button("05-permissions-allowed\(suffix)", "Continue")?["enabled"] as? Bool == true && button("05-permissions-allowed\(suffix)", "Continue")?["default"] as? Bool == true)
        chrome = .notConnected; setup.previewSet(chrome: .notConnected)
        press("Continue")
        shot("06-chrome-not-connected\(suffix)")
        check("chrome: explicit skip, not default\(suffix)", button("06-chrome-not-connected\(suffix)", "Skip Chrome Setup")?["default"] as? Bool == false && text("06-chrome-not-connected\(suffix)", contains: "Chrome stays disconnected"))
        setup.previewSet(chrome: .checking)
        shot("07-chrome-checking\(suffix)")
        chrome = .bridgeMissing; setup.previewSet(chrome: .bridgeMissing)
        shot("08-chrome-bridge-missing\(suffix)")
        chrome = .chromeNotRunning; setup.previewSet(chrome: .chromeNotRunning)
        shot("09-chrome-not-running\(suffix)")
        chrome = .chromeMissing; setup.previewSet(chrome: .chromeMissing)
        shot("10-chrome-missing\(suffix)")
        chrome = .connected(browser: "Google Chrome"); setup.previewSet(chrome: chrome, wasConnected: true)
        shot("11-chrome-connected\(suffix)")
        check("connected: Continue\(suffix)", button("11-chrome-connected\(suffix)", "Continue")?["default"] as? Bool == true)
        chrome = .notConnected; setup.previewSet(chrome: .notConnected, wasConnected: true)
        shot("12-chrome-disconnected\(suffix)")
        check("lost connection is explained\(suffix)", text("12-chrome-disconnected\(suffix)", contains: "Disconnected"))
        press("Skip Chrome Setup")
        shot("13-ready-chrome-skipped\(suffix)")
        check("skip is honest\(suffix)", (results["13-ready-chrome-skipped\(suffix)"] as? [String: Any])?["page"] as? String == "ready" && text("13-ready-chrome-skipped\(suffix)", contains: "Chrome is not connected") && text("13-ready-chrome-skipped\(suffix)", contains: "Skipped"))
        // Revoked while the ready page is open: it must leave the ready page.
        set(ax: false, sr: true)
        shot("14-accessibility-turned-off\(suffix)")
        check("revocation leaves ready page\(suffix)", (results["14-accessibility-turned-off\(suffix)"] as? [String: Any])?["page"] as? String == "permissions" && text("14-accessibility-turned-off\(suffix)", contains: "Turned off in System Settings") && button("14-accessibility-turned-off\(suffix)", "Continue")?["enabled"] as? Bool == false)
        set(ax: true, sr: true)
        press("Continue")
        chrome = .connected(browser: "Google Chrome"); setup.previewSet(chrome: chrome, wasConnected: true)
        press("Continue")
        shot("15-ready-connected\(suffix)")
        check("ready: Done default\(suffix)", button("15-ready-connected\(suffix)", "Done")?["default"] as? Bool == true && text("15-ready-connected\(suffix)", contains: "Desktop Use is ready"))
        press("Back")
        check("back returns to chrome\(suffix)", setup.page == .chrome)
        press("Continue")
        press("Done")
        check("done closes\(suffix)", setup.window?.isVisible == false)
        // Reopening with everything granted lands on the ready summary.
        setup.show(); pump(0.4)
        check("reopen when ready shows summary\(suffix)", setup.page == .ready)
        setup.window?.close(); pump(0.2)
    }

    /// Captures the union of this process's open menu windows (and the status item when given).
    func captureMenus(_ name: String, including extra: CGRect? = nil) {
        let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
        var union = extra ?? .null
        for row in rows where (row[kCGWindowOwnerPID as String] as? Int) == Int(getpid()) && (row[kCGWindowLayer as String] as? Int ?? 0) == 101 {
            if let bounds = row[kCGWindowBounds as String] as? [String: Any], let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary) { union = union.union(rect) }
        }
        guard !union.isNull else { check("menu window visible for \(name)", false); return }
        union = union.insetBy(dx: -10, dy: -10)
        capture(["-R\(Int(union.minX)),\(Int(max(0, union.minY))),\(Int(union.width)),\(Int(union.height))"], name)
    }
    func popUp(_ menu: NSMenu, at point: NSPoint, name: String, width: CGFloat, height: CGFloat) {
        let timer = Timer(timeInterval: 0.6, repeats: false) { [unowned self] _ in
            self.captureMenus(name)
            menu.cancelTracking()
        }
        RunLoop.main.add(timer, forMode: .common)
        menu.popUp(positioning: nil, at: point, in: nil)
        pump(0.3)
    }
    func openStatusMenu(_ feedback: Feedback, name: String) {
        guard let button = feedback.item.button, let window = button.window, let menu = feedback.item.menu else { return }
        let frame = window.convertToScreen(button.convert(button.bounds, to: nil))
        let top = NSScreen.screens.first?.frame.maxY ?? 0
        let item = CGRect(x: frame.minX, y: top - frame.maxY, width: frame.width, height: frame.height)
        let timer = Timer(timeInterval: 0.7, repeats: false) { [unowned self] _ in
            self.captureMenus(name, including: item)
            menu.cancelTracking()
        }
        RunLoop.main.add(timer, forMode: .common)
        button.performClick(nil)
        pump(0.3)
        results[name] = feedback.state()["menu"]
    }

    func runMenu() {
        NSApp.appearance = NSAppearance(named: .darkAqua)
        let feedback = Feedback()
        let running = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular && $0.bundleIdentifier != Bundle.main.bundleIdentifier }
        func pid(_ bundle: String) -> pid_t? { running.first { $0.bundleIdentifier == bundle }?.processIdentifier }
        let finder = pid("com.apple.finder")
        let browserPid = pid("com.google.Chrome")
        let other = running.first { ![finder, browserPid].contains($0.processIdentifier) && $0.bundleIdentifier != "com.apple.finder" }
        do {
            try feedback.begin(app: "Finder", operation: "observing", session: "A", pid: finder); feedback.finish()
            try feedback.begin(app: "Chrome", operation: "browser", session: "B", pid: browserPid, taskId: "task-B"); feedback.finish()
            try feedback.begin(app: other?.localizedName ?? "App", operation: "type_text", session: "A", pid: other?.processIdentifier)
        } catch { check("menu begin", false, error) }
        pump(0.6)
        let state = feedback.state()
        let targets = state["targets"] as? [[String: Any]] ?? []
        check("targets listed once per app", targets.count == 3, targets.map { $0["name"] ?? "" })
        check("browser target keeps task id", targets.contains { $0["kind"] as? String == "browser" && ($0["taskIds"] as? [String]) == ["task-B"] })
        openStatusMenu(feedback, name: "20-menu-active")
        if let rows = feedback.item.menu?.items.filter({ $0.submenu != nil }), let first = rows.first(where: { $0.title.contains("Finder") || $0.representedObject as? String == "com.apple.finder" }) ?? rows.first, let submenu = first.submenu {
            let top = NSScreen.screens.first?.frame.maxY ?? 0
            let frame = feedback.item.button.flatMap { $0.window?.convertToScreen($0.convert($0.bounds, to: nil)) } ?? .zero
            popUp(submenu, at: NSPoint(x: frame.minX + 280, y: frame.minY - 60), name: "21-menu-stop-using-submenu", width: 300, height: 120)
            _ = top
        }
        // Stop Chrome: blocked for the sessions running now, not for a new session, not for other apps.
        let chromeKey = targets.first { $0["kind"] as? String == "browser" }?["key"] as? String ?? ""
        feedback.stopTarget(chromeKey)
        let stopped = feedback.state()["stoppedTargets"] as? [[String: Any]] ?? []
        check("stopped target lists sessions and task ids", stopped.first.map { ($0["sessions"] as? [String]) == ["A", "B"] && ($0["taskIds"] as? [String]) == ["task-B"] } ?? false, stopped)
        do { try feedback.begin(app: "Chrome", operation: "browser", session: "B", pid: browserPid, taskId: "task-B"); feedback.finish(); check("stopped app refused for running session", false) }
        catch let error as Failure { check("stopped app refused for running session", error.code == "app_stopped_by_user", error.code) } catch { check("stopped app refused", false, error) }
        do { try feedback.begin(app: "Chrome", operation: "browser", session: "C", pid: browserPid, taskId: "task-C"); feedback.finish(); check("new session may use the app", true) }
        catch { check("new session may use the app", false, error) }
        do { try feedback.check(); check("in-flight action on another app continues", true) } catch { check("in-flight action on another app continues", false, error) }
        do { try feedback.begin(app: "Finder", operation: "observing", session: "B", pid: finder); feedback.finish(); check("other app continues for stopped session", true) }
        catch { check("other app continues for stopped session", false, error) }
        // Stop the app whose action is in flight: its next check fails.
        let inFlight = (feedback.state()["targets"] as? [[String: Any]] ?? []).first { $0["busy"] as? Bool == true }?["key"] as? String ?? ""
        feedback.stopTarget(inFlight)
        do { try feedback.check(); check("in-flight action on stopped app stops", false) }
        catch let error as Failure { check("in-flight action on stopped app stops", error.code == "app_stopped_by_user", error.code) } catch {}
        feedback.finish()
        openStatusMenu(feedback, name: "22-menu-after-stop")
        feedback.endTurn(session: "B")
        do { try feedback.begin(app: "Chrome", operation: "browser", session: "B", pid: browserPid); feedback.finish(); check("block clears when the task ends", true) }
        catch { check("block clears when the task ends", false, error) }
        // Global pause keeps the item visible and refuses input.
        feedback.perform(Selector(("togglePause")))
        openStatusMenu(feedback, name: "23-menu-paused")
        let menu = feedback.state()["menu"] as? [[String: Any]] ?? []
        check("pause title stays pinned", menu.contains { $0["title"] as? String == "Resume computer use" })
        do { try feedback.check(); check("paused refuses input", false) } catch let error as Failure { check("paused refuses input", error.code == "operator_paused") } catch {}
        feedback.perform(Selector(("togglePause")))
        for session in ["A", "B", "C"] { feedback.endTurn(session: session) }
        check("status item hides when idle", feedback.state()["statusItemVisible"] as? Bool == false)
        results["menuFinalState"] = feedback.state()
    }

    func run() {
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        NSApp.activate(ignoringOtherApps: true)
        runSetup(appearance: .aqua, suffix: "-light")
        runSetup(appearance: .darkAqua, suffix: "-dark")
        runMenu()
        let report: [String: Any] = ["label": "PREVIEW — injected states; not proof of macOS permission changes", "checks": checks, "readback": results]
        if let data = try? JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys]) { try? data.write(to: out.appendingPathComponent("preview.json")) }
        let failed = checks.filter { $0["passed"] as? Bool != true }.count
        print("{\"checks\":\(checks.count),\"failed\":\(failed),\"output\":\"\(out.path)\"}")
        exit(failed == 0 ? 0 : 1)
    }
}

@main
enum SetupPreview {
    static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let runner = Runner(out: URL(fileURLWithPath: CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "artifacts/setup-preview"))
        DispatchQueue.main.async { runner.run() }
        app.run()
    }
}
