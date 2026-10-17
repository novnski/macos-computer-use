import AppKit
import IOKit

/// The user's foreground policy: whether macOS Computer Use may bring an app to the front or act in the
/// user's foreground (macos_activate_app, foreground paste and shortcuts, foreground leases).
///
/// - never (default): refused with `foreground_blocked_by_policy`; nothing is activated or sent.
/// - when_idle: allowed only after `idleSeconds` (default 30) without input, and the user's
///   foreground is restored afterwards (a lease restores at once; macos_activate_app at turn end).
/// - always: allowed (leases still wait for their own idle threshold and restore).
///
/// Only the user changes it, from the menu-bar item. The value lives in the worker's persistent
/// defaults domain; launch arguments (NSArgumentDomain) are ignored so that a process launching the
/// worker cannot raise it, and no native method sets it, so MCP callers can only read it.
final class ForegroundPolicy: NSObject, NSMenuDelegate {
    static let shared = ForegroundPolicy()
    enum Mode: String, CaseIterable {
        case never, whenIdle = "when_idle", always
        var title: String {
            switch self {
            case .never: return "Never bring apps to the front"
            case .whenIdle: return "Only when I'm away (\(Int(ForegroundPolicy.shared.idleSeconds)) s idle)"
            case .always: return "Always allow"
            }
        }
    }
    static let modeKey = "ForegroundPolicy"
    static let idleKey = "ForegroundPolicyIdleSeconds"
    private let domain = Bundle.main.bundleIdentifier ?? "dev.novnski.macos-computer-use.worker"
    private var menuItem: NSMenuItem?
    /// Set while an authorized foreground lease runs its action, so its own foreground input passes.
    private(set) var leaseDepth = 0
    /// macos_activate_app under when_idle: whom to give the foreground back to at turn end.
    private var activations: [String: (previous: NSRunningApplication, target: NSRunningApplication)] = [:]

    private func stored(_ key: String) -> Any? { UserDefaults.standard.persistentDomain(forName: domain)?[key] }
    var mode: Mode { (stored(Self.modeKey) as? String).flatMap(Mode.init(rawValue:)) ?? .never }
    var idleSeconds: TimeInterval {
        guard let value = (stored(Self.idleKey) as? NSNumber)?.doubleValue, value >= 5, value <= 3600 else { return 30 }
        return value
    }
    /// The Settings window's choice (the user's own; no worker method calls this).
    func setMode(_ mode: Mode) { set(mode) }
    /// Called only from the menu-bar item and Settings.
    private func set(_ mode: Mode) {
        var values = UserDefaults.standard.persistentDomain(forName: domain) ?? [:]
        values[Self.modeKey] = mode.rawValue
        UserDefaults.standard.setPersistentDomain(values, forName: domain)
        updateMenu()
    }

