// Test-only, VM-only. Answers the macOS Screen Recording alert raised for one named app the way the
// user who started that capture would: it presses the alert's Allow button and nothing else. The
// distribution suite runs it from the guest's Terminal session, which holds Accessibility.
//   capture-alert <JSON app names> <wait ms> [inspect]
// Prints one JSON object with every text and button title of each matching alert as evidence.
import AppKit
import ApplicationServices

func value(_ element: AXUIElement, _ name: String) -> AnyObject? {
  var result: AnyObject?
  return AXUIElementCopyAttributeValue(element, name as CFString, &result) == .success ? result : nil
}
func walk(
  _ element: AXUIElement, _ depth: Int, _ texts: inout [String],
  _ buttons: inout [(String, AXUIElement)]
) {
  guard depth < 12 else { return }
  if value(element, kAXRoleAttribute) as? String == kAXButtonRole {
    buttons.append((value(element, kAXTitleAttribute) as? String ?? "", element))
    return
  }
  for name in [kAXValueAttribute, kAXTitleAttribute, kAXDescriptionAttribute] {
    if let text = value(element, name) as? String, !text.isEmpty { texts.append(text) }
  }
  for child in value(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] {
    walk(child, depth + 1, &texts, &buttons)
  }
}
struct Alert {
  let pid: pid_t
  let texts: [String]
  let buttons: [(String, AXUIElement)]
}
let agent = "com.apple.UserNotificationCenter"
/// Processes of the system notification agent. NSWorkspace's list changes only while the main
/// run loop runs, which this polling tool never does, so an agent launched after the helper
/// started would stay invisible. The on-screen window list is read fresh on every call.
func agentProcesses() -> Set<pid_t> {
  var pids = Set(
    NSWorkspace.shared.runningApplications.filter { $0.bundleIdentifier == agent }.map(
      \.processIdentifier))
  let rows =
    CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
  for row in rows {
    guard let pid = (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
      NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == agent
    else { continue }
    pids.insert(pid)
  }
  return pids
}
/// Every window of the system notification agent.
func notificationWindows() -> [Alert] {
  var found: [Alert] = []
  for pid in agentProcesses().sorted() {
    let process = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(process, 1)
    for window in value(process, kAXWindowsAttribute) as? [AXUIElement] ?? [] {
      var texts: [String] = []
      var buttons: [(String, AXUIElement)] = []
      walk(window, 0, &texts, &buttons)
      found.append(Alert(pid: pid, texts: texts, buttons: buttons))
    }
  }
  return found
}
/// Only the exact ScreenCaptureKit consent wording for the suite's known bundle names.
/// A matching app name in a different notification is not sufficient authority to press it.
func alerts(naming names: [String]) -> [Alert] {
  notificationWindows().filter { alert in
    names.contains { name in
      alert.texts.contains("“\(name)” is requesting to bypass the system private window picker and directly access your screen and audio.")
    }
  }
}
func now() -> Int { Int(Date().timeIntervalSince1970 * 1000) }
var report: [String: Any] = ["startedAt": now(), "trusted": AXIsProcessTrusted()]
func finish(_ outcome: String, _ status: Int32) -> Never {
  report["outcome"] = outcome
  report["finishedAt"] = now()
  let data = try! JSONSerialization.data(withJSONObject: report, options: [.sortedKeys])
  FileHandle.standardOutput.write(data + Data("\n".utf8))
  exit(status)
}
let arguments = CommandLine.arguments
guard (3...4).contains(arguments.count), let wait = Int(arguments[2]), wait >= 0,
  let namesData = arguments[1].data(using: .utf8),
  let names = try? JSONDecoder().decode([String].self, from: namesData), !names.isEmpty,
  names.allSatisfy({ !$0.isEmpty }), arguments.count == 3 || arguments[3] == "inspect"
else { finish("usage", 64) }
// Without Accessibility every scan is empty, which must never read as "no alert".
guard AXIsProcessTrusted() else { finish("untrusted", 3) }
if arguments.count == 4 {
  report["others"] = notificationWindows().prefix(16).map {
    ["pid": Int($0.pid), "texts": $0.texts.map { String($0.prefix(500)) }, "buttons": $0.buttons.map(\.0)]
  }
  finish("observed", 0)
}
let deadline = Date().addingTimeInterval(Double(wait) / 1000)
var seen = alerts(naming: names)
while seen.isEmpty && Date() < deadline {
  usleep(200_000)
  seen = alerts(naming: names)
}
guard !seen.isEmpty else {
  // Evidence for a wording this helper does not recognize: whatever else the agent shows.
  report["others"] = notificationWindows().prefix(4).map {
    ["pid": Int($0.pid), "texts": $0.texts.map { String($0.prefix(500)) }, "buttons": $0.buttons.map(\.0)]
  }
  finish("absent", 0)
}
report["appearedAt"] = now()
report["pid"] = Int(seen[0].pid)
var answers: [[String: Any]] = []
// One alert per capturing process; a second one would be an unexplained extra and is reported.
for _ in 0..<4 {
  guard let alert = seen.first else { break }
  var row: [String: Any] = [
    "pid": Int(alert.pid), "texts": alert.texts, "buttons": alert.buttons.map(\.0),
  ]
  guard
    let allow = alert.buttons.first(where: { $0.0 == "Allow" })
  else {
    answers.append(row)
    report["answers"] = answers
    finish("no_allow_button", 2)
  }
  let result = AXUIElementPerformAction(allow.1, kAXPressAction as CFString)
  row["pressed"] = allow.0
  row["pressResult"] = Int(result.rawValue)
  answers.append(row)
  let before = seen.count
  let settle = Date().addingTimeInterval(10)
  repeat {
    usleep(200_000)
    seen = alerts(naming: names)
  } while seen.count >= before && Date() < settle
  if result != .success || seen.count >= before { break }
}
report["answers"] = answers
report["goneAt"] = now()
report["remaining"] = seen.count
finish(seen.isEmpty ? (answers.count == 1 ? "answered" : "answered_several") : "still_visible", seen.isEmpty ? 0 : 2)
