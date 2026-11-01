// Read-only independent AppKit inventory evidence for the owned VM fixture.
import AppKit
import Foundation

let pid = pid_t(Int32(CommandLine.arguments.dropFirst().first ?? "") ?? -1)
let bundleID = CommandLine.arguments.dropFirst(2).first ?? ""
let installedID = CommandLine.arguments.dropFirst(3).first ?? ""
let workspace = NSWorkspace.shared
func snapshot(_ app: NSRunningApplication) -> [String: Any] {
    let activation: String
    switch app.activationPolicy {
    case .regular: activation = "regular"
    case .accessory: activation = "accessory"
    case .prohibited: activation = "prohibited"
    @unknown default: activation = "unknown"
    }
    return [
        "pid": Int(app.processIdentifier),
        "name": app.localizedName ?? "",
        "bundleId": app.bundleIdentifier ?? "",
        "path": app.bundleURL?.path ?? "",
        "isRunning": !app.isTerminated,
        "isFrontmost": app.isActive,
        "activationPolicy": activation,
    ]
}
let running = workspace.runningApplications
let byPID = NSRunningApplication(processIdentifier: pid)
let byBundle = NSRunningApplication.runningApplications(withBundleIdentifier: bundleID)
let installedRunning = NSRunningApplication.runningApplications(withBundleIdentifier: installedID)
let value: [String: Any] = [
    "workspaceMatches": running.filter { $0.processIdentifier == pid }.map(snapshot),
    "directPID": byPID.map { snapshot($0) as Any } ?? NSNull(),
    "bundleMatches": byBundle.map(snapshot),
    "installedFixtureRunningCount": installedRunning.count,
    "frontmostPID": Int(workspace.frontmostApplication?.processIdentifier ?? 0),
    "frontmost": workspace.frontmostApplication.map { snapshot($0) as Any } ?? NSNull(),
    "uptimeSeconds": ProcessInfo.processInfo.systemUptime,
]
let data = try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
FileHandle.standardOutput.write(data)
FileHandle.standardOutput.write(Data("\n".utf8))
