import AppKit
import Foundation

// Independent native AX fixture. Only the VM suite launches this app.
final class SearchNode: NSView {
    weak var owner: SearchFixture?
    let key: String
    let role: NSAccessibility.Role
    let title: String
    let detail: String
    var value: String
    var rows: [SearchNode] = []
    var secure = false
    var cycle = false

    init(_ key: String, role: NSAccessibility.Role = .group, title: String = "",
         detail: String = "", value: String = "") {
        self.key = key
        self.role = role
        self.title = title
        self.detail = detail
        self.value = value
        super.init(frame: NSRect(x: 10, y: 10, width: 120, height: 24))
    }
    required init?(coder: NSCoder) { return nil }
    func append(_ child: SearchNode) {
        rows.append(child)
        addSubview(child)
    }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? {
        if owner?.mode == "slow" && key.hasPrefix("slow.") {
            Thread.sleep(forTimeInterval: 4)
        }
        return role
    }
    override func accessibilitySubrole() -> NSAccessibility.Subrole? {
        secure ? NSAccessibility.Subrole(rawValue: "AXSecureTextField") : nil
    }
    override func accessibilityTitle() -> String? { title }
    override func accessibilityLabel() -> String? { detail }
    override func accessibilityIdentifier() -> String { "search.\(key)" }
    override func accessibilityChildren() -> [Any]? {
        if secure { owner?.secureChildrenReads += 1; owner?.writeState() }
        return cycle ? [self] : rows
    }
    override func accessibilityValue() -> Any? {
        if secure { owner?.secureValueReads += 1; owner?.writeState() }
        return value
    }
    override func setAccessibilityValue(_ value: Any?) {
        guard role == .textField, !secure, let text = value as? String else { return }
        self.value = text
        owner?.editedValue = text
        owner?.writeState()
    }
    override func isAccessibilitySelectorAllowed(_ selector: Selector) -> Bool {
        if selector == #selector(setAccessibilityValue(_:)) { return role == .textField && !secure }
        return super.isAccessibilitySelectorAllowed(selector)
    }
    override func accessibilityPerformPress() -> Bool {
        guard role == .button else { return false }
        owner?.presses[key, default: 0] += 1
        owner?.writeState()
        return true
    }
    override func accessibilityFrame() -> NSRect {
        guard let window else { return .zero }
        return window.convertToScreen(convert(bounds, to: nil))
    }
}

final class SearchFixture: NSObject, NSApplicationDelegate {
    let statePath = CommandLine.arguments.dropFirst().first ?? ""
    var windows: [NSWindow] = []
    var mode = "dense"
    var epoch = 0
    var presses: [String: Int] = [:]
    var editedValue = "initial editable value"
    var secureValueReads = 0
    var secureChildrenReads = 0

    func node(_ key: String, role: NSAccessibility.Role = .group, title: String = "",
              detail: String = "", value: String = "") -> SearchNode {
        let result = SearchNode(key, role: role, title: title, detail: detail, value: value)
        result.owner = self
        return result
    }
    func applicationDidFinishLaunching(_ notification: Notification) {
        rebuild()
        let timer = Timer(timeInterval: 0.05, repeats: true) { [weak self] _ in self?.poll() }
        RunLoop.main.add(timer, forMode: .common)
    }
    func rebuild() {
        for window in windows { window.close() }
        windows.removeAll()
        presses = [:]
        editedValue = "initial editable value"
        secureValueReads = 0
        secureChildrenReads = 0
        for index in 0..<2 {
            let window = NSWindow(contentRect: NSRect(x: 60 + index * 320, y: 90, width: 300, height: 240),
                                  styleMask: [.titled, .closable], backing: .buffered, defer: false)
            window.title = "Search window \(index)"
            window.isReleasedWhenClosed = false
            let root = node("root.\(index)", title: "Root \(index)")
            root.frame = NSRect(x: 0, y: 0, width: 300, height: 240)
            window.contentView = root
            if index == 0 {
                if mode == "slow" {
                    for number in 0..<3 {
                        root.append(node("slow.\(number)", title: "Slow node"))
                    }
                } else if mode == "depth" {
                    var parent = root
                    for depth in 0..<35 {
                        let child = node("depth.\(depth)", title: "Depth \(depth)")
                        parent.append(child)
                        parent = child
                    }
                    parent.append(node("deep-target", role: .button, title: "Deep needle"))
                } else {
                    let fillerCount = mode == "overflow" ? 2400 : 400
                    for number in 0..<fillerCount {
                        root.append(node("filler.\(number)", title: "Filler \(number)"))
                    }
                    root.append(node("late-target", role: .button, title: "Late needle"))
                }
            }
            if mode == "dense" {
                for number in (index * 125)..<((index + 1) * 125) {
                    root.append(node("duplicate.\(number)", role: .button, title: "Duplicate Save"))
                }
                if index == 0 {
                    root.append(node("editable", role: .textField, title: "Editable field", value: editedValue))
                    root.append(node("description", title: "Ordinary", detail: "Description-only needle"))
                    let labels = ["Σ σ ς", "İ I ı i", "Straße STRASSE", "é e\u{301}", "🚀 café 東京", "  padded  "]
                    for (number, label) in labels.enumerated() {
                        root.append(node("unicode.\(number)", role: .button, title: label))
                    }
                    let cycle = node("cycle", title: "Cycle node")
                    cycle.cycle = true
                    root.append(cycle)
                    let password = node("secure", role: .textField, title: "Secret field", value: "fixture-search-secret-82b39")
                    password.secure = true
                    root.append(password)
                }
            }
            window.orderFrontRegardless()
            windows.append(window)
        }
        epoch += 1
        writeState()
    }
    func poll() {
        let commandPath = statePath + ".cmd"
        if let command = try? String(contentsOfFile: commandPath, encoding: .utf8) {
            try? FileManager.default.removeItem(atPath: commandPath)
            let requested = command.trimmingCharacters(in: .whitespacesAndNewlines)
            if ["dense", "overflow", "depth", "slow"].contains(requested) {
                mode = requested
                rebuild()
            }
        }
        writeState()
    }
    func writeState() {
        guard !statePath.isEmpty else { return }
        let state: [String: Any] = ["pid": Int(getpid()), "active": NSApp.isActive, "mode": mode,
            "epoch": epoch, "presses": presses, "editedValue": editedValue,
            "secureValueReads": secureValueReads, "secureChildrenReads": secureChildrenReads]
        if let data = try? JSONSerialization.data(withJSONObject: state) {
            try? data.write(to: URL(fileURLWithPath: statePath), options: .atomic)
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let fixture = SearchFixture()
app.delegate = fixture
app.run()
