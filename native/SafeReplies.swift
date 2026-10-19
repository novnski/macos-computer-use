import Foundation

/// JSON that never raises (docs/features/worker-health.md, item 17). JSONSerialization raises an
/// Objective-C exception, which `try?` does not catch, on a number that is NaN or infinite, as an
/// app's element frame or value can be. The write runs inside a catch, so the common case costs
/// nothing extra; only after it raised is the object rewritten with such numbers as null.
enum SafeJSON {
    static func data(_ object: Any, options: JSONSerialization.WritingOptions = [.sortedKeys]) -> Data? {
        var data: Data?
        if MCUCatchException({ data = try? JSONSerialization.data(withJSONObject: object, options: options) }) == nil { return data }
        let safe = sanitize(object)
        guard JSONSerialization.isValidJSONObject(safe) else { return nil }
        return try? JSONSerialization.data(withJSONObject: safe, options: options)
    }
    static func sanitize(_ value: Any) -> Any {
        switch value {
        case let text as String: return text
        case let dictionary as [String: Any]: return dictionary.mapValues(sanitize)
        case let array as [Any]: return array.map(sanitize)
        case let number as NSNumber:
            if CFGetTypeID(number) != CFBooleanGetTypeID(), CFNumberIsFloatType(number), !number.doubleValue.isFinite { return NSNull() }
            return number
        case is NSNull: return value
        default: return String(describing: value)
        }
    }
}

/// A request whose handler raised an Objective-C exception (native/ObjCExceptions.h): AppKit
/// would catch it in the run loop, so the request never replied and its Swift cleanups never ran
/// (System Settings on macOS 15.6.1, BENCHMARK item 100). It is answered `native_exception`, and
/// `recover` puts back what those cleanups would have.
enum ExceptionSafe {
    static func reply(_ line: String, recover: () -> Void = {}, _ body: () -> Data?) -> Data? {
        var output: Data?
        guard let exception = MCUCatchException({ output = body() }) else { return output }
        recover()
        return failure(line, exception)
    }
    static func failure(_ line: String, _ exception: NSException) -> Data {
        let input = line.data(using: .utf8).flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]
        let method = input?["method"] as? String ?? "request"
        let name = exception.name.rawValue
        let reason = String((exception.reason ?? "").prefix(300))
        let stack = exception.callStackSymbols.prefix(16).joined(separator: "\n")
        FileHandle.standardError.write(Data("native exception in \(method): \(name): \(reason)\n\(stack)\n".utf8))
        let message = "The worker stopped this request on an internal error (\(name): \(reason)). What it did before that is unknown: observe again before deciding what to do, and do not replay it."
        return SafeJSON.data(["id": input?["id"] ?? NSNull(), "ok": false,
                              "error": ["code": "native_exception", "message": message,
                                        "details": ["exception": name, "reason": reason, "method": method]]]) ?? Data("{}".utf8)
    }
}
