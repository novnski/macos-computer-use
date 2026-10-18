import AppKit
import ApplicationServices
import Carbon
import CoreGraphics
import Foundation
import OSAKit

/// The Scripts helper (`macOS Computer Use Scripts.app`, docs/features/structured-actions.md items
/// 16-24). The worker launches one instance per run through LaunchServices, so this process is its
/// own responsible process and holds none of the worker's privacy grants. It reads one request from
/// a private directory, runs the script in an OSA component whose send procedure sees every Apple
/// Event, writes one reply and exits.
@main
enum ScriptRunner {
    static func main() {
        let arguments = CommandLine.arguments
        guard let index = arguments.firstIndex(of: "--request"), arguments.count > index + 1 else {
            FileHandle.standardError.write(Data("macOS Computer Use Scripts runs only for the macOS Computer Use worker.\n".utf8))
            exit(64)
        }
        // Check in with LaunchServices as a background-only app; nothing is shown.
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.prohibited)
        let directory = URL(fileURLWithPath: arguments[index + 1])
        guard let data = try? Data(contentsOf: directory.appendingPathComponent("request.json")),
              let request = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { exit(65) }
        let run = Run(directory: directory, request: request)
        Run.current = run
        run.execute()
        exit(0)
    }
}

/// Four-character codes.
func code(_ text: String) -> UInt32 { text.utf8.prefix(4).reduce(0) { $0 << 8 | UInt32($1) } }
func fourCC(_ value: UInt32) -> String {
    let bytes = [24, 16, 8, 0].map { UInt8((value >> UInt32($0)) & 0xff) }
    return String(bytes: bytes, encoding: .macOSRoman) ?? String(value)
}

final class Run {
    static var current: Run?
    let directory: URL
    let language: String
    let source: String
    let targetPid: pid_t
    let targetBundleId: String
    let targetName: String
    let timeout: TimeInterval
    let maxOutput: Int
    let allowPrompt: Bool
    let started = Date()
    let deadline: Date
    private let lock = NSLock()
    private var replied = false
    private var permitted = false
    var automation = "unknown"
    var prompted = false
    var refusal: [String: Any]?
    var delivered = 0, refused = 0
    /// Activation events answered without being sent (docs/features/tool-loop.md, section 11y).
    var activationsSkipped: [String] = []
    var addressTypes = Set<String>()
    var logs: [String] = []
    var logBytes = 0
    var logsTruncated = false

    init(directory: URL, request: [String: Any]) {
        self.directory = directory
        language = request["language"] as? String ?? "AppleScript"
        source = request["source"] as? String ?? ""
        targetPid = pid_t((request["targetPid"] as? Int) ?? 0)
        targetBundleId = request["targetBundleId"] as? String ?? ""
        targetName = request["targetName"] as? String ?? "the app"
        timeout = Double((request["timeoutMs"] as? Int) ?? 10000) / 1000
        maxOutput = (request["maxOutputBytes"] as? Int) ?? 65536
        allowPrompt = request["allowAutomationPrompt"] as? Bool == true
        deadline = started.addingTimeInterval(timeout)
    }

    // MARK: Reply

    var grants: [String: Any] { ["accessibility": AXIsProcessTrusted(), "screenRecording": CGPreflightScreenCaptureAccess()] }
    /// Held for the whole write: the timeout timer and the main thread can both reply at once, and
    /// the one that loses must not exit before the winner's reply is in place (round 3, b54a5de1:
    /// "The Scripts helper ended without a reply" right at the timeout).
    func reply(_ body: [String: Any]) {
        lock.lock()
        defer { lock.unlock() }
        guard !replied else { return }
        replied = true
        var payload = body
        payload["grants"] = grants
        payload["runnerBundleId"] = Bundle.main.bundleIdentifier ?? NSNull()
        payload["runnerPath"] = Bundle.main.bundlePath
        payload["automation"] = ["status": automation, "prompted": prompted, "target": targetName]
        var events: [String: Any] = ["delivered": delivered, "refused": refused, "addressTypes": addressTypes.sorted()]
        if !activationsSkipped.isEmpty { events["activationsSkipped"] = activationsSkipped }
        payload["events"] = events
        if !logs.isEmpty { payload["logs"] = ["lines": logs, "truncated": logsTruncated] }
        payload["elapsedMs"] = Int(Date().timeIntervalSince(started) * 1000)
        let data = (try? JSONSerialization.data(withJSONObject: payload)) ?? Data("{\"ok\":false}".utf8)
        let temporary = directory.appendingPathComponent("response.tmp")
        FileManager.default.createFile(atPath: temporary.path, contents: data, attributes: [.posixPermissions: 0o600])
        _ = rename(temporary.path, directory.appendingPathComponent("response.json").path)
    }
    func failure(_ code: String, _ message: String, _ details: [String: Any] = [:]) {
        var details = details
        if details["outcome"] == nil { details["outcome"] = delivered > 0 ? "unknown" : "none" }
        reply(["ok": false, "error": ["code": code, "message": message, "details": details]])
    }

