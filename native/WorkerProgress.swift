import Foundation

/// Interim progress lines for the request being handled (docs/features/protocol.md, item 7): a
/// request that sets `progress: true` may be answered by `{"id": n, "progress": {…}}` lines before
/// its reply. Lines are written by the connection's own writer while its thread waits for the
/// reply, so they never interleave with a reply. Values carry counts and step kinds, never app text.
final class WorkerProgress {
    /// Writes one line to this worker's connection (set by the daemon and stdio loops).
    var write: ((Data) -> Void)?
    private var request: Any?
    func begin(_ input: [String: Any]) { request = input["progress"] as? Bool == true ? input["id"] : nil }
    func end() { request = nil }
    func report(_ value: [String: Any]) {
        guard let id = request, let write = write,
              let data = try? JSONSerialization.data(withJSONObject: ["id": id, "progress": value], options: [.sortedKeys]) else { return }
        write(data + Data([10]))
    }
}
