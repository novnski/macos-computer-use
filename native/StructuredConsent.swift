import AppKit
import Foundation

/// Resolve `shortcut_run` and `script_run` targets for explicit user blocklists and worker-UI
/// protection. The MCP host owns approval; no per-app grants or tiers are evaluated here.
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
