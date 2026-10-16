import AppKit
import UniformTypeIdentifiers

/// Public AppKit clipboard access shared by the worker's `--clipboard-child` mode and the
/// standalone test bridge. No app activation, screen capture, or Accessibility access.
/// Compiled into both binaries, so it must not depend on worker-only types.
enum ClipboardCore {
    static let requestLimit = 24 * 1024 * 1024
    static let contentLimit = 16 * 1024 * 1024
    static let encodedLimit = 12 * 1024 * 1024
    static let prefix = "application/x-macos-computer-use-uti-"
    struct Problem: Error {
        let code: String
        let message: String
    }
    static func invalid(_ message: String) -> Problem { Problem(code: "clipboard_invalid", message: message) }
    static func mime(_ type: NSPasteboard.PasteboardType) -> String {
        if type == .string { return "text/plain" }
        if type == .html { return "text/html" }
        if let value = UTType(type.rawValue)?.preferredMIMEType { return value }
        return prefix + Data(type.rawValue.utf8).map { String(format: "%02x", $0) }.joined()
    }
    static func type(_ mime: String) throws -> NSPasteboard.PasteboardType {
        if mime == "text/plain" { return .string }
        if mime == "text/html" { return .html }
        if mime.hasPrefix(prefix) {
            let encoded = Array(mime.dropFirst(prefix.count))
            guard encoded.count % 2 == 0, encoded.count < 4096 else { throw invalid("Invalid native clipboard type") }
            var bytes = [UInt8]()
            for index in stride(from: 0, to: encoded.count, by: 2) {
                guard let byte = UInt8(String(encoded[index...index+1]), radix: 16) else { throw invalid("Invalid native clipboard type") }
                bytes.append(byte)
            }
            guard let name = String(bytes: bytes, encoding: .utf8), !name.isEmpty else { throw invalid("Invalid native clipboard type") }
            return .init(name)
        }
        return .init(UTType(mimeType: mime)?.identifier ?? mime)
    }
    /// Paste from Other Apps set to Deny makes programmatic reads return nil. Decided from the
    /// setting and the type list alone, so a denied read is never reported as an empty clipboard.
    static func refuseDeniedRead(_ clipboard: NSPasteboard) throws {
        // The API is in the macOS 15.4 SDK (Swift 6.1); older toolchains build without the check.
        #if compiler(>=6.1)
        guard #available(macOS 15.4, *), clipboard.accessBehavior == .alwaysDeny, !(clipboard.types ?? []).isEmpty else { return }
        throw Problem(code: "clipboard_access_denied", message: "Paste from Other Apps is set to Deny for macOS Computer Use Worker, so the clipboard cannot be read. Allow it in System Settings > Privacy & Security > Paste from Other Apps.")
        #endif
    }
    static func perform(_ input: [String: Any]) throws -> [String: Any] {
        let clipboard = NSPasteboard.general
        switch input["operation"] as? String {
        case "readText":
            try refuseDeniedRead(clipboard)
            return ["text": clipboard.string(forType: .string) ?? ""]
        case "read":
            try refuseDeniedRead(clipboard)
            var size = 0
            let items = try (clipboard.pasteboardItems ?? []).map { item -> [String: Any] in
                var seen = Set<String>()
                let entries = try item.types.map { type -> [String: Any] in
                    guard let data = item.data(forType: type) else { throw Problem(code: "clipboard_unreadable", message: "Clipboard representation could not be read") }
                    size += data.count
                    guard size <= contentLimit else { throw Problem(code: "clipboard_too_large", message: "Clipboard exceeds 16 MiB") }
                    let preferred = mime(type)
                    let contentType = seen.insert(preferred).inserted ? preferred : prefix + Data(type.rawValue.utf8).map { String(format: "%02x", $0) }.joined()
                    if contentType.hasPrefix("text/"), let text = String(data: data, encoding: .utf8) { return ["mimeType": contentType, "text": text] }
                    return ["mimeType": contentType, "base64": data.base64EncodedString()]
                }
                return ["entries": entries]
            }
            let output: [String: Any] = ["items": items]
            guard try JSONSerialization.data(withJSONObject: output).count <= encodedLimit else { throw Problem(code: "clipboard_too_large", message: "Encoded clipboard exceeds 12 MiB") }
            return output
        case "write", "writeText":
            let source: [[String: Any]]
            if input["operation"] as? String == "writeText" {
                guard let text = input["text"] as? String else { throw invalid("Clipboard text must be a string") }
                source = [["entries": [["mimeType": "text/plain", "text": text]]]]
            } else {
                guard let items = input["items"] as? [[String: Any]], items.count <= 16 else { throw invalid("Expected up to 16 clipboard items") }
                source = items
            }
            var size = 0
            let objects = try source.map { item -> NSPasteboardItem in
                guard let entries = item["entries"] as? [[String: Any]], !entries.isEmpty else { throw invalid("Clipboard item requires entries") }
                let object = NSPasteboardItem()
                var types = Set<NSPasteboard.PasteboardType>()
                for entry in entries {
                    guard let mime = entry["mimeType"] as? String else { throw invalid("Clipboard entry requires MIME type") }
                    let type = try type(mime)
                    guard types.insert(type).inserted else { throw invalid("Duplicate clipboard representation") }
                    let data: Data
                    if let text = entry["text"] as? String, entry["base64"] == nil { data = Data(text.utf8) }
                    else if let base64 = entry["base64"] as? String, entry["text"] == nil, let decoded = Data(base64Encoded: base64) { data = decoded }
                    else { throw invalid("Provide exactly one valid text or base64 value") }
                    size += data.count
                    guard size <= contentLimit else { throw Problem(code: "clipboard_too_large", message: "Clipboard exceeds 16 MiB") }
                    guard object.setData(data, forType: type) else { throw invalid("Could not prepare clipboard representation") }
                }
                return object
            }
            clipboard.clearContents()
            guard objects.isEmpty || clipboard.writeObjects(objects) else { throw Problem(code: "clipboard_write_failed", message: "Clipboard write failed after clearing; its previous value may be lost") }
            return [:]
        default: throw invalid("Unknown clipboard operation")
        }
    }
    /// One request on stdin, one JSON reply on stdout: {"ok":true,"result":…} or
    /// {"ok":false,"code":…,"error":…}. Clipboard contents never go to stderr or disk.
    static func serve() {
        let result: [String: Any]
        do {
            let data = FileHandle.standardInput.readDataToEndOfFile()
            guard data.count <= requestLimit, let input = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw invalid("Invalid clipboard request") }
            result = ["ok": true, "result": try perform(input)]
        } catch let problem as Problem {
            result = ["ok": false, "code": problem.code, "error": problem.message]
        } catch { result = ["ok": false, "code": "clipboard_failed", "error": String(describing: error)] }
        if let data = try? JSONSerialization.data(withJSONObject: result) { FileHandle.standardOutput.write(data) }
    }
}
