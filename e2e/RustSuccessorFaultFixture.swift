// Native AXPress fixture for the RM-039C paired-read failure contract. Each process runs one
// armed mode. The press returns normally; only the following Accessibility traversal is delayed.
import AppKit
import Foundation

final class Fixture: NSObject, NSApplicationDelegate {
    let statePath = CommandLine.arguments.dropFirst().first ?? ""
    let lock = NSLock()
    var mode = CommandLine.arguments.dropFirst(2).first ?? "normal"
    var pressCount = 0
    var rootReads = 0
    var childReads = 0
    var completedPasses = 0
    var firstPassAtMs = 0.0
    var rootFaultAtMs = 0.0
    var generation = 0
    // Timing only, in uptime ms. Every Accessibility reply needs this thread, so a gap here
    // separates a stalled fixture from a stalled engine.
    var lastTickAtMs = 0.0
    var lastStallAtMs = 0.0
    var lastStallMs = 0.0
    var maxStallMs = 0.0
    var stallCount = 0
    var stallTotalMs = 0.0
    var maxWriteMs = 0.0
    var intentionalHang = false
    var statusChangedAtMs = 0.0
    var status = NSTextField(labelWithString: "Generation: 0")
    var window: FaultWindow!

    func applicationDidFinishLaunching(_ notification: Notification) {
        let area = NSScreen.screens.first?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
        window = FaultWindow(contentRect: NSRect(x: area.minX + 80, y: area.maxY - 310, width: 360, height: 240),
                             styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Rust Successor Fault Fixture"
        window.isReleasedWhenClosed = false
        window.fixture = self
        let button = PressTarget(frame: NSRect(x: 20, y: 155, width: 260, height: 35))
        button.fixture = self
        status.frame = NSRect(x: 20, y: 105, width: 260, height: 30)
        status.setAccessibilityIdentifier("rust.successor.status")
        let ordinary = NSTextField(labelWithString: "Ordinary row")
        ordinary.frame = NSRect(x: 20, y: 70, width: 260, height: 25)
        ordinary.setAccessibilityIdentifier("rust.successor.ordinary")
        let trailing = FaultChild(frame: NSRect(x: 20, y: 25, width: 260, height: 25))
        trailing.fixture = self
        let content = NSView(frame: NSRect(x: 0, y: 0, width: 360, height: 210))
        content.addSubview(button)
        content.addSubview(status)
        content.addSubview(ordinary)
        content.addSubview(trailing)
        window.contentView = content
        window.makeKeyAndOrderFront(nil)
        let timer = Timer(timeInterval: 0.02, repeats: true) { [weak self] _ in self?.tick() }
        RunLoop.main.add(timer, forMode: .common)
        tick()
        watchForStalls()
    }

    func watchForStalls() {
        guard !statePath.isEmpty else { return }
        #if arch(arm64)
        MainThreadSampler(path: statePath + ".stalls.jsonl").watch { [self] in
            lock.lock()
            defer { lock.unlock() }
            return (intentionalHang ? 0 : lastTickAtMs, statusChangedAtMs)
        }
        #endif
    }

    func pressed() {
        lock.lock()
        pressCount += 1
        let next = pressCount
        let selected = mode
        lock.unlock()
        writeState()
        if selected == "normal" || selected == "cap" {
            let delay = selected == "cap" ? 2.0 : 0.6
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                guard let self else { return }
                self.lock.lock()
                self.generation = next
                self.statusChangedAtMs = ProcessInfo.processInfo.systemUptime * 1000
                self.lock.unlock()
                self.status.stringValue = "Generation: \(next)"
                self.writeState()
            }
        }
    }

    func rootRole() -> NSAccessibility.Role? {
        lock.lock()
        if pressCount > 0 { rootReads += 1 }
        let shouldHang = pressCount > 0 && (mode == "first_fail" ||
                         (mode == "later_fail" && completedPasses >= 1 && rootReads >= 2))
        if shouldHang && rootFaultAtMs == 0 { rootFaultAtMs = ProcessInfo.processInfo.systemUptime * 1000 }
        if shouldHang { intentionalHang = true }
        lock.unlock()
        writeState()
        if shouldHang { Thread.sleep(forTimeInterval: 4.0) }
        return .window
    }

