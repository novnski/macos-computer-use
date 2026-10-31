import AppKit
import Darwin
import ScreenCaptureKit

// VM-only diagnostic for the exact public filter/configuration API. One attempt per filter,
// dimensions/error domain+code only; never copies, saves or prints captured pixel bytes.
@main struct CaptureProbeOracle {
    static func main() async {
        var hypervisor: Int32 = 0
        var length = MemoryLayout<Int32>.size
        guard ProcessInfo.processInfo.environment["MACOS_COMPUTER_USE_E2E_VM"] == "1",
              sysctlbyname("kern.hv_vmm_present", &hypervisor, &length, nil, 0) == 0,
              hypervisor == 1, CGPreflightScreenCaptureAccess() else {
            print("{\"outcome\":\"refused_without_actual_VM_grant\"}"); return
        }
        var outcomes: [[String: Any]] = []
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
            guard let display = content.displays.first else { print("{\"outcome\":\"no_display\"}"); return }
            for mode in ["empty_include", "exclude_observed_windows"] {
                let filter = mode == "empty_include" ? SCContentFilter(display: display, including: []) : SCContentFilter(display: display, excludingWindows: content.windows)
                let config = SCStreamConfiguration(); config.width = 2; config.height = 2; config.showsCursor = false; config.capturesAudio = false
                do {
                    let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
                    outcomes.append(["filter": mode, "ok": true, "width": image.width, "height": image.height])
                } catch {
                    let error = error as NSError
                    outcomes.append(["filter": mode, "ok": false, "domain": error.domain, "code": error.code])
                    if error.domain == SCStreamErrorDomain && error.code == SCStreamError.Code.userDeclined.rawValue { break }
                }
            }
        } catch { let error = error as NSError; outcomes.append(["phase": "enumeration", "domain": error.domain, "code": error.code]) }
        let data = try! JSONSerialization.data(withJSONObject: ["outcomes": outcomes], options: [.sortedKeys])
        FileHandle.standardOutput.write(data)
    }
}
