import AppKit

/// Chromium browsers that can load the extension. Keep in step with `browserSpecs` in
/// src/browsers.ts (docs/features/distribution.md, items 36–42).
struct ChromiumBrowser: Equatable {
    let id: String
    let name: String
    let bundleId: String
    let extensionsURL: String

    static let all: [ChromiumBrowser] = [
        .init(id: "chrome", name: "Google Chrome", bundleId: "com.google.Chrome", extensionsURL: "chrome://extensions"),
        .init(id: "chrome-beta", name: "Google Chrome Beta", bundleId: "com.google.Chrome.beta", extensionsURL: "chrome://extensions"),
        .init(id: "chrome-dev", name: "Google Chrome Dev", bundleId: "com.google.Chrome.dev", extensionsURL: "chrome://extensions"),
        .init(id: "chrome-canary", name: "Google Chrome Canary", bundleId: "com.google.Chrome.canary", extensionsURL: "chrome://extensions"),
        .init(id: "chromium", name: "Chromium", bundleId: "org.chromium.Chromium", extensionsURL: "chrome://extensions"),
        .init(id: "edge", name: "Microsoft Edge", bundleId: "com.microsoft.edgemac", extensionsURL: "edge://extensions"),
        .init(id: "edge-beta", name: "Microsoft Edge Beta", bundleId: "com.microsoft.edgemac.Beta", extensionsURL: "edge://extensions"),
        .init(id: "edge-dev", name: "Microsoft Edge Dev", bundleId: "com.microsoft.edgemac.Dev", extensionsURL: "edge://extensions"),
        .init(id: "edge-canary", name: "Microsoft Edge Canary", bundleId: "com.microsoft.edgemac.Canary", extensionsURL: "edge://extensions"),
        .init(id: "brave", name: "Brave Browser", bundleId: "com.brave.Browser", extensionsURL: "brave://extensions"),
        .init(id: "brave-beta", name: "Brave Browser Beta", bundleId: "com.brave.Browser.beta", extensionsURL: "brave://extensions"),
        .init(id: "brave-nightly", name: "Brave Browser Nightly", bundleId: "com.brave.Browser.nightly", extensionsURL: "brave://extensions"),
        .init(id: "arc", name: "Arc", bundleId: "company.thebrowser.Browser", extensionsURL: "arc://extensions"),
        .init(id: "vivaldi", name: "Vivaldi", bundleId: "com.vivaldi.Vivaldi", extensionsURL: "vivaldi://extensions"),
        .init(id: "vivaldi-snapshot", name: "Vivaldi Snapshot", bundleId: "com.vivaldi.Vivaldi.snapshot", extensionsURL: "vivaldi://extensions"),
        .init(id: "opera", name: "Opera", bundleId: "com.operasoftware.Opera", extensionsURL: "opera://extensions"),
        .init(id: "opera-gx", name: "Opera GX", bundleId: "com.operasoftware.OperaGX", extensionsURL: "opera://extensions"),
        .init(id: "helium", name: "Helium", bundleId: "net.imput.helium", extensionsURL: "chrome://extensions"),
    ]

    var appURL: URL? { NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId) }
    var isRunning: Bool { !NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).isEmpty }
    var icon: NSImage? { appURL.map { NSWorkspace.shared.icon(forFile: $0.path) } }
    /// "Chrome", "Edge", "Brave", … for buttons.
    var shortName: String { name.replacingOccurrences(of: "Google ", with: "").replacingOccurrences(of: "Microsoft ", with: "").replacingOccurrences(of: " Browser", with: "") }

    static var installed: [ChromiumBrowser] { all.filter { $0.appURL != nil } }

    static let setupDirectory = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/macOS Computer Use MCP")

    /// Browsers whose native host this install registered: native-hosts.json from
    /// `mcu install-browser`, or the single Chrome host an older installer recorded.
    static func registered() -> [ChromiumBrowser] {
        let fileManager = FileManager.default
        if let data = try? Data(contentsOf: setupDirectory.appendingPathComponent("native-hosts.json")),
           let hosts = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
           let rows = hosts["browsers"] as? [[String: Any]] {
            return rows.compactMap { row in
                guard let id = row["id"] as? String, let manifest = row["manifest"] as? String, fileManager.fileExists(atPath: manifest) else { return nil }
                return all.first { $0.id == id }
            }
        }
        guard let data = try? Data(contentsOf: setupDirectory.appendingPathComponent("browser-setup.json")),
              let setup = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let host = setup["nativeHost"] as? String, fileManager.fileExists(atPath: host) else { return [] }
        return host.contains("/Google/Chrome/NativeMessagingHosts/") ? all.filter { $0.id == "chrome" } : []
    }

    /// The browser setup opens: running and registered, then registered, running, installed.
    static func preferred(installed: [ChromiumBrowser] = installed, registered: [ChromiumBrowser] = registered()) -> ChromiumBrowser? {
        let usable = installed.filter { registered.contains($0) }
        return usable.first(where: \.isRunning) ?? usable.first ?? installed.first(where: \.isRunning) ?? installed.first
    }

    /// "Google Chrome", "Google Chrome and Helium", "Google Chrome, Arc and 2 more".
    static func listName(_ browsers: [ChromiumBrowser]) -> String {
        let names = browsers.map(\.name)
        switch names.count {
        case 0: return "Google Chrome"
        case 1: return names[0]
        case 2: return "\(names[0]) and \(names[1])"
        case 3: return "\(names[0]), \(names[1]) and \(names[2])"
        default: return "\(names[0]), \(names[1]) and \(names.count - 2) more"
        }
    }

    /// Live state of the browser bridge, from the most to the least specific cause.
    static func probe() async -> ChromeStatus {
        let directory = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Caches/macos-computer-use/browsers")
        let files = ((try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.contentModificationDateKey])) ?? [])
            .filter { $0.pathExtension == "json" }
            .sorted { (try? $0.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast > (try? $1.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast }
        var checked = 0
        for file in files where checked < 8 {
            if Task.isCancelled { return .checking }
            // Registry files from crashed helpers stay behind; skip those whose process is gone.
            guard let data = try? Data(contentsOf: file), let row = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let pid = row["pid"] as? Int, kill(pid_t(pid), 0) == 0 || errno == EPERM,
                  let port = row["port"] as? Int, (1...65535).contains(port), let token = row["token"] as? String, token.count == 64, let url = URL(string: "http://127.0.0.1:\(port)/status") else { continue }
            checked += 1
            var request = URLRequest(url: url); request.timeoutInterval = 1; request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            if let (body, response) = try? await URLSession.shared.data(for: request), (response as? HTTPURLResponse)?.statusCode == 200,
               let result = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any], result["connected"] as? Bool == true {
                let browser = (row["browserPid"] as? Int).flatMap { NSRunningApplication(processIdentifier: pid_t($0))?.localizedName } ?? "your browser"
                return .connected(browser: browser)
            }
        }
        let installed = installed
        guard !installed.isEmpty else { return .chromeMissing }
        let registered = registered().filter { installed.contains($0) }
        let setup = setupDirectory.appendingPathComponent("browser-setup.json")
        guard !registered.isEmpty, let data = try? Data(contentsOf: setup), let config = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let path = config["extensionPath"] as? String, FileManager.default.fileExists(atPath: path) else { return .bridgeMissing }
        guard registered.contains(where: \.isRunning) else { return .chromeNotRunning }
        return .notConnected
    }
}