    // MARK: Automation status

    func targetAddress() -> AEAddressDesc {
        var address = AEAddressDesc()
        var pid = targetPid
        AECreateDesc(DescType(typeKernelProcessID), &pid, MemoryLayout<pid_t>.size, &address)
        return address
    }
    static func automationName(_ status: OSStatus) -> String {
        switch Int(status) {
        case Int(noErr): return "authorized"
        case Int(errAEEventWouldRequireUserConsent): return "not_determined"
        case Int(errAEEventNotPermitted): return "denied"
        case Int(procNotFound): return "target_not_running"
        default: return "error \(status)"
        }
    }
    /// Never asks once the script runs: only an explicit `allowAutomationPrompt` asks, up front.
    func permission() -> OSStatus {
        if permitted { return noErr }
        var address = targetAddress()
        defer { AEDisposeDesc(&address) }
        let status = AEDeterminePermissionToAutomateTarget(&address, AEEventClass(typeWildCard), AEEventID(typeWildCard), false)
        if status == noErr { permitted = true }
        return status
    }
    /// Apps that guard their data with a privacy permission of their own besides Automation: macOS
    /// refuses their events with -1743 although the Automation check passed (round 3, Calendar and
    /// Reminders, docs/features/structured-actions.md item 32).
    static let dataPermissions: [String: (permission: String, fullAccess: Bool)] = [
        "com.apple.iCal": ("Calendars", true), "com.apple.reminders": ("Reminders", true),
        "com.apple.AddressBook": ("Contacts", false), "com.apple.Photos": ("Photos", false),
        "com.apple.Music": ("Media & Apple Music", false),
    ]
    /// macOS refused an event the up-front check allowed: Automation for this pair is not settled, or
    /// (for the apps above) the app's own data permission is missing.
    func notAuthorized(_ event: String, status: Int) -> [String: Any] {
        if permitted, let data = Run.dataPermissions[targetBundleId] {
            return ["code": "privacy_permission_required", "event": event, "status": status, "permission": data.permission,
                    "message": "macOS refused \(targetName)'s data to macOS Computer Use Scripts (\(status)): Automation of \(targetName) is allowed, but its data also needs the \(data.permission) permission. That command was not carried out. Ask the user to turn on macOS Computer Use Scripts in System Settings > Privacy & Security > \(data.permission)\(data.fullAccess ? " (Full Access)" : ""); macOS asks them the first time a script runs while they are at the Mac."]
        }
        return ["code": "automation_permission_required", "event": event, "prompt": promptText, "status": status,
                "message": "macOS refused macOS Computer Use Scripts' Apple events to \(targetName) (\(status), not authorized). That command was not carried out. Ask the user: they can allow it in System Settings > Privacy & Security > Automation, or, while they are at the Mac, run again with allowAutomationPrompt: true and they will see: \(promptText)"]
    }
    var promptText: String {
        "“macOS Computer Use Scripts” wants access to control “\(targetName)”. Allowing control will provide access to documents and data in “\(targetName)”, and to perform actions within that app."
    }

    // MARK: Send procedure

    /// Read-only Standard Additions, answered by the runner itself, also when a tell block addresses
    /// them to the target (round 3, dcd13aac: `path to downloads folder` in a Finder tell): path to,
    /// current date, random number, time to GMT, offset, ASCII character and number, round.
    static let allowedSelf: Set<String> = ["misc/curd", "syso/rand", "syso/GMT ", "ears/ffdr", "syso/offs", "syso/ntoc", "syso/cton", "syso/rond"]
    /// Standard Additions commands addressed through the target, and activation.
    static let blockedTargetClasses: Set<String> = ["syso", "Jons", "rdwr", "ears"]
    static let activation: Set<String> = ["misc/actv", "aevt/rapp"]

