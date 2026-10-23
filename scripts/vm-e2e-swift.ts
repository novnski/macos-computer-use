/**
 * macOS 15+ asks once a month before an app may "bypass the system private window picker",
 * separately from the Screen Recording grant. In this disposable guest only, a helper started
 * from Terminal (which holds Accessibility) presses Allow on that one alert: `provoke` triggers
 * Terminal's own alert and approves it; `watch` approves any that appear while suites run.
 */
export const approveCapture = String.raw`import AppKit
import ApplicationServices
import ScreenCaptureKit

func value(_ element: AXUIElement, _ name: String) -> AnyObject? {
  var result: AnyObject?
  return AXUIElementCopyAttributeValue(element, name as CFString, &result) == .success ? result : nil
}
func walk(_ element: AXUIElement, _ depth: Int, _ texts: inout [String], _ buttons: inout [(String, AXUIElement)]) {
  guard depth < 12 else { return }
  let role = value(element, kAXRoleAttribute) as? String ?? ""
  let title = value(element, kAXTitleAttribute) as? String ?? ""
  if role == kAXButtonRole { buttons.append((title, element)) }
  for name in [kAXValueAttribute, kAXTitleAttribute, kAXDescriptionAttribute] {
    if let text = value(element, name) as? String { texts.append(text) }
  }
  for child in value(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] {
    walk(child, depth + 1, &texts, &buttons)
  }
}
let mode = CommandLine.arguments.dropFirst().first ?? "watch"
if mode == "provoke" {
  // ScreenCaptureKit is what raises the alert; screencapture(1) does not.
  Task.detached {
    do {
      let content = try await SCShareableContent.current
      guard let display = content.displays.first else { return print("no display") }
      let filter = SCContentFilter(display: display, excludingWindows: [])
      let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: SCStreamConfiguration())
      print("captured \(image.width)x\(image.height)")
      fflush(stdout)
      exit(0) // Already granted: don't spend the entire 45-second alert budget on every run.
    } catch { print("capture failed: \(error)") }
    fflush(stdout)
  }
}
let deadline = Date().addingTimeInterval(mode == "provoke" ? 45 : 4 * 3600)
var approved = 0
var lastApproval = Date.distantPast
while Date() < deadline {
  if mode == "provoke", approved > 0, Date().timeIntervalSince(lastApproval) > 5 { break }
  for app in NSWorkspace.shared.runningApplications where app.bundleIdentifier == "com.apple.UserNotificationCenter" {
    let process = AXUIElementCreateApplication(app.processIdentifier)
    for window in value(process, kAXWindowsAttribute) as? [AXUIElement] ?? [] {
      var texts: [String] = []
      var buttons: [(String, AXUIElement)] = []
      walk(window, 0, &texts, &buttons)
      guard let prompt = texts.first(where: { $0.contains("bypass the system private window picker") }),
        let allow = buttons.first(where: { $0.0 == "Allow" })?.1
      else { continue }
      let result = AXUIElementPerformAction(allow, kAXPressAction as CFString)
      print("\(ISO8601DateFormatter().string(from: Date())) pressed Allow (\(result.rawValue)): \(prompt)")
      fflush(stdout)
      approved += 1
      lastApproval = Date()
    }
  }
  usleep(500_000)
}
print("approved=\(approved)")
`;

/**
 * A headless guest boots at 1024x768 and jumps to the VM's configured display mode as soon as
 * another display appears (the Agent Desk's virtual display), which moves every window. Pinning
 * the configured mode first keeps the guest's display stable during the suites.
 */
export const pinDisplay = String.raw`import CoreGraphics
import Foundation

let display = CGMainDisplayID()
let width = Int(CommandLine.arguments[1]) ?? 1920, height = Int(CommandLine.arguments[2]) ?? 1080
let options = [kCGDisplayShowDuplicateLowResolutionModes: true] as CFDictionary
let modes = (CGDisplayCopyAllDisplayModes(display, options) as? [CGDisplayMode]) ?? []
func describe(_ mode: CGDisplayMode?) -> String { mode.map { "\($0.width)x\($0.height)@\($0.pixelWidth)x\($0.pixelHeight)" } ?? "none" }
print("before \(describe(CGDisplayCopyDisplayMode(display)))")
guard let mode = modes.filter({ $0.width == width && $0.height == height }).max(by: { $0.pixelWidth < $1.pixelWidth }) else {
  print("no \(width)x\(height) mode among \(modes.map(describe))"); exit(0)
}
var config: CGDisplayConfigRef?
CGBeginDisplayConfiguration(&config)
CGConfigureDisplayWithDisplayMode(config, display, mode, nil)
print("configure \(CGCompleteDisplayConfiguration(config, .permanently).rawValue)")
print("after \(describe(CGDisplayCopyDisplayMode(display)))")
`;
