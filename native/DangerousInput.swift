import Foundation

/// Refuses system chords (log out, lock, force quit, empty trash, shut down…), the menu commands
/// with the same effects, and download-and-run shell pipes typed into apps that run commands.
/// An app's "System shortcuts and shell pipes" switch in the Apps view lifts the guard for it.
/// Checked before anything is sent, so a refusal never has an uncertain outcome.
enum DangerousInput {
    private static let modifierNames: [String: String] = [
        "cmd": "cmd", "command": "cmd", "meta": "cmd", "super": "cmd", "ctrl": "ctrl", "control": "ctrl",
        "alt": "alt", "option": "alt", "opt": "alt", "shift": "shift", "fn": "fn",
    ]
    private static let keyNames: [String: String] = [
        "esc": "escape", "escape": "escape", "backspace": "backspace", "delete": "backspace",
        "eject": "eject", "media_eject": "eject", "power": "power", "q": "q",
    ]
    /// (modifiers, key, effect).
    private static let chords: [(Set<String>, String, String)] = [
        (["cmd", "shift"], "q", "log out"), (["cmd", "shift", "alt"], "q", "log out immediately"),
        (["cmd", "ctrl"], "q", "lock the screen"),
        (["cmd", "alt"], "escape", "open Force Quit"), (["cmd", "alt", "shift"], "escape", "force quit the front app"),
        (["cmd", "shift"], "backspace", "empty the Trash"), (["cmd", "shift", "alt"], "backspace", "empty the Trash without asking"),
        (["cmd", "alt"], "backspace", "delete files immediately"),
        (["ctrl"], "eject", "show the shut down dialog"), (["ctrl"], "power", "show the shut down dialog"),
        (["ctrl", "cmd"], "eject", "restart"), (["ctrl", "cmd"], "power", "restart"),
        (["ctrl", "alt", "cmd"], "eject", "shut down"), (["ctrl", "alt", "cmd"], "power", "shut down"),
        (["alt", "cmd"], "eject", "sleep"), (["alt", "cmd"], "power", "sleep"),
        (["ctrl", "shift"], "eject", "sleep the displays"), (["ctrl", "shift"], "power", "sleep the displays"),
    ]
    private static let menuCommands = ["log out", "lock screen", "force quit", "empty trash", "secure empty trash",
                                       "shut down", "restart", "sleep", "delete immediately"]
    /// Download-and-run: a fetch piped into a shell or interpreter, or fed to one through process
    /// or command substitution.
    private static let shellPipes: [NSRegularExpression] = [
        #"\b(curl|wget|fetch|http|aria2c)\b[^\n|;]*\|\s*(sudo\s+(-\S+\s+)*)?(env\s+\S+\s+)*(ba|z|k|c|tc|da|fi)?sh\b"#,
        #"\b(curl|wget|fetch|http|aria2c)\b[^\n|;]*\|\s*(sudo\s+(-\S+\s+)*)?(python[0-9.]*|perl|ruby|node|php|osascript)\b"#,
        #"\b(ba|z|k|da|fi)?sh\s+(-\S+\s+)*<\(\s*(curl|wget|fetch)\b"#,
        #"\b(ba|z|k|da|fi)?sh\s+(-\S+\s+)*-c\s+["']?\$\(\s*(curl|wget|fetch)\b"#,
        #"\b(source|\.)\s+<\(\s*(curl|wget|fetch)\b"#,
        #"\beval\s+["']?\$\(\s*(curl|wget|fetch)\b"#,
    ].compactMap { try? NSRegularExpression(pattern: $0, options: [.caseInsensitive]) }

    static func normalizedChord(_ key: String) -> (Set<String>, String)? {
        let parts = key.lowercased().split(separator: "+", omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces) }
        guard let last = parts.last, !last.isEmpty else { return nil }
        var modifiers = Set<String>()
        for part in parts.dropLast() {
            guard let name = modifierNames[part] else { return nil }
            modifiers.insert(name)
        }
        modifiers.remove("fn")
        return (modifiers, keyNames[last] ?? last)
    }
    static func chordEffect(_ key: String) -> String? {
        guard let (modifiers, name) = normalizedChord(key) else { return nil }
        return chords.first { $0.0 == modifiers && $0.1 == name }?.2
    }
    static func menuEffect(_ title: String) -> String? {
        var text = title.lowercased().replacingOccurrences(of: "…", with: "").replacingOccurrences(of: "...", with: "")
        text = text.trimmingCharacters(in: .whitespaces)
        return menuCommands.first { text == $0 || text.hasPrefix($0 + " ") }
    }
    static func shellPipe(_ text: String) -> Bool {
        let range = NSRange(text.startIndex..., in: text)
        return shellPipes.contains { $0.firstMatch(in: text, range: range) != nil }
    }

    /// A refusal for this request, or nil. `policy` is the target app's effective policy.
    static func check(_ method: String, _ input: [String: Any], policy: ConsentPolicy) -> Failure? {
        guard method == "act", !policy.dangerousInputAllowed else { return nil }
        let operation = input["operation"] as? String ?? ""
        let app = policy.target.name
        let change = "Nothing was sent. Ask the user to do this themselves; only the user can allow it for \(app) (Apps in the macOS Computer Use menu-bar item, \"System shortcuts and shell pipes\")."
        if operation == "press_key", let key = input["key"] as? String, let effect = chordEffect(key) {
            return Failure(code: "dangerous_input_blocked", message: "\(key) would \(effect). \(change)", details: ["reason": "system_chord", "key": key, "effect": effect, "app": policy.target.json])
        }
        if operation == "click", let key = input["key"] as? String, let effect = chordEffect(key) {
            return Failure(code: "dangerous_input_blocked", message: "Holding \(key) would \(effect). \(change)", details: ["reason": "system_chord", "key": key, "effect": effect, "app": policy.target.json])
        }
        if operation == "menu_invoke", let path = input["path"] as? [String], let last = path.last, let effect = menuEffect(last) {
            return Failure(code: "dangerous_input_blocked", message: "\(path.joined(separator: " > ")) is a system command (\(effect)). \(change)", details: ["reason": "system_menu_command", "path": path, "effect": effect, "app": policy.target.json])
        }
        if policy.category.runsCommands, ["type_text", "paste", "set_value"].contains(operation), let text = input["text"] as? String, shellPipe(text) {
            return Failure(code: "dangerous_input_blocked", message: "The text downloads and runs a program through a shell pipe, and \(app) runs commands. \(change)", details: ["reason": "shell_pipe", "app": policy.target.json])
        }
        return nil
    }
}
