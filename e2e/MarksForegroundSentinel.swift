import AppKit
import Darwin
import Foundation

// The guarded marks supervisor owns this one normal-level VM window and its commands.
let args = Array(CommandLine.arguments.dropFirst())
var hypervisor: Int32 = 0
var hypervisorSize = MemoryLayout<Int32>.size
guard sysctlbyname("kern.hv_vmm_present", &hypervisor, &hypervisorSize, nil, 0) == 0,
      hypervisor == 1 else { exit(64) }

func refuseOwnedActivation(_ reason: String) -> Never {
    FileHandle.standardError.write(Data("Owned sentinel activation refused (\(reason))\n".utf8))
    exit(64)
}

// This short-lived helper runs from the supervisor and activates the exact other
// process, using the same public AppKit option as the verified explicit activation.
if args.first == "--activate-owned-sentinel" {
    guard args.count == 6, args[1].hasPrefix("/"), args[2].hasPrefix("/"),
          let originalPid = pid_t(args[4]), let targetPid = pid_t(args[5]) else {
        refuseOwnedActivation("arguments")
    }
    guard let bytes = try? Data(contentsOf: URL(fileURLWithPath: args[1])),
          let state = (try? JSONSerialization.jsonObject(with: bytes)) as? [String: Any],
          state["phase"] as? String == "activation-prepared", state["nonce"] as? String == args[3],
          state["commandPath"] as? String == args[2], state["supervisorPid"] as? Int == Int(getppid()),
          state["pid"] as? Int == Int(targetPid), state["originalPid"] as? Int == Int(originalPid) else {
        refuseOwnedActivation("prepared ownership")
    }
    guard let original = NSWorkspace.shared.frontmostApplication,
          original.processIdentifier == originalPid, original.bundleIdentifier == "com.apple.Terminal",
          let originalStart = state["originalLaunchTime"] as? Double,
          original.launchDate?.timeIntervalSince1970 == originalStart else {
        refuseOwnedActivation("original foreground identity")
    }
    guard let targetStart = state["sentinelLaunchTime"] as? Double,
          let target = NSRunningApplication(processIdentifier: targetPid), !target.isTerminated,
          target.bundleIdentifier == "dev.novnski.macos-computer-use.fixture.marks-foreground",
          target.launchDate?.timeIntervalSince1970 == targetStart,
          target.executableURL?.resolvingSymlinksInPath() == URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath() else {
        refuseOwnedActivation("sentinel identity")
    }
    // Claim the request before AppKit dispatch. A second invocation cannot replay it.
    let claim = Darwin.open(args[2] + ".activation-once", O_CREAT | O_EXCL | O_WRONLY, 0o600)
    guard claim >= 0 else { refuseOwnedActivation("request already claimed or claim unavailable") }
    close(claim)
    let accepted = target.activate(options: [.activateAllWindows])
    let receipt: [String: Any] = [
        "method": "NSRunningApplication.activate(.activateAllWindows)",
        "attempts": 1, "accepted": accepted, "targetPid": Int(targetPid),
        "frontmostAfterRequest": Int(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0),
    ]
    guard let data = try? JSONSerialization.data(withJSONObject: receipt) else { exit(1) }
    FileHandle.standardOutput.write(data)
    exit(0)
}

guard args.count == 7, args[0] == "--marks-vm-foreground",
      args[1].hasPrefix("/"), args[1].hasSuffix("-foreground.sentinel.json"),
      args[2].hasPrefix("/"), UUID(uuidString: args[3]) != nil,
      let originalPid = pid_t(args[4]), originalPid > 1,
      let supervisorPid = pid_t(args[5]), supervisorPid > 1,
      kill(supervisorPid, 0) == 0,
      let lifetime = Double(args[6]), lifetime > 0, lifetime <= 14_500,
      let original = NSRunningApplication(processIdentifier: originalPid),
      original.bundleIdentifier == "com.apple.Terminal",
      let originalStart = original.launchDate,
      let originalExecutable = original.executableURL,
      NSWorkspace.shared.frontmostApplication?.processIdentifier == originalPid else {
    exit(64)
}

final class MarksForegroundSentinel: NSObject, NSApplicationDelegate {
    private let stateURL = URL(fileURLWithPath: args[1])
    private let commandURL = URL(fileURLWithPath: args[2])
    private let nonce = args[3]
    private let originalPid: pid_t
    private let supervisorPid: pid_t
    private let originalStart: Date
    private let originalExecutable: URL
    private let expires: TimeInterval
    private var window: NSWindow?
    private var timer: Timer?
    private var activationPrepared = false
    private var shown = false
    private var restoreAttempts = 0
    private var finishing = false

