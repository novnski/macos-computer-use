import AppKit

// PREVIEW harness for the setup window and the status menu. It compiles the shipped
// native/Permissions.swift and native/Feedback.swift, replaces only the state readers with fixed
// values, and suppresses every system side effect. Its images and readback show how the real UI
// renders each state; they do not prove that macOS permission switches changed.

struct Failure: Error {
    let code: String
    let message: String
}
func fail(_ code: String, _ message: String) throws -> Never { throw Failure(code: code, message: message) }

// Stand-ins for the worker parts the shipped Feedback.swift and ForegroundPolicy.swift call.
final class FocusGuard {
    static let shared = FocusGuard()
    func noteTarget(pids: Set<pid_t>, bundleId: String?, name: String, session: String, operation: String, feedback: Feedback) {}
    func allowActivation(_ pid: pid_t, seconds: TimeInterval = 3) {}
}
enum ForegroundLease { static var userIdle: TimeInterval { 3600 } }
/// Capture.swift asks whether a window is being recorded; the preview never records.
final class SessionRecording {
    let pid: pid_t = 0
    func frame(after requested: Date, timeout: TimeInterval) -> CGImage? { nil }
}
final class SessionRecordings {
    static let shared = SessionRecordings()
    func recording(windowId: Int) -> SessionRecording? { nil }
}
// Stand-ins for the worker parts the shipped Feedback.swift reaches that this harness does not
// compile (cursors, presence, keep-awake, the activity store and the windows opened from the menu).
final class AgentCursor {
    final class Drawing { var color: NSColor = .systemBlue }
    let drawing = Drawing()
    let panel = NSPanel()
    var shown: Bool { false }
}
final class AgentCursors {
    private(set) var cursors: [String: AgentCursor] = [:]
    var state: () -> (busy: Set<String>, active: Set<String>) = { ([], []) }
    var reduceMotion: Bool { false }
    var reduceMotionSource: String { "system" }
    func cursor(_ session: String) -> AgentCursor { if let c = cursors[session] { return c }; let c = AgentCursor(); cursors[session] = c; return c }
    func refresh(busy: Set<String>, active: Set<String>) {}
    func remove(session: String) { cursors.removeValue(forKey: session) }
    func hide(pids: Set<pid_t>) {}
    func hideAll() {}
    func move(session: String, label: String, to point: CGPoint, above windowId: Int?, pid: pid_t?, pressed: Bool, check: () throws -> Void) throws { try check() }
    func press(session: String, check: () throws -> Void) throws { try check() }
    func target(session: String, pid: pid_t) -> Int? { nil }
    func json() -> [[String: Any]] { [] }
}
final class Presence {
    static let shared = Presence()
    func began(session: String, key: String, name: String, pid: pid_t?) {}
    func ended(session: String) {}
    func stopped() {}
    func state() -> [String: Any] { [:] }
}
final class KeepAwake {
    static let shared = KeepAwake()
    func update(active: Bool, inFlight: Bool) {}
    func sessionEnded(_ session: String) {}
    func json() -> [String: Any] { [:] }
}
final class SessionClients {
    static let shared = SessionClients()
    func display(_ session: String) -> String { "Agent \(session)" }
}
final class ActivityStore {
    static let shared = ActivityStore()
    func status() -> [String: Any] { [:] }
}
final class UserSettings {
    static let shared = UserSettings()
    static let changed = Notification.Name("preview.settings.changed")
    struct Values { var menuBarAlways = false; var cursorLabel = "client" }
    var values = Values()
    var json: [String: Any] { [:] }
}
final class InterfaceSounds {
    static let shared = InterfaceSounds()
    func play(_ event: String) {}
}
final class TimelineWindow {
    static let shared = TimelineWindow()
    func makeMenuItems() -> [NSMenuItem] { [NSMenuItem(title: "Activity Timeline…", action: nil, keyEquivalent: "")] }
}
final class SettingsWindow {
    static let shared = SettingsWindow()
    func makeMenuItem() -> NSMenuItem { NSMenuItem(title: "Settings…", action: nil, keyEquivalent: ",") }
}
/// The preview is not an E2E test worker: its windows open normally for the screenshots.
enum TestWorker { static let flagged = false }
/// Permissions.swift asks whether a Screen Recording restart may run; the preview never restarts.
enum ScreenAccessRestart {
    static var idle: Bool { true }
    static var reopenArguments: [String] { [] }
    static func checkPending(_ completion: @escaping (Bool) -> Void) { completion(false) }
}
/// The capture confirmation check looks for protected system alerts; the preview shows none.
/// native/FrontApp.swift is not compiled into the preview; ForegroundPolicy's turn-end restore names it.
enum FrontApp {
    enum Route { case activate }
    static let routes: [Route] = []
    static func isFront(_ pid: pid_t) -> Bool { false }
    @discardableResult
    static func bring(_ app: NSRunningApplication, routes: [Route], budget: TimeInterval, check: () throws -> Void) rethrows -> (confirmed: Bool, methods: [String]) { (false, []) }
}
enum ProtectedSystemUI {
    struct Identity { let bundleId: String; let name: String }
    static func identity(_ pid: pid_t) -> Identity { Identity(bundleId: "", name: "") }
    static func protectedKind(bundleId: String, pid: pid_t? = nil) -> String? { nil }
}
struct BlockerSummary {
    var texts: [String] = []
    init(_ root: AXUIElement, pid: pid_t, title: String, deadline: Date) {}
}
/// The menu-bar item lists pending Automation prompts; the preview has none.
enum AutomationPrompt {
    struct Pending { let targetName: String; let message: String }
    static var shown: [Pending] { [] }
}
final class ConsentApps {
    static let shared = ConsentApps()
    func makeMenuItem() -> NSMenuItem { NSMenuItem(title: "Apps…", action: nil, keyEquivalent: "") }
}