    func childRole() -> NSAccessibility.Role? {
        lock.lock()
        if pressCount > 0 {
            childReads += 1
            if mode == "later_fail" {
                completedPasses += 1
                if firstPassAtMs == 0 { firstPassAtMs = ProcessInfo.processInfo.systemUptime * 1000 }
            }
        }
        let shouldHang = pressCount > 0 && mode == "partial"
        if shouldHang { intentionalHang = true }
        lock.unlock()
        writeState()
        if shouldHang { Thread.sleep(forTimeInterval: 4.0) }
        return .staticText
    }

    func noteTick() {
        let now = ProcessInfo.processInfo.systemUptime * 1000
        lock.lock()
        if lastTickAtMs > 0 && now - lastTickAtMs >= 100 {
            stallCount += 1
            lastStallAtMs = now
            lastStallMs = now - lastTickAtMs
            stallTotalMs += lastStallMs
            maxStallMs = max(maxStallMs, lastStallMs)
        }
        lastTickAtMs = now
        intentionalHang = false
        lock.unlock()
    }

    func tick() {
        noteTick()
        let commandPath = statePath + ".cmd"
        if let command = try? String(contentsOfFile: commandPath, encoding: .utf8) {
            try? FileManager.default.removeItem(atPath: commandPath)
            let requested = command.trimmingCharacters(in: .whitespacesAndNewlines)
            if requested == "normal" {
                lock.lock()
                mode = requested
                lock.unlock()
            }
        }
        writeState()
    }

    func writeState() {
        guard !statePath.isEmpty else { return }
        lock.lock()
        let value: [String: Any] = ["pid": Int(getpid()), "active": NSApp.isActive,
                                    "mode": mode, "pressCount": pressCount,
                                    "rootReads": rootReads, "childReads": childReads,
                                    "completedPasses": completedPasses,
                                    "firstPassAtMs": firstPassAtMs, "rootFaultAtMs": rootFaultAtMs,
                                    "generation": generation,
                                    "uptimeMs": ProcessInfo.processInfo.systemUptime * 1000,
                                    "lastStallAtMs": lastStallAtMs, "lastStallMs": lastStallMs,
                                    "maxStallMs": maxStallMs, "stallCount": stallCount,
                                    "stallTotalMs": stallTotalMs, "maxWriteMs": maxWriteMs]
        lock.unlock()
        let started = ProcessInfo.processInfo.systemUptime
        if let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) {
            try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic)
        }
        let tookMs = (ProcessInfo.processInfo.systemUptime - started) * 1000
        lock.lock()
        maxWriteMs = max(maxWriteMs, tookMs)
        lock.unlock()
    }
}

#if arch(arm64)
// Settles what a main-thread stall is doing. Each frame is a module and its nearest exported
// symbol, never UI text. Bounded to 30 samples of 40 frames per process, in the private directory.
final class MainThreadSampler {
    private let thread = mach_thread_self()
    private let stackHigh: UInt
    private let stackLow: UInt
    private let frames = UnsafeMutablePointer<UInt>.allocate(capacity: 40)
    private let path: String

    // Created on the main thread, which is the one it samples.
    init(path: String) {
        self.path = path
        stackHigh = UInt(bitPattern: pthread_get_stackaddr_np(pthread_self()))
        stackLow = stackHigh - UInt(pthread_get_stacksize_np(pthread_self()))
    }