    init(originalPid: pid_t, supervisorPid: pid_t, originalStart: Date, originalExecutable: URL, lifetime: TimeInterval) {
        self.originalPid = originalPid
        self.supervisorPid = supervisorPid
        self.originalStart = originalStart
        self.originalExecutable = originalExecutable
        self.expires = ProcessInfo.processInfo.systemUptime + lifetime
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard let screen = NSScreen.screens.first else {
            emit("setup-failed", reason: "primary screen unavailable")
            NSApp.terminate(nil)
            return
        }
        let view = NSView(frame: NSRect(x: 0, y: 0, width: 360, height: 188))
        let label = NSTextField(labelWithString: "Marks VM foreground reference")
        label.frame = NSRect(x: 24, y: 80, width: 312, height: 28)
        view.addSubview(label)
        let owned = NSWindow(contentRect: view.frame, styleMask: [.titled], backing: .buffered, defer: false)
        owned.title = "Marks VM foreground reference"
        owned.contentView = view
        owned.level = .normal
        owned.alphaValue = 0
        owned.setFrameTopLeftPoint(NSPoint(x: screen.visibleFrame.minX + 20, y: screen.visibleFrame.maxY - 20))
        owned.orderBack(nil)
        window = owned
        emit("ready")
        timer = Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { [weak self] _ in self?.poll() }
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        guard activationPrepared, !shown, !finishing, let owned = window else { return }
        shown = true
        owned.alphaValue = 1
        owned.makeKeyAndOrderFront(nil)
        emit("active")
    }

    private func emit(_ phase: String, reason: String = "") {
        var state: [String: Any] = [
            "phase": phase, "reason": reason, "nonce": nonce,
            "pid": Int(getpid()), "originalPid": Int(originalPid),
            "originalLaunchTime": originalStart.timeIntervalSince1970,
            "frontmostPid": Int(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0),
            "activationPrepared": activationPrepared, "restoreAttempts": restoreAttempts,
            "commandPath": commandURL.path, "supervisorPid": Int(supervisorPid),
            "sentinelLaunchTime": NSRunningApplication.current.launchDate?.timeIntervalSince1970 ?? 0,
        ]
        if let owned = window {
            let bounds = owned.frame
            state["windowId"] = owned.windowNumber
            state["bounds"] = [
                "x": Double(bounds.minX), "y": Double((NSScreen.screens.first?.frame.height ?? 0) - bounds.maxY),
                "width": Double(bounds.width), "height": Double(bounds.height),
            ]
        }
        if let data = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]) {
            try? data.write(to: stateURL, options: .atomic)
        }
    }

    private func poll() {
        if (kill(supervisorPid, 0) != 0 && errno == ESRCH) || ProcessInfo.processInfo.systemUptime >= expires {
            finish("supervisor lost or expired")
            return
        }
        guard let command = try? String(contentsOf: commandURL, encoding: .utf8) else { return }
        try? FileManager.default.removeItem(at: commandURL)
        switch command {
        case "\(nonce):prepare":
            guard !finishing, !activationPrepared, window != nil,
                  NSWorkspace.shared.frontmostApplication?.processIdentifier == originalPid else {
                finish("activation precondition changed")
                return
            }
            activationPrepared = true
            emit("activation-prepared")
        case "\(nonce):restore":
            finish("supervisor cleanup")
        default:
            break
        }
    }

    func finish(_ reason: String) {
        guard !finishing else { return }
        finishing = true
        timer?.invalidate()
        guard let target = NSRunningApplication(processIdentifier: originalPid),
              !target.isTerminated, target.bundleIdentifier == "com.apple.Terminal",
              target.launchDate == originalStart, target.executableURL == originalExecutable else {
            emit("restore-failed", reason: "exact original Terminal identity is unavailable")
            NSApp.terminate(nil)
            return
        }
        if NSWorkspace.shared.frontmostApplication?.processIdentifier != originalPid {
            restoreAttempts = 1
            emit("restoring", reason: reason)
            _ = target.activate(options: [.activateAllWindows])
        }
        waitForRestore(until: ProcessInfo.processInfo.systemUptime + 2, reason: reason)
    }

    private func waitForRestore(until deadline: TimeInterval, reason: String) {
        if NSWorkspace.shared.frontmostApplication?.processIdentifier == originalPid {
            emit("restored", reason: reason)
            NSApp.terminate(nil)
        } else if ProcessInfo.processInfo.systemUptime >= deadline {
            emit("restore-failed", reason: "original Terminal did not take foreground after one attempt")
            NSApp.terminate(nil)
        } else {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [weak self] in
                self?.waitForRestore(until: deadline, reason: reason)
            }
        }
    }
}

let app = NSApplication.shared
let delegate = MarksForegroundSentinel(
    originalPid: originalPid,
    supervisorPid: supervisorPid,
    originalStart: originalStart,
    originalExecutable: originalExecutable,
    lifetime: lifetime
)
app.delegate = delegate
app.setActivationPolicy(.regular)
signal(SIGTERM, SIG_IGN)
let terminate = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
terminate.setEventHandler { delegate.finish("SIGTERM") }
terminate.resume()
app.run()
