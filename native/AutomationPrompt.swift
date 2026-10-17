import AppKit
import ApplicationServices

/// macOS's Automation prompt for the Scripts helper ("“macOS Computer Use Scripts” wants access to
/// control “System Events”…", shown by UserNotificationCenter or another protected agent;
/// docs/features/tool-loop.md, section 9). Until someone answers it the script waits and the worker
/// will not act around the protected window, so the agent gets `automation_prompt_pending` naming
/// the app, and the menu-bar panel asks the user to answer. Found the way
/// ScreenCaptureConsent.confirmationOnScreen() finds the capture confirmation: window owners and
/// the static text of protected system UI only.
enum AutomationPrompt {
    static let helperName = "macOS Computer Use Scripts"

    struct Pending {
        /// The app the helper asks to control, from the prompt's text; nil when it names none.
        let target: String?
        let ownerPid: pid_t
        let ownerBundleId: String
        let ownerName: String
        let windowId: Int
        var targetName: String { target ?? "an app" }
        var json: [String: Any] {
            ["helper": AutomationPrompt.helperName, "target": target ?? NSNull(), "windowId": windowId,
             "owner": ["pid": Int(ownerPid), "bundleId": ownerBundleId, "name": ownerName]]
        }
        var message: String {
            "macOS is asking the user whether “\(AutomationPrompt.helperName)” may control “\(targetName)”: its Automation prompt (\(ownerName)) is on screen and nobody has answered it. Ask the user to answer it (Allow lets scripts control \(targetName)); computer use never answers or acts around it."
        }
    }

    /// Every on-screen prompt naming the Scripts helper. Bounded by `seconds` of AX reads.
    static func onScreen(seconds: TimeInterval = 1) -> [Pending] {
        guard AXIsProcessTrusted(),
              let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return [] }
        let deadline = Date().addingTimeInterval(seconds)
        var found: [Pending] = []
        var checked = Set<pid_t>()
        for row in rows {
            guard Date() < deadline, let pid = row[kCGWindowOwnerPID as String] as? pid_t, checked.insert(pid).inserted else { continue }
            let identity = ProtectedSystemUI.identity(pid)
            guard ProtectedSystemUI.protectedKind(bundleId: identity.bundleId, pid: pid) != nil else { continue }
            let app = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(app, 0.5)
            var value: CFTypeRef?
            guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &value) == .success,
                  let windows = value as? [AXUIElement] else { continue }
            for window in windows {
                let texts = BlockerSummary(window, pid: pid, title: "", deadline: deadline).texts
                guard texts.contains(where: { $0.contains(helperName) }) else { continue }
                found.append(Pending(target: target(in: texts), ownerPid: pid, ownerBundleId: identity.bundleId, ownerName: identity.name,
                                     windowId: TopologyPrivate.windowID(window) ?? 0))
            }
        }
        return found
    }
    /// The other quoted name in the text that names the helper.
    static func target(in texts: [String]) -> String? {
        let pattern = try? NSRegularExpression(pattern: "[“\"«„「]([^”\"»“」]{1,120})[”\"»“」]")
        for text in texts where text.contains(helperName) {
            let range = NSRange(text.startIndex..., in: text)
            for match in pattern?.matches(in: text, range: range) ?? [] {
                guard let inner = Range(match.range(at: 1), in: text) else { continue }
                let name = String(text[inner]).trimmingCharacters(in: .whitespaces)
                if name != helperName, !name.isEmpty { return name }
            }
        }
        return nil
    }
    /// The prompt for `app` (or one naming no app), if one is on screen.
    static func pending(for app: String) -> Pending? {
        onScreen().first { $0.target == nil || $0.target == app }
    }

    // MARK: Menu-bar panel

    /// The prompts the menu-bar panel lists (main thread). Refreshed every 2 s while any shows.
    private(set) static var shown: [Pending] = []
    private static var poll: Timer?
    private static let queue = DispatchQueue(label: "automation-prompt")
    /// Called with what a caller just found (any thread).
    static func note(_ prompts: [Pending]) {
        DispatchQueue.main.async { update(prompts) }
    }
    private static func update(_ prompts: [Pending]) {
        if prompts.map(\.targetName) != shown.map(\.targetName) {
            shown = prompts
            Feedback.current?.automationPromptsChanged()
        }
        if prompts.isEmpty { poll?.invalidate(); poll = nil; return }
        guard poll == nil else { return }
        let timer = Timer(timeInterval: 2, repeats: true) { _ in queue.async { let now = onScreen(); note(now) } }
        RunLoop.main.add(timer, forMode: .common)
        poll = timer
    }
}