    enum Addressee { case own, target, other(String) }
    func addressee(_ event: UnsafePointer<AppleEvent>) -> Addressee {
        var address = AEDesc()
        guard AEGetAttributeDesc(event, AEKeyword(keyAddressAttr), DescType(typeWildCard), &address) == noErr else { return .other("no address") }
        defer { AEDisposeDesc(&address) }
        addressTypes.insert(fourCC(address.descriptorType))
        if address.descriptorType == DescType(typeProcessSerialNumber) {
            var psn = ProcessSerialNumber()
            if AEGetDescData(&address, &psn, MemoryLayout<ProcessSerialNumber>.size) == noErr, psn.highLongOfPSN == 0, psn.lowLongOfPSN == 2 /* kCurrentProcess */ { return .own }
        }
        var pidDescriptor = AEDesc()
        if AECoerceDesc(&address, DescType(typeKernelProcessID), &pidDescriptor) == noErr {
            var pid: pid_t = 0
            AEGetDescData(&pidDescriptor, &pid, MemoryLayout<pid_t>.size)
            AEDisposeDesc(&pidDescriptor)
            if pid == getpid() { return .own }
            if pid == targetPid { return .target }
            return .other("process \(pid) (\(NSRunningApplication(processIdentifier: pid)?.bundleIdentifier ?? "unknown"))")
        }
        let size = AEGetDescDataSize(&address)
        var bytes = [UInt8](repeating: 0, count: max(0, min(size, 4096)))
        if !bytes.isEmpty { AEGetDescData(&address, &bytes, bytes.count) }
        let text = String(decoding: bytes, as: UTF8.self)
        if address.descriptorType == DescType(typeApplicationBundleID) {
            return !targetBundleId.isEmpty && text.caseInsensitiveCompare(targetBundleId) == .orderedSame ? .target : .other("bundle ID \(text)")
        }
        if address.descriptorType == DescType(typeApplicationURL), let url = URL(string: text), url.isFileURL {
            return Bundle(url: url)?.bundleIdentifier?.caseInsensitiveCompare(targetBundleId) == .orderedSame ? .target : .other(url.path)
        }
        return .other("address type \(fourCC(address.descriptorType))")
    }
    func refuse(_ reason: String, _ event: String, _ message: String, extra: [String: Any] = [:]) -> OSErr {
        refused += 1
        if refusal == nil {
            var row: [String: Any] = ["code": "script_event_refused", "reason": reason, "event": event, "message": message]
            row.merge(extra) { $1 }
            refusal = row
        }
        return OSErr(errAEEventNotPermitted)
    }
    func clamp(_ timeout: Int32) -> Int32 {
        let ticks = Int32(max(1, min(Double(Int32.max), deadline.timeIntervalSinceNow * 60)))
        return timeout < 0 || timeout > ticks ? ticks : timeout
    }
    func captureLog(_ event: UnsafePointer<AppleEvent>) {
        var text = AEDesc()
        guard AEGetParamDesc(event, AEKeyword(keyDirectObject), DescType(typeUTF8Text), &text) == noErr else { return }
        defer { AEDisposeDesc(&text) }
        var bytes = [UInt8](repeating: 0, count: max(0, min(AEGetDescDataSize(&text), 4096)))
        if !bytes.isEmpty { AEGetDescData(&text, &bytes, bytes.count) }
        let line = String(decoding: bytes, as: UTF8.self)
        if logs.count >= 100 || logBytes + line.utf8.count > 16384 { logsTruncated = true; return }
        logs.append(line)
        logBytes += line.utf8.count
    }
    func send(_ event: UnsafePointer<AppleEvent>, _ reply: UnsafeMutablePointer<AppleEvent>, _ mode: AESendMode, _ priority: AESendPriority, _ timeout: Int32) -> OSErr {
        var eventClass = AEEventClass(0), eventID = AEEventID(0), type = DescType(0), size = 0
        AEGetAttributePtr(event, AEKeyword(keyEventClassAttr), DescType(typeType), &type, &eventClass, MemoryLayout<AEEventClass>.size, &size)
        AEGetAttributePtr(event, AEKeyword(keyEventIDAttr), DescType(typeType), &type, &eventID, MemoryLayout<AEEventID>.size, &size)
        let name = "\(fourCC(eventClass))/\(fourCC(eventID))"
        switch addressee(event) {
        case .own:
            if name == "ascr/cmnt" { captureLog(event); return OSErr(noErr) }
            guard Run.allowedSelf.contains(name) else {
                return refuse("runner_command", name, "The script used a command that runs in the script runner itself (\(name): do shell script, dialogs, the clipboard, files, run script or the AppleScriptObjC bridge). Only commands addressed to \(targetName) are allowed.")
            }
            return AESend(event, reply, mode, priority, clamp(timeout), nil, nil)
        case .target:
            // `activate` (and `reopen`) never reach the app: computer use does not take the user's
            // focus from a script. Refusing them failed whole scripts whose other commands work in
            // the background (round 2, Keynote 00b5dad9), so they are answered as done, unsent,
            // and the result says so.
            if Run.activation.contains(name) {
                if !activationsSkipped.contains(name) { activationsSkipped.append(name) }
                return OSErr(noErr)
            }
            if Run.allowedSelf.contains(name) { return sendToSelf(event, reply, mode, priority, timeout) }
            if Run.blockedTargetClasses.contains(fourCC(eventClass)) {
                return refuse("standard_additions", name, "The script sent a Standard Additions command (\(name)) through \(targetName). Only \(targetName)'s own scripting commands are allowed.")
            }
            let status = permission()
            guard status == noErr else {
                refused += 1
                automation = Run.automationName(status)
                if refusal == nil {
                    switch Int(status) {
                    case Int(errAEEventWouldRequireUserConsent):
                        refusal = ["code": "automation_permission_required", "event": name, "prompt": promptText,
                                   "message": "macOS has not yet allowed macOS Computer Use Scripts to control \(targetName), and this run did not ask. Nothing was sent. Ask the user; when they are at the Mac, run again with allowAutomationPrompt: true and they will see: \(promptText)"]
                    case Int(errAEEventNotPermitted):
                        refusal = ["code": "automation_denied", "event": name,
                                   "message": "The user denied macOS Computer Use Scripts control of \(targetName). Nothing was sent. Only the user can change it, in System Settings > Privacy & Security > Automation."]
                    case Int(procNotFound):
                        refusal = ["code": "app_not_running", "event": name, "message": "\(targetName) is no longer running. Nothing was sent."]
                    default:
                        refusal = ["code": "automation_permission_required", "event": name, "message": "macOS refused the Automation check for \(targetName) (\(status)). Nothing was sent."]
                    }
                }
                return OSErr(truncatingIfNeeded: status)
            }
            delivered += 1
            if delivered == 1 { FileManager.default.createFile(atPath: directory.appendingPathComponent("delivered").path, contents: Data(), attributes: [.posixPermissions: 0o600]) }
            let sent = AESend(event, reply, mode | AESendMode(kAEDoNotPromptForUserConsent), priority, clamp(timeout), nil, nil)
            // The up-front check can pass and the send still be refused (round 2, Calendar
            // 1de17bab: "Not authorized to send Apple events", -1743): the same remedy as above.
            if [Int(errAEEventNotPermitted), Int(errAEEventWouldRequireUserConsent)].contains(Int(sent)) {
                delivered -= 1
                refused += 1
                automation = Run.automationName(OSStatus(sent))
                if refusal == nil { refusal = notAuthorized(name, status: Int(sent)) }
            }
            return sent
        case .other(let description):
            return refuse("other_app", name, "The script addressed \(description), but this run is granted for \(targetName) only. Nothing was sent to it.", extra: ["addressee": description])
        }
    }

