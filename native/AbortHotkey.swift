import AppKit
import Carbon.HIToolbox

/// The global abort key, ⌃⌥⌘. (Control-Option-Command-period). It does what "Stop all computer
/// use" does: every session's in-flight input stops, open consent prompts close, and computer use
/// stays paused until the user resumes it from the menu-bar item.
///
/// Registered with Carbon's RegisterEventHotKey: the system consumes a registered hot key, so the
/// frontmost app never receives it, and it needs no Input Monitoring or Accessibility permission
/// (no event tap reads the keyboard). macOS 15 refuses hot keys whose only modifiers are Option or
/// Option-Shift; this one includes Control and Command.
final class AbortHotkey {
    static let shared = AbortHotkey()
    static let signature: OSType = 0x4D43_5541 // "MCUA"
    let chord = "ctrl+alt+cmd+period"
    let symbol = "⌃⌥⌘."
    private var reference: EventHotKeyRef?
    private var handler: EventHandlerRef?
    private(set) var status: OSStatus = OSStatus(eventNotHandledErr)
    private(set) var attempted = false
    private(set) var presses = 0
    private(set) var lastPressed: Date?

    /// Once per worker process, on the main thread.
    func register() {
        guard !attempted else { return }
        attempted = true
        var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        let installed = InstallEventHandler(GetApplicationEventTarget(), { _, event, _ -> OSStatus in
            var id = EventHotKeyID()
            let read = GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID), nil, MemoryLayout<EventHotKeyID>.size, nil, &id)
            guard read == noErr, id.signature == AbortHotkey.signature else { return OSStatus(eventNotHandledErr) }
            DispatchQueue.main.async { AbortHotkey.shared.pressed() }
            return noErr
        }, 1, &spec, nil, &handler)
        guard installed == noErr else { status = installed; return }
        let id = EventHotKeyID(signature: AbortHotkey.signature, id: 1)
        status = RegisterEventHotKey(UInt32(kVK_ANSI_Period), UInt32(controlKey | optionKey | cmdKey), id, GetApplicationEventTarget(), 0, &reference)
    }
    func pressed() {
        presses += 1
        lastPressed = Date()
        Feedback.current?.captureStoppedByUser()
    }
    var json: [String: Any] {
        ["chord": chord, "symbol": symbol, "registered": attempted && status == noErr, "status": Int(status), "presses": presses,
         "lastPressedAt": lastPressed.map { ISO8601DateFormatter().string(from: $0) } ?? NSNull(),
         "mechanism": "Carbon RegisterEventHotKey (consumed by the system; no Input Monitoring or Accessibility needed)",
         "effect": "Stop all computer use: stops every session's input, closes consent prompts, pauses until the user resumes"]
    }
}