    /// IOHIDSystem's idle timer (what screen savers use), else the HID event-state counters. The
    /// smaller of the two is used, so other processes' synthetic session input also counts as
    /// activity: this errs toward refusing. Whether HIDIdleTime excludes synthetic events was not
    /// verified here.
    static func hidIdleTime() -> TimeInterval? {
        let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOHIDSystem"))
        guard service != 0 else { return nil }
        defer { IOObjectRelease(service) }
        guard let value = IORegistryEntryCreateCFProperty(service, "HIDIdleTime" as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue() as? NSNumber else { return nil }
        return value.doubleValue / 1_000_000_000
    }
    static var inputIdle: TimeInterval {
        let events = ForegroundLease.userIdle
        guard let hid = hidIdleTime() else { return events }
        return min(hid, events)
    }

    private func blocked(_ operation: String, _ detail: String) -> Failure {
        Failure(code: "foreground_blocked_by_policy", message: "\(detail) Nothing was activated or sent (\(operation)). Use background delivery, or ask the user to change \"Apps in front\" in the macOS Computer Use menu-bar item; agents cannot change this setting.")
    }
    private func requireAllowed(_ operation: String) throws {
        switch mode {
        case .always: return
        case .never: throw blocked(operation, "The user's foreground policy is \"never\": macOS Computer Use does not bring apps to the front or act in the user's foreground.")
        case .whenIdle:
            let idle = Self.inputIdle
            guard idle >= idleSeconds else {
                throw blocked(operation, "The user's foreground policy allows the foreground only after \(Int(idleSeconds)) s without input; the last input was \(Int(idle)) s ago.")
            }
        }
    }
    /// Before macos_activate_app. Returns the app to give the foreground back to under when_idle.
    func authorizeActivation(_ operation: String) throws -> NSRunningApplication? {
        try requireAllowed(operation)
        return mode == .whenIdle ? NSWorkspace.shared.frontmostApplication : nil
    }
    func didActivate(_ target: NSRunningApplication, previous: NSRunningApplication?, session: String) {
        guard let previous = previous, previous.processIdentifier != target.processIdentifier else { return }
        activations[session] = (previous, target)
    }
    /// Turn end under when_idle: give the foreground back if the activated app is still in front
    /// and nobody is typing or pointing right now (a returning user who switched apps keeps theirs).
    func restoreActivation(session: String) {
        guard let entry = activations.removeValue(forKey: session), !entry.previous.isTerminated,
              NSWorkspace.shared.frontmostApplication?.processIdentifier == entry.target.processIdentifier,
              Self.inputIdle >= 2 else { return }
        FocusGuard.shared.allowActivation(entry.previous.processIdentifier)
        _ = entry.previous.activate(options: [])
    }
    /// Before session-level input to the frontmost app (foreground paste, shortcuts).
    func authorizeForegroundInput(_ operation: String) throws {
        if leaseDepth > 0 { return }
        try requireAllowed(operation)
    }
    /// The idle time a lease must wait for under this policy, or a refusal under "never".
    func leaseIdle(_ requested: TimeInterval) throws -> TimeInterval {
        if mode == .never { try requireAllowed("foreground lease") }
        return mode == .whenIdle ? max(requested, idleSeconds) : requested
    }
    func authorizeLease() throws { try requireAllowed("foreground lease") }
    /// How to send input that needs the app in front, for refusal messages: the exact parameter
    /// when the policy allows it (docs/features/tool-loop.md, section 6).
    var frontRoute: String {
        mode == .never
            ? "The user's foreground policy is \"never\", so it cannot be brought to the front; use a menu command (macos_menu) or ask the user."
            : "Pass foreground: \"lease\" (or delivery \"foreground\") to send it with the app in front for this action; the user's app comes back afterwards."
    }
    /// Re-checked at every lease checkpoint: switching to "never" ends a running lease.
    func checkDuringLease() throws {
        if mode == .never { throw blocked("foreground lease", "The user set the foreground policy to \"never\" during the lease; it was ended and the foreground restored.") }
    }
    func withLease<T>(_ body: () throws -> T) rethrows -> T {
        leaseDepth += 1
        defer { leaseDepth -= 1 }
        return try body()
    }

    var json: [String: Any] {
        ["mode": mode.rawValue, "idleSeconds": Int(idleSeconds), "inputIdleSeconds": (Self.inputIdle * 10).rounded() / 10,
         "hidIdleTimeAvailable": Self.hidIdleTime() != nil, "changeableBy": "user, from the macOS Computer Use menu-bar item"]
    }

    // MARK: Menu-bar item

    func makeMenuItem() -> NSMenuItem {
        let item = NSMenuItem(title: "Apps in front", action: nil, keyEquivalent: "")
        item.image = NSImage(systemSymbolName: "macwindow.on.rectangle", accessibilityDescription: nil)
        item.image?.isTemplate = true
        let submenu = NSMenu(title: "Apps in front")
        submenu.autoenablesItems = false
        submenu.delegate = self
        for mode in Mode.allCases {
            let entry = NSMenuItem(title: mode.title, action: #selector(choose(_:)), keyEquivalent: "")
            entry.target = self
            entry.representedObject = mode.rawValue
            submenu.addItem(entry)
        }
        item.submenu = submenu
        menuItem = item
        updateMenu()
        return item
    }
    @objc private func choose(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String, let mode = Mode(rawValue: raw) else { return }
        set(mode)
    }
    func menuNeedsUpdate(_ menu: NSMenu) { updateMenu() }
    private func updateMenu() {
        guard let item = menuItem else { return }
        let current = mode
        if #available(macOS 14.4, *) { item.subtitle = current.title }
        item.toolTip = current.title
        for entry in item.submenu?.items ?? [] {
            let entryMode = (entry.representedObject as? String).flatMap(Mode.init(rawValue:))
            entry.state = entryMode == current ? .on : .off
            if let entryMode = entryMode { entry.title = entryMode.title }
        }
    }
}

/// The operator's default for scripts' Automation prompts (docs/features/tool-loop.md, section 11r):
/// `defaults write <worker bundle ID> AutomationPrompt allow` makes a script run that does not pass
/// `allowAutomationPrompt` ask macOS for permission (an unattended guest whose helper answers the
/// prompt). Unset, a run never asks unless it passes `allowAutomationPrompt: true`. Like the
/// foreground policy, only the persistent domain counts, so launch arguments cannot set it and no
/// worker method changes it.
enum AutomationPromptDefault {
    static let key = "AutomationPrompt"
    static var allows: Bool {
        let domain = Bundle.main.bundleIdentifier ?? "dev.novnski.macos-computer-use.worker"
        return UserDefaults.standard.persistentDomain(forName: domain)?[key] as? String == "allow"
    }
}