final class Runner {
    let out: URL
    var ax = false
    var sr = false
    var chrome: ChromeStatus = .notConnected
    /// Injected Paste from Other Apps setting and window-title evidence (never the live values).
    var paste: PasteboardPrivacy.Behavior = .alwaysAllow
    var titles: ScreenAccessStatus.Titles = .hidden
    /// What the injected ScreenCaptureKit reports now, and what a recheck will report.
    var consent = ScreenCaptureConsent.Snapshot(state: .ok, unconfirmed: false)
    var consentAfterRecheck = ScreenCaptureConsent.Snapshot(state: .ok, unconfirmed: false)
    var recheckDelay: TimeInterval = 0.4
    var rechecks = 0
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
        setup.environment = SetupEnvironment(accessibility: { [unowned self] in self.ax }, screenRecording: { [unowned self] in self.sr }, chrome: { [unowned self] in self.chrome }, screenCapture: { [unowned self] in self.consent }, recheckScreenCapture: { [unowned self] done in
            self.rechecks += 1
            // Run-loop timer, like the live check: the harness itself runs inside a main-queue block.
            RunLoop.main.add(Timer(timeInterval: self.recheckDelay, repeats: false) { _ in self.consent = self.consentAfterRecheck; done(self.consent) }, forMode: .common)
        }, previewLabel: "not live", pasteboard: { [unowned self] in self.paste }, windowTitles: { [unowned self] in self.titles }, browsers: { [ChromiumBrowser.all[0]] })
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
        check("reopen guidance\(suffix)", text("04-screen-recording-needs-reopen\(suffix)", contains: "reopen macOS Computer Use Worker") && button("04-screen-recording-needs-reopen\(suffix)", "Reopen App") != nil)
        set(ax: true, sr: true)
        shot("05-permissions-allowed\(suffix)")
        check("both allowed: Continue default\(suffix)", button("05-permissions-allowed\(suffix)", "Continue")?["enabled"] as? Bool == true && button("05-permissions-allowed\(suffix)", "Continue")?["default"] as? Bool == true)
        chrome = .notConnected; setup.previewSet(chrome: .notConnected)
        press("Continue")
        shot("06-chrome-not-connected\(suffix)")
        check("chrome: explicit skip, not default\(suffix)", button("06-chrome-not-connected\(suffix)", "Skip Browser Setup")?["default"] as? Bool == false && text("06-chrome-not-connected\(suffix)", contains: "Browsers stay disconnected"))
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
        press("Skip Browser Setup")
        shot("13-ready-chrome-skipped\(suffix)")
        check("skip is honest\(suffix)", (results["13-ready-chrome-skipped\(suffix)"] as? [String: Any])?["page"] as? String == "ready" && text("13-ready-chrome-skipped\(suffix)", contains: "No browser is connected") && text("13-ready-chrome-skipped\(suffix)", contains: "Skipped"))
        // Revoked while the ready page is open: it must leave the ready page.
        set(ax: false, sr: true)
        shot("14-accessibility-turned-off\(suffix)")
        check("revocation leaves ready page\(suffix)", (results["14-accessibility-turned-off\(suffix)"] as? [String: Any])?["page"] as? String == "permissions" && text("14-accessibility-turned-off\(suffix)", contains: "Turned off in System Settings") && button("14-accessibility-turned-off\(suffix)", "Continue")?["enabled"] as? Bool == false)
        set(ax: true, sr: true)
        press("Continue")
        chrome = .connected(browser: "Google Chrome"); setup.previewSet(chrome: chrome, wasConnected: true)
        press("Continue")
        shot("15-ready-connected\(suffix)")
        check("ready: Done default\(suffix)", button("15-ready-connected\(suffix)", "Done")?["default"] as? Bool == true && text("15-ready-connected\(suffix)", contains: "macOS Computer Use is ready"))
        press("Back")
        check("back returns to chrome\(suffix)", setup.page == .chrome)
        press("Continue")
        press("Done")
        check("done closes\(suffix)", setup.window?.isVisible == false)
        // Reopening with everything granted lands on the ready summary.
        setup.show(); pump(0.6)
        check("reopen when ready shows summary\(suffix)", setup.page == .ready)
        setup.window?.close(); pump(0.2)
        let declined = ScreenCaptureConsent.Snapshot(state: .declined, unconfirmed: false)
        let confirmed = ScreenCaptureConsent.Snapshot(state: .ok, unconfirmed: false)
        // The opening check is still out: no transient "ready", Done stays off.
        consent = ScreenCaptureConsent.Snapshot(state: .unknown, unconfirmed: false); consentAfterRecheck = confirmed; recheckDelay = 2
        UserDefaults.standard.removeObject(forKey: "setupChromeSkipped")
        let opened = rechecks
        setup.show(); pump(0.3)
        shot("16-screen-capture-checking\(suffix)")
        check("opening check pending keeps Done off\(suffix)", rechecks == opened + 1 && (results["16-screen-capture-checking\(suffix)"] as? [String: Any])?["screenState"] as? String == "checking" && button("16-screen-capture-checking\(suffix)", "Done")?["enabled"] as? Bool == false, results["16-screen-capture-checking\(suffix)"] ?? [:])
        pump(2.2)
        check("confirmed opening check enables Done\(suffix)", setup.readback()["screenState"] as? String == "ok" && (setup.readback()["items"] as? [[String: Any]] ?? []).contains { $0["button"] as? String == "Done" && $0["enabled"] as? Bool == true })
        setup.window?.close(); pump(0.2)
        // Granted per CGPreflight, ScreenCaptureKit already refused (userDeclined): opening shows the
        // instruction and does not retry the known refusal by itself.
        consent = declined; consentAfterRecheck = declined; recheckDelay = 0.4
        let before = rechecks
        setup.show(); pump(0.5)
        shot("17-screen-recording-confirmation-pending\(suffix)")
        let pending = results["17-screen-recording-confirmation-pending\(suffix)"] as? [String: Any]
        check("known refusal is not retried on open\(suffix)", rechecks == before, rechecks - before)
        check("preflight true + capture declined is not ready\(suffix)", pending?["page"] as? String == "permissions" && pending?["screenRecording"] as? Bool == true && pending?["screenCapture"] as? String == "declined" && button("17-screen-recording-confirmation-pending\(suffix)", "Continue")?["enabled"] as? Bool == false, pending ?? [:])
        check("pending confirmation is explained\(suffix)", text("17-screen-recording-confirmation-pending\(suffix)", contains: "Choose Allow in its Screen Recording prompt") && text("17-screen-recording-confirmation-pending\(suffix)", contains: "Confirm Screen Recording to continue") && button("17-screen-recording-confirmation-pending\(suffix)", "Check Again") != nil)
        for _ in 0..<5 { setup.refresh() }
        pump(1.2)
        check("refresh never calls ScreenCaptureKit\(suffix)", rechecks == before, rechecks - before)
        press("Check Again")
        check("recheck shows progress\(suffix)", (setup.readback()["items"] as? [[String: Any]] ?? []).contains { $0["text"] as? String == "Checking with macOS…" })
        pump(0.6)
        shot("18-screen-recording-still-pending\(suffix)")
        check("recheck still declined stays blocked\(suffix)", rechecks == before + 1 && text("18-screen-recording-still-pending\(suffix)", contains: "Checked just now") && button("18-screen-recording-still-pending\(suffix)", "Continue")?["enabled"] as? Bool == false)
        // A check that times out is not a confirmation.
        consentAfterRecheck = ScreenCaptureConsent.Snapshot(state: .unknown, unconfirmed: true)
        consent = consentAfterRecheck; setup.refresh(); pump(0.2)
        shot("19-screen-capture-unconfirmed\(suffix)")
        check("timed-out check is not success\(suffix)", text("19-screen-capture-unconfirmed\(suffix)", contains: "did not answer the screen capture check") && button("19-screen-capture-unconfirmed\(suffix)", "Continue")?["enabled"] as? Bool == false && !text("19-screen-capture-unconfirmed\(suffix)", contains: "Allowed\n"))
        consentAfterRecheck = confirmed
        press("Check Again"); pump(0.7)
        shot("20-screen-recording-confirmed\(suffix)")
        check("confirmed capture restores Continue\(suffix)", button("20-screen-recording-confirmed\(suffix)", "Continue")?["enabled"] as? Bool == true && (results["20-screen-recording-confirmed\(suffix)"] as? [String: Any])?["screenState"] as? String == "ok")
        // A missing grant stays "Not allowed", never "confirmation pending".
        consent = declined; set(ax: true, sr: false)
        check("missing grant is not shown as pending confirmation\(suffix)", !(setup.readback()["items"] as? [[String: Any]] ?? []).contains { ($0["text"] as? String)?.contains("asking you to confirm") == true })
        consent = confirmed; set(ax: true, sr: true)
        setup.window?.close(); pump(0.2)
    }

    /// Paste from Other Apps row and the passive Remote Desktop hint. Optional rows never block setup.
    func runPaste() {
        NSApp.appearance = NSAppearance(named: .aqua)
        ax = false; sr = false; titles = .hidden; paste = .alwaysDeny; chrome = .notConnected
        setup.show(); pump(0.5)
        shot("24-paste-denied")
        let denied = results["24-paste-denied"] as? [String: Any]
        check("paste row shown on macOS 15.4+", denied?["pasteRow"] as? Bool == true && denied?["pasteboard"] as? String == "always_deny", denied ?? [:])
        check("paste deny is explained", text("24-paste-denied", contains: "Denied. Formatted paste and browser clipboard reads are refused"))
        let requests = setup.pasteSettingsRequests
        press("Open Settings")
        check("paste Open Settings counted, no side effect in preview", setup.pasteSettingsRequests == requests + 1)
        paste = .ask; setup.refresh(); pump(0.2)
        shot("25-paste-ask")
        check("paste ask mode warns", text("25-paste-ask", contains: "macOS asks each time"))
        paste = .systemDefault; setup.refresh(); pump(0.2)
        shot("26-paste-not-set")
        check("paste default is not a grant", text("26-paste-not-set", contains: "Not set.") && (results["26-paste-not-set"] as? [String: Any])?["pasteboard"] as? String == "default")
        // Preflight false, but other apps' window titles are visible: possibly a Remote Desktop grant.
        titles = .visible; setup.refresh(); pump(0.2)
        shot("27-screen-remote-desktop-hint")
        let hint = results["27-screen-remote-desktop-hint"] as? [String: Any]
        // The Remote Desktop pane exists from macOS 15; before that the hint is not offered.
        let expectsHint = ScreenAccessStatus.remoteDesktopPane
        check(expectsHint ? "remote desktop evidence explained, not a grant" : "no remote desktop hint before macOS 15",
              text("27-screen-remote-desktop-hint", contains: "A Remote Desktop grant may apply") == expectsHint && hint?["screenRecording"] as? Bool == false && button("27-screen-remote-desktop-hint", "Continue")?["enabled"] as? Bool == false, hint ?? [:])
        titles = .hidden; setup.refresh(); pump(0.2)
        check("no remote desktop hint without evidence", !(setup.readback()["items"] as? [[String: Any]] ?? []).contains { ($0["text"] as? String)?.contains("Remote Desktop") == true })
        paste = .alwaysDeny; set(ax: true, sr: true)
        shot("28-paste-denied-required-allowed")
        check("denied paste does not block Continue", button("28-paste-denied-required-allowed", "Continue")?["enabled"] as? Bool == true)
        paste = .alwaysAllow; setup.refresh(); pump(0.2)
        shot("29-paste-allowed")
        check("allowed paste row has no action", (results["29-paste-allowed"] as? [String: Any])?["pasteboard"] as? String == "always_allow" && button("29-paste-allowed", "Open Settings") == nil && text("29-paste-allowed", contains: "Allowed"))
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
        runPaste()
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
