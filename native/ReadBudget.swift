import ApplicationServices
import Foundation

/// Bounded Accessibility reads (docs/features/worker-health.md, items 1-5). A messaging timeout
/// set on one AXUIElement applies to that object only, so without one every read of a hung app
/// waits the system default (about 6 s). Inside `run`, each read through attribute(), actions()
/// and the observe traversal first gives its element a short timeout that never ends past the
/// scope's deadline. A read that used up its time counts as a strike (an instant
/// kAXErrorCannotComplete, which Chromium answers while it builds its tree, does not). The first
/// such read is asked once more with `allowance`: an app that answers then is slow, not hung, and
/// the rest of the scope gives it that much per read. After `strikes` the app counts as not
/// answering and later reads in the scope return nothing without asking it. When the scope ends,
/// the elements it touched get the default timeout back, so actions wait as before.
final class AXReadBudget {
    static let strikes = 3
    static let allowance: TimeInterval = 3
    let deadline: Date
    private(set) var perRead: TimeInterval
    private(set) var timeouts = 0
    private var allowanceUsed = false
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
        // A scope whose deadline passed long ago was left by an exception (abandon() missed it).
        if let outer = current, outer.deadline.timeIntervalSinceNow > -30 { return try body(outer) }
        abandon()
        let budget = AXReadBudget(deadline: Date().addingTimeInterval(seconds), perRead: perRead)
        Thread.current.threadDictionary[key] = budget
        defer {
            Thread.current.threadDictionary.removeObject(forKey: key)
            for element in budget.touched { AXUIElementSetMessagingTimeout(element, 0) }
        }
        return try body(budget)
    }
    /// Drops the calling thread's scope that an Objective-C exception unwound (its `defer` never
    /// ran) and gives its elements the default timeout back (docs/features/worker-health.md, 17).
    static func abandon() {
        guard let budget = current else { return }
        Thread.current.threadDictionary.removeObject(forKey: key)
        for element in budget.touched { AXUIElementSetMessagingTimeout(element, 0) }
    }
    /// The time a read may take now: at most `limit`, at least 0.25 s, never past the deadline.
    private func timeout(_ limit: TimeInterval) -> TimeInterval { min(limit, max(0.25, deadline.timeIntervalSinceNow)) }
    /// One Accessibility message through the budget, or nil once the app stopped answering (the
    /// message is not sent).
    func perform(_ element: AXUIElement, _ message: () -> AXError) -> AXError? {
        guard !exhausted else { return nil }
        if touched.last.map({ !CFEqual($0, element) }) ?? true { touched.append(element) }
        var limit = timeout(perRead)
        AXUIElementSetMessagingTimeout(element, Float(limit))
        var started = Date()
        var code = message()
        if code == .cannotComplete, Date().timeIntervalSince(started) >= limit * 0.8, !allowanceUsed {
            allowanceUsed = true
            limit = timeout(Self.allowance)
            AXUIElementSetMessagingTimeout(element, Float(limit))
            started = Date()
            code = message()
            if code != .cannotComplete { perRead = max(perRead, limit) }
        }
        if code == .cannotComplete, Date().timeIntervalSince(started) >= limit * 0.8 { timeouts += 1 }
        return code
    }
}