    /// The event re-addressed to this process, whose scripting additions answer it: the target
    /// never sees it.
    func sendToSelf(_ event: UnsafePointer<AppleEvent>, _ reply: UnsafeMutablePointer<AppleEvent>, _ mode: AESendMode, _ priority: AESendPriority, _ timeout: Int32) -> OSErr {
        var copy = AppleEvent()
        guard AEDuplicateDesc(event, &copy) == noErr else { return OSErr(errAEEventFailed) }
        defer { AEDisposeDesc(&copy) }
        var psn = ProcessSerialNumber(highLongOfPSN: 0, lowLongOfPSN: UInt32(kCurrentProcess))
        var address = AEAddressDesc()
        guard AECreateDesc(DescType(typeProcessSerialNumber), &psn, MemoryLayout<ProcessSerialNumber>.size, &address) == noErr else { return OSErr(errAEEventFailed) }
        defer { AEDisposeDesc(&address) }
        guard AEPutAttributeDesc(&copy, AEKeyword(keyAddressAttr), &address) == noErr else { return OSErr(errAEEventFailed) }
        return AESend(&copy, reply, mode, priority, clamp(timeout), nil, nil)
    }

    // MARK: Execution

    func execute() {
        // The worker also stops this process; this writes a precise reply first.
        DispatchQueue.global().asyncAfter(deadline: .now() + timeout) { [self] in
            failure("script_timeout", "The script did not finish within \(Int(timeout * 1000)) ms and was stopped. Its outcome is \(delivered > 0 ? "unknown: Apple Events reached \(targetName); observe before deciding what to do and never replay it" : "none: no Apple Event reached \(targetName)").")
            exit(0)
        }
        var initial = permission()
        automation = Run.automationName(initial)
        if allowPrompt && initial == OSStatus(errAEEventWouldRequireUserConsent) {
            var address = targetAddress()
            prompted = true
            initial = AEDeterminePermissionToAutomateTarget(&address, AEEventClass(typeWildCard), AEEventID(typeWildCard), true)
            AEDisposeDesc(&address)
            automation = Run.automationName(initial)
            if initial == noErr { permitted = true }
        }
        guard let languageObject = OSALanguage(forName: language) else {
            failure("script_runner_failed", "The \(language) scripting component is not available.")
            return
        }
        let instance = OSALanguageInstance(language: languageObject)
        OSASetSendProc(instance.componentInstance, { event, reply, mode, priority, timeout, _, _, _ in
            guard let run = Run.current, let event = event, let reply = reply else { return OSErr(errAEEventNotPermitted) }
            return run.send(event, reply, mode, priority, Int32(truncatingIfNeeded: timeout))
        }, nil)
        let script = OSAScript(source: source, from: nil, languageInstance: instance, using: [])
        var compileError: NSDictionary?
        guard script.compileAndReturnError(&compileError) else {
            failure("script_compile_error", "The script did not compile: \(message(compileError)). Nothing ran.", location(compileError).merging(["number": number(compileError) ?? NSNull(), "outcome": "none"]) { $1 })
            return
        }
        var display: NSAttributedString?
        var error: NSDictionary?
        let result = script.executeAndReturnDisplayValue(&display, error: &error)
        if let error = error {
            if var refusal = refusal {
                let code = refusal.removeValue(forKey: "code") as? String ?? "script_event_refused"
                let text = refusal.removeValue(forKey: "message") as? String ?? "An Apple Event was refused."
                failure(code, text, refusal.merging(["scriptError": message(error)]) { $1 })
            } else if let status = number(error), [Int(errAEEventNotPermitted), Int(errAEEventWouldRequireUserConsent)].contains(status) {
                var row = notAuthorized("unknown", status: status)
                let text = row.removeValue(forKey: "message") as? String ?? ""
                row.removeValue(forKey: "code")
                failure("automation_permission_required", text, row.merging(["scriptError": message(error)]) { $1 })
            } else {
                failure("script_error", "The script failed: \(message(error)).", location(error).merging(["number": number(error) ?? NSNull()]) { $1 })
            }
            return
        }
        var budget = maxOutput
        let value = result.map { json($0, depth: 0, budget: &budget) } ?? NSNull()
        let fullText = display?.string ?? ""
        var truncated = budget < 0
        var text = fullText
        if text.utf8.count > maxOutput { text = String(decoding: Data(text.utf8.prefix(maxOutput)), as: UTF8.self); truncated = true }
        var body: [String: Any] = ["ok": true, "text": text, "truncated": truncated]
        if JSONSerialization.isValidJSONObject(["value": value]), (try? JSONSerialization.data(withJSONObject: ["value": value]))?.count ?? Int.max <= maxOutput + 64 {
            body["value"] = value
        } else {
            body["value"] = NSNull()
            body["truncated"] = true
        }
        reply(body)
    }
    func message(_ error: NSDictionary?) -> String {
        String(((error?[OSAScriptErrorMessageKey] as? String) ?? (error?[OSAScriptErrorBriefMessageKey] as? String) ?? "unknown error").prefix(2000))
    }
    func number(_ error: NSDictionary?) -> Int? { (error?[OSAScriptErrorNumberKey] as? NSNumber)?.intValue }
    func location(_ error: NSDictionary?) -> [String: Any] {
        guard let range = (error?[OSAScriptErrorRangeKey] as? NSValue)?.rangeValue, range.location != NSNotFound else { return [:] }
        let prefix = (source as NSString).substring(to: min(range.location, (source as NSString).length))
        let line = prefix.components(separatedBy: .newlines).count
        return ["line": line, "range": ["location": range.location, "length": range.length]]
    }

