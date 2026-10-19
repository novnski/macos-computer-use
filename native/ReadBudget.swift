import ApplicationServices
import Foundation

/// Bounded Accessibility reads (docs/features/worker-health.md, items 1-5). A messaging timeout
/// set on one AXUIElement applies to that object only, so without one every read of a hung app
/// waits the system default (about 6 s). Inside `run`, each read through attribute(), actions()
/// and the observe traversal first gives its element a short timeout that never ends past the
/// scope's deadline, and timed-out reads are counted: after `strikes` of them the app counts as
/// not answering and later reads in the scope return nothing without asking it. When the scope
/// ends, the elements it touched get the default timeout back, so actions wait as before.
final class AXReadBudget {
    static let strikes = 3
    let deadline: Date
    let perRead: TimeInterval
    private(set) var timeouts = 0
    private var touched: [AXUIElement] = []
    var exhausted: Bool { timeouts >= Self.strikes }
    private init(deadline: Date, perRead: TimeInterval) {
        self.deadline = deadline
        self.perRead = perRead
    }
    private static let key = "macos-computer-use.AXReadBudget"
    /// The scope of the calling thread (requests read on the main thread, waits on their own).
    static var current: AXReadBudget? { Thread.current.threadDictionary[key] as? AXReadBudget }
    /// A scope nested in another one (a paired read's observes) shares the outer budget.
    static func run<T>(seconds: TimeInterval, perRead: TimeInterval = 1, _ body: (AXReadBudget) throws -> T) rethrows -> T {
        if let outer = current { return try body(outer) }
        let budget = AXReadBudget(deadline: Date().addingTimeInterval(seconds), perRead: perRead)
        Thread.current.threadDictionary[key] = budget
        defer {
            Thread.current.threadDictionary.removeObject(forKey: key)
            for element in budget.touched { AXUIElementSetMessagingTimeout(element, 0) }
        }
        return try body(budget)
    }
    /// Before a read: gives the element the remaining time (at most `perRead`, at least 0.25 s),
    /// or answers false once the app stopped answering, and the read is skipped.
    func prepare(_ element: AXUIElement) -> Bool {
        guard !exhausted else { return false }
        AXUIElementSetMessagingTimeout(element, Float(min(perRead, max(0.25, deadline.timeIntervalSinceNow))))
        if touched.last.map({ !CFEqual($0, element) }) ?? true { touched.append(element) }
        return true
    }
    func record(_ code: AXError) {
        if code == .cannotComplete { timeouts += 1 }
    }
}