    func watch(_ read: @escaping () -> (tickAtMs: Double, statusAtMs: Double)) {
        Thread.detachNewThread { [self] in
            var samples = 0
            var nextAtMs = 0.0
            while samples < 30 {
                Thread.sleep(forTimeInterval: 0.02)
                let seen = read()
                let now = ProcessInfo.processInfo.systemUptime * 1000
                guard seen.tickAtMs > 0, now - seen.tickAtMs >= 80, now >= nextAtMs else { continue }
                nextAtMs = now + 60
                samples += 1
                append(depth: capture(), stalledMs: now - seen.tickAtMs,
                       sinceStatusMs: seen.statusAtMs > 0 ? now - seen.statusAtMs : -1)
            }
        }
    }

    // The stopped thread may hold malloc's lock, so nothing here allocates until it resumes.
    private func capture() -> Int {
        guard thread_suspend(thread) == KERN_SUCCESS else { return 0 }
        defer { thread_resume(thread) }
        var state = arm_thread_state64_t()
        var count = mach_msg_type_number_t(MemoryLayout<arm_thread_state64_t>.size / MemoryLayout<natural_t>.size)
        let result = withUnsafeMutablePointer(to: &state) {
            $0.withMemoryRebound(to: natural_t.self, capacity: Int(count)) {
                thread_get_state(thread, thread_state_flavor_t(ARM_THREAD_STATE64), $0, &count)
            }
        }
        guard result == KERN_SUCCESS else { return 0 }
        let mask: UInt = 0x0000_7FFF_FFFF_FFFF
        frames[0] = UInt(state.__pc) & mask
        frames[1] = UInt(state.__lr) & mask
        var depth = 2
        var frame = UInt(state.__fp) & mask
        while depth < 40, frame >= stackLow, frame + 16 <= stackHigh, frame & 15 == 0,
              let slots = UnsafePointer<UInt>(bitPattern: frame) {
            let caller = slots[1] & mask
            let next = slots[0] & mask
            guard caller != 0 else { break }
            frames[depth] = caller
            depth += 1
            guard next > frame else { break }
            frame = next
        }
        return depth
    }

    private func append(depth: Int, stalledMs: Double, sinceStatusMs: Double) {
        let names = (0..<depth).map { index -> String in
            var info = Dl_info()
            let address = frames[index]
            guard let pointer = UnsafeRawPointer(bitPattern: address), dladdr(pointer, &info) != 0,
                  let file = info.dli_fname else { return "? 0x" + String(address, radix: 16) }
            let module = URL(fileURLWithPath: String(cString: file)).lastPathComponent
            guard let symbol = info.dli_sname else {
                return "\(module) +0x" + String(address &- UInt(bitPattern: info.dli_fbase), radix: 16)
            }
            return "\(module) \(String(cString: symbol))+\(address &- UInt(bitPattern: info.dli_saddr))"
        }
        let row: [String: Any] = ["stalledMs": Int(stalledMs), "sinceStatusMs": Int(sinceStatusMs), "frames": names]
        guard let data = try? JSONSerialization.data(withJSONObject: row) else { return }
        let line = data + Data([10])
        if let handle = FileHandle(forWritingAtPath: path) {
            _ = try? handle.seekToEnd()
            try? handle.write(contentsOf: line)
            try? handle.close()
        } else {
            try? line.write(to: URL(fileURLWithPath: path))
        }
    }
}
#endif

final class FaultWindow: NSWindow {
    weak var fixture: Fixture?
    override func accessibilityRole() -> NSAccessibility.Role? {
        fixture?.rootRole() ?? .window
    }
}

final class PressTarget: NSView {
    weak var fixture: Fixture?
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .button }
    override func accessibilityTitle() -> String? { "Press once" }
    override func accessibilityIdentifier() -> String { "rust.successor.press" }
    override func accessibilityPerformPress() -> Bool { fixture?.pressed(); return true }
}

final class FaultChild: NSView {
    weak var fixture: Fixture?
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { fixture?.childRole() ?? .staticText }
    override func accessibilityLabel() -> String? { "Trailing required row" }
    override func accessibilityIdentifier() -> String { "rust.successor.trailing" }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let fixture = Fixture()
app.delegate = fixture
app.run()
