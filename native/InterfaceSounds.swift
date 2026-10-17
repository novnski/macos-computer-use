import AppKit

/// Event sounds (Settings > General > Sounds). Off by default, each event chosen by the user, never
/// in a test worker, at most one sound per half second, and always queued after the action's reply.
final class InterfaceSounds {
    static let shared = InterfaceSounds()
    private var lastPlayed = Date.distantPast

    /// `event`: started, finished, failed, blocked or stopped. Any thread.
    func play(_ event: String) {
        guard !UserSettings.testMode, !ActivityLaunch.activityOff else { return }
        DispatchQueue.main.async {
            let values = UserSettings.shared.values
            guard values.soundsEnabled, values.soundEvents.contains(event) else { return }
            let now = Date()
            guard now.timeIntervalSince(self.lastPlayed) >= 0.5 else { return }
            self.lastPlayed = now
            NSSound(named: NSSound.Name(values.soundName))?.play()
        }
    }
}