    /// Apple Event descriptors as JSON values, bounded by `budget` bytes of strings and items.
    func json(_ descriptor: NSAppleEventDescriptor, depth: Int, budget: inout Int) -> Any {
        if budget < 0 || depth > 16 { budget = -1; return NSNull() }
        let type = descriptor.descriptorType
        switch type {
        case DescType(typeTrue): return true
        case DescType(typeFalse): return false
        case DescType(typeBoolean): return descriptor.booleanValue
        case DescType(typeSInt16), DescType(typeSInt32), DescType(typeUInt16), DescType(typeUInt32), DescType(typeSInt64), DescType(typeUInt64):
            budget -= 8
            let number = descriptor.coerce(toDescriptorType: DescType(typeIEEE64BitFloatingPoint))?.doubleValue ?? Double(descriptor.int32Value)
            return number.rounded() == number && abs(number) < 9_007_199_254_740_992 ? Int(number) : number
        case DescType(typeIEEE32BitFloatingPoint), DescType(typeIEEE64BitFloatingPoint):
            budget -= 8
            return descriptor.doubleValue
        case DescType(typeType), DescType(typeEnumerated):
            let value = descriptor.typeCodeValue
            if value == code("msng") || value == code("null") { return NSNull() }
            budget -= 8
            return fourCC(value)
        case DescType(typeNull): return NSNull()
        case DescType(typeLongDateTime), DescType(typeISO8601DateTime):
            budget -= 30
            return descriptor.dateValue.map { ISO8601DateFormatter().string(from: $0) } ?? NSNull()
        case DescType(typeAEList):
            var items: [Any] = []
            let count = descriptor.numberOfItems
            if count > 0 {
                for index in 1...count {
                    guard budget >= 0, let item = descriptor.atIndex(index) else { budget = -1; break }
                    budget -= 2
                    items.append(json(item, depth: depth + 1, budget: &budget))
                }
            }
            return items
        case DescType(typeAERecord):
            var object: [String: Any] = [:]
            let count = descriptor.numberOfItems
            if count > 0 {
                for index in 1...count {
                    guard budget >= 0, let item = descriptor.atIndex(index) else { budget = -1; break }
                    let keyword = descriptor.keywordForDescriptor(at: index)
                    if keyword == AEKeyword(keyASUserRecordFields), item.descriptorType == DescType(typeAEList) {
                        // User-defined labels come as alternating name, value items.
                        var position = 1
                        while position < item.numberOfItems, budget >= 0 {
                            let name = item.atIndex(position)?.stringValue ?? "field\(position)"
                            if let value = item.atIndex(position + 1) { object[name] = json(value, depth: depth + 1, budget: &budget) }
                            budget -= name.utf8.count
                            position += 2
                        }
                    } else {
                        object[fourCC(keyword)] = json(item, depth: depth + 1, budget: &budget)
                        budget -= 6
                    }
                }
            }
            return object
        default:
            if let string = descriptor.stringValue {
                budget -= string.utf8.count + 2
                return budget < 0 ? String(decoding: Data(string.utf8.prefix(max(0, string.utf8.count + budget))), as: UTF8.self) : string
            }
            budget -= 20
            return ["descriptorType": fourCC(type)]
        }
    }
}
