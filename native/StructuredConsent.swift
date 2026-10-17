import AppKit
import Foundation

/// What `shortcut_run` and `script_run` act on, for consent (docs/features/structured-actions.md).
/// App rules are off by default (docs/features/consent.md): a call the user's MCP client allowed
/// runs. With the user's "Use app rules" switch on, these are ordinary app targets: a script needs
/// what its target app needs for input, and a shortcut run is an input operation on Shortcuts.
/// Invalid requests and scripts the static check refuses have no target, so they fail before any
/// prompt with the same error.
enum StructuredConsent {
    static func shortcutTarget(_ input: [String: Any]) -> ConsentTarget? {
        guard (try? ShortcutsCLI.validate(input)) != nil,
              let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.apple.shortcuts") else { return nil }
        if let app = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.shortcuts").first { return ConsentTarget.of(app) }
        return ConsentTarget.of(installed: url)
    }
    static func scriptTarget(_ worker: Worker, _ input: [String: Any]) -> ConsentTarget? {
        guard let identity = input["app"] as? String, !identity.isEmpty, let app = try? worker.resolve(identity, allowProtected: true),
              ProtectedSystemUI.protectedKind(bundleId: app.bundleIdentifier ?? "", pid: app.processIdentifier) == nil,
              (try? ScriptRuns.validate(input, ScriptTarget(app))) != nil else { return nil }
        return ConsentTarget.of(app)
    }
}
