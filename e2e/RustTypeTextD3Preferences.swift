// VM E2E observer: exact app-domain values, independent of the Rust implementation.
import Foundation
import CoreFoundation

let args = Array(CommandLine.arguments.dropFirst())
guard args.count >= 2 else { fatalError("preference observer arguments") }
let mode = args[0]
let domain: CFString = args[1] == "NSGlobalDomain" ? kCFPreferencesAnyApplication : args[1] as CFString
let user = kCFPreferencesCurrentUser
let host = kCFPreferencesAnyHost
let keys = [
    "NSAutomaticSpellingCorrectionEnabled", "NSAutomaticTextReplacementEnabled",
    "NSAutomaticQuoteSubstitutionEnabled", "NSAutomaticDashSubstitutionEnabled",
    "NSAutomaticPeriodSubstitutionEnabled", "NSAutomaticCapitalizationEnabled",
    "WebAutomaticSpellingCorrectionEnabled", "WebAutomaticTextReplacementEnabled",
    "WebAutomaticQuoteSubstitutionEnabled", "WebAutomaticDashSubstitutionEnabled",
]
func synchronize() {
    guard CFPreferencesSynchronize(domain, user, host) else { fatalError("preference synchronize failed") }
}
func set(_ key: String, _ value: Any?) {
    CFPreferencesSetValue(key as CFString, value as CFPropertyList?, domain, user, host)
}
func hex(_ value: Any) throws -> String {
    try PropertyListSerialization.data(fromPropertyList: value, format: .binary, options: 0)
        .map { String(format: "%02x", $0) }.joined()
}
func decode(_ value: String) throws -> Any? {
    if value == "absent" { return nil }
    guard value.count % 2 == 0 else { fatalError("odd preference hex") }
    var data = Data()
    var cursor = value.startIndex
    while cursor < value.endIndex {
        let end = value.index(cursor, offsetBy: 2)
        guard let byte = UInt8(value[cursor..<end], radix: 16) else { fatalError("invalid preference hex") }
        data.append(byte)
        cursor = end
    }
    return try PropertyListSerialization.propertyList(from: data, options: [], format: nil)
}
if ["seed", "write", "user-change", "oversized-individual", "oversized-aggregate"].contains(mode),
   !args[1].hasPrefix("dev.novnski.macos-computer-use.fixture.") {
    fatalError("preference setup requires a fixture-only domain")
}
switch mode {
case "reserved-domains":
    let domains = [kCFPreferencesAnyApplication as String, kCFPreferencesCurrentApplication as String,
                   "NSGlobalDomain", ".GlobalPreferences"]
    print(String(decoding: try JSONSerialization.data(withJSONObject: domains), as: UTF8.self))
case "read", "read-keys":
    synchronize()
    let otherKeys = mode == "read" ? ((CFPreferencesCopyKeyList(domain, user, host) as? [String]) ?? []) : []
    let names = Set(keys + otherKeys)
    var result: [String: Any] = [:]
    for key in names {
        if let value = CFPreferencesCopyValue(key as CFString, domain, user, host) {
            result[key] = try hex(value)
        } else { result[key] = NSNull() }
    }
    let data = try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])
    print(String(decoding: data, as: UTF8.self))
case "seed":
    // Each fixture domain is dedicated to this suite; no global writes are ever performed.
    for key in (CFPreferencesCopyKeyList(domain, user, host) as? [String]) ?? [] { set(key, nil) }
    for key in keys { set(key, true) }
    set("NSAutomaticPeriodSubstitutionEnabled", nil)
    set("WebAutomaticDashSubstitutionEnabled", false)
    // Keep this prior observably distinct from CFBoolean(true): an untyped Swift
    // integer literal can bridge through `Any` as the same binary-plist value.
    set("NSAutomaticCapitalizationEnabled", NSNumber(value: Int64(7)))
    set("WebAutomaticSpellingCorrectionEnabled", "1")
    set("WebAutomaticTextReplacementEnabled", ["original", 1, true])
    set("D3UnrelatedSentinel", ["untouched": "fixture-only"])
    synchronize()
case "oversized-individual", "oversized-aggregate":
    let count = mode == "oversized-individual" ? 500_001 : 400_000
    for key in keys.prefix(mode == "oversized-individual" ? 1 : 3) {
        set(key, Data(repeating: 0x41, count: count))
    }
    synchronize()
case "write":
    guard args.count == 4 else { fatalError("preference write arguments") }
    set(args[2], try decode(args[3]))
    synchronize()
case "user-change":
    set("NSAutomaticDashSubstitutionEnabled", 0)
    set("NSAutomaticQuoteSubstitutionEnabled", nil)
    set("NSAutomaticPeriodSubstitutionEnabled", "user-changed")
    synchronize()
default: fatalError("unknown preference observer mode")
}
