import Foundation
import Darwin

// VM-only process accounting. No AX, pixels, input, permission changes or systemwide tracing.
guard CommandLine.arguments.count == 2, let pid = Int32(CommandLine.arguments[1]), pid > 0 else { exit(64) }
var usage = rusage_info_v4()
let result = withUnsafeMutablePointer(to: &usage) { pointer in
    pointer.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) {
        proc_pid_rusage(pid, RUSAGE_INFO_V4, $0)
    }
}
guard result == 0 else { fputs("proc_pid_rusage failed: \(errno)\n", stderr); exit(1) }
// libproc.h defines PROC_PIDPATHINFO_MAXSIZE as 4 * MAXPATHLEN; Swift cannot import that macro.
var path = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
guard proc_pidpath(pid, &path, UInt32(path.count)) > 0 else { exit(1) }
let row: [String: Any] = [
    "pid": pid, "executable": String(cString: path),
    "processStart": String(usage.ri_proc_start_abstime),
    "residentBytes": usage.ri_resident_size, "footprintBytes": usage.ri_phys_footprint,
    "lifetimeMaxFootprintBytes": usage.ri_lifetime_max_phys_footprint,
    "packageIdleWakeups": usage.ri_pkg_idle_wkups, "interruptWakeups": usage.ri_interrupt_wkups,
    "userTimeNs": usage.ri_user_time, "systemTimeNs": usage.ri_system_time,
]
let data = try JSONSerialization.data(withJSONObject: row, options: [.sortedKeys])
FileHandle.standardOutput.write(data)
FileHandle.standardOutput.write(Data([10]))
